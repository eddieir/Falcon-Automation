"use strict";

/**
 * src/core/history/Retention.js — per-project retention policy (#93, D1-D6).
 *
 * Storage-class inventory (D1): this module manages named classes under a
 * single "managed root" directory, one JSON record file per item:
 *   <root>/<class>/<recordId>.json
 * Default-minimal: callers decide which classes exist. The documented
 * default for Falcon is: `run_history` (minimal, on by default) vs
 * `screenshots`/`traces`/`logs` (opt-in, sensitive, excluded unless a caller
 * explicitly creates that class directory and policy entry).
 *
 * plan() is a pure, read-only dry run: it performs zero filesystem writes
 * and returns exactly what apply() would do. apply() only mutates the
 * filesystem when explicitly called with `{ apply: true }`.
 *
 * Deletion safety (D5): every path is resolved through SafeFs.resolveUnder
 * (realpath containment under the managed root, no traversal through a
 * symlinked intermediate directory). Before deleting a *file*, this module
 * additionally lstats it and refuses to delete a symlink or a hardlink
 * (nlink > 1) — the file must be a regular, single-link file.
 *
 * TOCTOU limitation (documented, not solved): there is an unavoidable gap
 * between the lstat check that decided it is safe to delete, and the
 * fs.promises.unlink call itself. A hostile actor with write access to the
 * managed root between those two calls could still swap the target. This
 * module narrows that window (lstat immediately before unlink, same path
 * string, no caching) but cannot close it without a kernel-level atomic
 * "unlink if regular and nlink==1" primitive, which Node does not expose.
 * This is a known, accepted limitation, not a false guarantee.
 *
 * Corruption handling (D6): a record file that is unreadable, oversized, or
 * fails to parse/validate is never deleted — it is atomically moved to
 * <root>/quarantine/<class>/<file> for later inspection. Writes (quarantine
 * moves) use fs.renameSync, which is atomic on the same filesystem.
 *
 * Protection (D4): a record whose `protect` field is "active", "approval",
 * or "trust" is never a deletion candidate when that kind is listed in the
 * policy's `protect` array (default: all three protected).
 */

const fs = require("fs");
const path = require("path");
const SafeFs = require("../parallel/SafeFs");
const Logger = require("../../../utils/Logger");

const MIN_AGE_DAYS = 1;
const MAX_AGE_DAYS = 3650;
const DEFAULT_PROTECT = ["active", "approval", "trust"];
const PROTECT_KINDS = new Set(DEFAULT_PROTECT);
const CLASS_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_RECORD_BYTES = 65536;
const MAX_RECORD_DEPTH = 6;

function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Validate a falcon.retention v1 policy object. Never throws. */
function validatePolicy(policy) {
    if (!isPlainObject(policy)) return { ok: false, reason: "POLICY_INVALID" };
    if (typeof policy.project !== "string" || policy.project.length === 0 || policy.project.length > 128) {
        return { ok: false, reason: "PROJECT_INVALID" };
    }
    if (!isPlainObject(policy.classes) || Object.keys(policy.classes).length === 0) {
        return { ok: false, reason: "CLASSES_INVALID" };
    }
    const classes = {};
    for (const cls of Object.keys(policy.classes)) {
        if (cls === "__proto__" || cls === "constructor" || cls === "prototype") {
            return { ok: false, reason: "CLASS_NAME_INVALID" };
        }
        if (!CLASS_NAME_RE.test(cls) || cls === "quarantine") return { ok: false, reason: "CLASS_NAME_INVALID" };
        const rule = policy.classes[cls];
        if (!isPlainObject(rule)) return { ok: false, reason: "RULE_INVALID" };
        const { maxAgeDays, maxCount } = rule;
        const hasAge = maxAgeDays !== undefined;
        const hasCount = maxCount !== undefined;
        if (!hasAge && !hasCount) return { ok: false, reason: "RULE_EMPTY" };
        if (hasAge && !(Number.isInteger(maxAgeDays) && maxAgeDays >= MIN_AGE_DAYS && maxAgeDays <= MAX_AGE_DAYS)) {
            return { ok: false, reason: "MAX_AGE_INVALID" };
        }
        if (hasCount && !(Number.isInteger(maxCount) && maxCount >= 0)) {
            return { ok: false, reason: "MAX_COUNT_INVALID" };
        }
        classes[cls] = { ...(hasAge ? { maxAgeDays } : {}), ...(hasCount ? { maxCount } : {}) };
    }
    const protectRaw = Array.isArray(policy.protect) ? policy.protect : DEFAULT_PROTECT;
    const protect = [...new Set(protectRaw.filter((p) => PROTECT_KINDS.has(p)))];
    return { ok: true, policy: { project: policy.project, classes, protect } };
}

function listClassFiles(root, cls) {
    let dir;
    try {
        dir = SafeFs.resolveUnder(root, cls);
    } catch {
        return { ok: false, reason: "CLASS_ESCAPE", files: [] };
    }
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
        if (e && e.code === "ENOENT") return { ok: true, dir, files: [] };
        return { ok: false, reason: "CLASS_DIR_UNREADABLE", files: [] };
    }
    const files = entries
        .filter((e) => (e.isFile() || e.isSymbolicLink()) && /^[A-Za-z0-9._-]{1,64}\.json$/.test(e.name))
        .map((e) => e.name)
        .sort();
    return { ok: true, dir, files };
}

/** lstat-based safety classification: "ok" | "symlink" | "hardlink" | "missing" | "unreadable". */
function classifySafety(filePath) {
    let st;
    try {
        st = fs.lstatSync(filePath);
    } catch (e) {
        return e && e.code === "ENOENT" ? "missing" : "unreadable";
    }
    if (st.isSymbolicLink()) return "symlink";
    if (!st.isFile()) return "unreadable";
    if (st.nlink > 1) return "hardlink";
    return "ok";
}

function readRecord(filePath) {
    let raw;
    try {
        raw = fs.readFileSync(filePath, "utf8");
    } catch {
        return { ok: false };
    }
    if (Buffer.byteLength(raw, "utf8") > MAX_RECORD_BYTES) return { ok: false };
    let value;
    try {
        value = JSON.parse(raw);
    } catch {
        return { ok: false };
    }
    const bad = SafeFs.inspectValue(value, MAX_RECORD_DEPTH);
    if (bad) return { ok: false };
    if (!isPlainObject(value) || typeof value.id !== "string" || typeof value.timestamp !== "string") {
        return { ok: false };
    }
    if (Number.isNaN(Date.parse(value.timestamp))) return { ok: false };
    return { ok: true, value };
}

/**
 * Build the retention plan: which records would be deleted, kept, or
 * quarantined, with zero filesystem writes.
 *
 * @param {{root:string, policy:object, now?:number}} opts
 */
function plan({ root, policy, now } = {}) {
    const validated = validatePolicy(policy);
    if (!validated.ok) return { ok: false, reason: validated.reason };
    if (typeof root !== "string" || root.length === 0) return { ok: false, reason: "ROOT_INVALID" };
    const nowMs = Number.isFinite(now) ? now : Date.now();

    const deletions = [];
    const kept = [];
    const quarantineCandidates = [];
    const unsafe = [];
    const foreignProject = [];

    for (const cls of Object.keys(validated.policy.classes)) {
        const rule = validated.policy.classes[cls];
        const listing = listClassFiles(root, cls);
        if (!listing.ok) {
            unsafe.push({ class: cls, file: null, reason: listing.reason });
            continue;
        }
        const live = [];
        for (const file of listing.files) {
            const filePath = path.join(listing.dir, file);
            const safety = classifySafety(filePath);
            if (safety === "missing") continue;
            if (safety !== "ok") {
                unsafe.push({ class: cls, file, reason: safety });
                continue;
            }
            const record = readRecord(filePath);
            if (!record.ok) {
                quarantineCandidates.push({ class: cls, file, reason: "corrupt" });
                continue;
            }
            // Per-record project isolation (#93 follow-up): a record without a
            // project field is never silently treated as belonging to the
            // target project — it is quarantined. A record whose project does
            // not match the policy being planned/applied is skipped entirely:
            // it must never be deleted, quarantined, or exported as part of
            // this project's plan.
            const recordProject = record.value.project;
            if (typeof recordProject !== "string" || recordProject.length === 0) {
                quarantineCandidates.push({ class: cls, file, reason: "missing-project" });
                continue;
            }
            if (recordProject !== validated.policy.project) {
                foreignProject.push({ class: cls, file, id: record.value.id, project: recordProject });
                continue;
            }
            live.push({ file, record: record.value });
        }
        // newest first, by timestamp then id, for deterministic maxCount ranking
        live.sort((a, b) => {
            const ta = Date.parse(a.record.timestamp);
            const tb = Date.parse(b.record.timestamp);
            if (tb !== ta) return tb - ta;
            return a.record.id < b.record.id ? 1 : a.record.id > b.record.id ? -1 : 0;
        });

        live.forEach((entry, rank) => {
            const { file, record } = entry;
            const isProtected = typeof record.protect === "string" && validated.policy.protect.includes(record.protect);
            if (isProtected) {
                kept.push({ class: cls, id: record.id, reason: "protected" });
                return;
            }
            const ageDays = (nowMs - Date.parse(record.timestamp)) / 86400000;
            const ageExpired = Number.isInteger(rule.maxAgeDays) && ageDays >= rule.maxAgeDays;
            const countExpired = Number.isInteger(rule.maxCount) && rank >= rule.maxCount;
            if (ageExpired || countExpired) {
                deletions.push({
                    class: cls,
                    id: record.id,
                    file,
                    reason: ageExpired ? "maxAgeDays" : "maxCount",
                });
            } else {
                kept.push({ class: cls, id: record.id, reason: "within-policy" });
            }
        });
    }

    return {
        ok: true,
        schema: "falcon.retention-plan",
        version: 1,
        project: validated.policy.project,
        generatedAt: new Date(nowMs).toISOString(),
        deletions,
        kept,
        quarantineCandidates,
        unsafe,
        foreignProject,
    };
}

/**
 * Apply a retention plan. Writes occur only when `apply: true` is passed.
 * Every deletion/quarantine target is re-resolved and re-lstat'd immediately
 * before the filesystem operation (documented TOCTOU limit above).
 */
async function apply({ root, policy, now, apply: confirmed } = {}) {
    if (confirmed !== true) return { ok: false, reason: "APPLY_NOT_CONFIRMED" };
    const result = plan({ root, policy, now });
    if (!result.ok) return result;

    const applied = [];
    const quarantined = [];
    const errors = [];

    for (const q of result.quarantineCandidates) {
        try {
            const src = SafeFs.resolveUnder(root, q.class, q.file);
            const safety = classifySafety(src);
            if (safety !== "ok") {
                errors.push({ class: q.class, file: q.file, reason: `unsafe-at-apply:${safety}` });
                continue;
            }
            // The quarantine directory itself must go through the same
            // realpath/containment check as any other path under root: a
            // pre-existing symlinked "quarantine" (or "quarantine/<class>")
            // directory, or a traversal name, must be rejected rather than
            // written through.
            let quarantineDir;
            try {
                quarantineDir = SafeFs.resolveUnder(root, "quarantine", q.class);
            } catch {
                errors.push({ class: q.class, file: q.file, reason: "quarantine-dir-escape" });
                continue;
            }
            fs.mkdirSync(quarantineDir, { recursive: true, mode: 0o700 });
            // Re-check containment now that the directory exists (mkdir could
            // not have followed a symlink it didn't create, but re-resolving
            // confirms the realpath still lands under root before we write).
            let dest;
            try {
                dest = SafeFs.resolveUnder(root, "quarantine", q.class, q.file);
            } catch {
                errors.push({ class: q.class, file: q.file, reason: "quarantine-dest-escape" });
                continue;
            }
            fs.renameSync(src, dest);
            quarantined.push({ class: q.class, file: q.file });
        } catch (e) {
            errors.push({ class: q.class, file: q.file, reason: `quarantine-failed:${(e && e.code) || "unknown"}` });
        }
    }

    for (const d of result.deletions) {
        try {
            const target = SafeFs.resolveUnder(root, d.class, d.file);
            const safety = classifySafety(target);
            if (safety !== "ok") {
                errors.push({ class: d.class, id: d.id, reason: `unsafe-at-apply:${safety}` });
                continue;
            }
            await fs.promises.unlink(target);
            applied.push({ class: d.class, id: d.id, reason: d.reason });
        } catch (e) {
            if (e && e.code === "ENOENT") continue; // already gone, nothing to report as an error
            errors.push({ class: d.class, id: d.id, reason: `delete-failed:${(e && e.code) || "unknown"}` });
        }
    }

    if (errors.length > 0) Logger.warning(`Retention.apply: ${errors.length} item(s) could not be processed`);

    return { ok: true, project: result.project, applied, quarantined, errors };
}

module.exports = { validatePolicy, plan, apply, classifySafety, MIN_AGE_DAYS, MAX_AGE_DAYS };
