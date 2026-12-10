"use strict";

/**
 * src/core/parallel/Impact.js — deterministic change-impact test selection (#89).
 *
 * Shape contract (feeds `selection` of falcon.run-summary v1, design 3.3):
 *   selectImpacted(...) -> {
 *     mode: "selected" | "full",
 *     selected: string[]        // sorted, unique test ids that must run
 *     skipped: [{ id, reason: "NOT_TESTED" }]   // only in "selected" mode
 *     fullReason: string|null   // reason code when mode === "full"
 *     provenance: {
 *       baseRevision, headRevision, mapVersion, mapDigest,
 *       changedPaths: string[]  // normalized, sorted, unique, renames split
 *       selected: string[], skipped: [{id, reason}],
 *       fullReason: string|null,
 *       selectionDigest: string // sha256 over the fields above (order/dup proof)
 *     }
 *   }
 *
 * selectImpacted() is pure given its inputs; `getChangedPaths()` is the only
 * function that touches Git, via execFile (no shell), with SHA validation.
 * Full fallback is fail-closed: any ambiguity, staleness, or unmapped/global
 * change yields mode:"full" with a distinct fullReason, never a silent skip.
 */

const crypto = require("crypto");
const { canonicalJson } = require("./Planning");
const Logger = require("../../../utils/Logger");

const IMPACT_MAX_BYTES = 256 * 1024;
const IMPACT_MAX_DEPTH = 6;
const IMPACT_MAX_ENTRIES = 1000;
const IMPACT_MAX_PATH_LEN = 2048;
const SHA40 = /^[0-9a-f]{40}$/;

const MANDATORY_GLOBAL_GLOBS = [
    /^package-lock\.json$/,
    /^package\.json$/,
    /^falcon\.config\.js$/,
    /^\.github\//,
];

function digest(value) {
    return crypto.createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function depthOf(value, seen = new Set()) {
    if (value === null || typeof value !== "object") return 0;
    if (seen.has(value)) return Infinity; // cyclic -> reject
    seen.add(value);
    const vals = Array.isArray(value) ? value : Object.values(value);
    let max = 0;
    for (const v of vals) max = Math.max(max, depthOf(v, seen));
    return 1 + max;
}

/** glob-lite: '*' matches within a segment, '**' matches across segments. */
function globToRegExp(glob) {
    const escaped = String(glob).replace(/[.+^${}()|[\]\\]/g, "\\$&");
    const pattern = escaped
        .replace(/\*\*/g, "\u0000DOUBLESTAR\u0000")
        .replace(/\*/g, "[^/]*")
        .replace(/\u0000DOUBLESTAR\u0000/g, ".*");
    return new RegExp(`^${pattern}$`);
}

function pathMatches(pattern, filePath) {
    if (pattern === filePath) return true;
    if (!pattern.includes("*")) return false;
    return globToRegExp(pattern).test(filePath);
}

/**
 * Validate a `falcon.impact-map` v1 document. Returns {ok:true, map} or
 * {ok:false, reason} with a typed reason (never throws on untrusted input).
 */
function validateImpactMap(raw) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        return { ok: false, reason: "malformed-map" };
    }
    let size;
    try {
        size = Buffer.byteLength(JSON.stringify(raw), "utf8");
    } catch {
        return { ok: false, reason: "malformed-map" };
    }
    if (size > IMPACT_MAX_BYTES) return { ok: false, reason: "map-too-large" };
    if (depthOf(raw) > IMPACT_MAX_DEPTH) return { ok: false, reason: "map-too-deep" };
    if (raw.schema !== "falcon.impact-map" || raw.version !== 1) {
        return { ok: false, reason: "malformed-map" };
    }
    if (typeof raw.project !== "string" || !raw.project) return { ok: false, reason: "malformed-map" };
    if (typeof raw.baseRevision !== "string" || !SHA40.test(raw.baseRevision)) {
        return { ok: false, reason: "malformed-map" };
    }
    if (!Array.isArray(raw.entries) || raw.entries.length > IMPACT_MAX_ENTRIES) {
        return { ok: false, reason: "malformed-map" };
    }
    if (raw.global !== undefined && !Array.isArray(raw.global)) return { ok: false, reason: "malformed-map" };
    for (const e of raw.entries) {
        if (!e || typeof e !== "object") return { ok: false, reason: "malformed-map" };
        const hasPath = typeof e.path === "string" && e.path.length > 0 && e.path.length <= IMPACT_MAX_PATH_LEN;
        const hasGlob = typeof e.glob === "string" && e.glob.length > 0 && e.glob.length <= IMPACT_MAX_PATH_LEN;
        if (!hasPath && !hasGlob) return { ok: false, reason: "malformed-map" };
        if (!Array.isArray(e.tests)) return { ok: false, reason: "malformed-map" };
        if (e.journeys !== undefined && !Array.isArray(e.journeys)) return { ok: false, reason: "malformed-map" };
        if (e.risk !== undefined && e.risk !== "high" && e.risk !== "normal") return { ok: false, reason: "malformed-map" };
    }
    if (typeof raw.mapDigest !== "string" || !/^[0-9a-f]{64}$/.test(raw.mapDigest)) {
        return { ok: false, reason: "malformed-map" };
    }
    const { mapDigest, ...rest } = raw;
    const expected = digest(rest);
    if (expected !== mapDigest) return { ok: false, reason: "digest-mismatch" };
    return { ok: true, map: raw };
}

/**
 * Parse `git diff --name-status -z -M` NUL-delimited output. Renames are
 * split into delete(old)+add(new); deletions are kept in the changed set.
 */
function parseNameStatusZ(buf) {
    const tokens = buf.toString("utf8").split("\u0000").filter((t) => t.length > 0);
    const out = [];
    let i = 0;
    while (i < tokens.length) {
        const status = tokens[i];
        if (/^[RC]/.test(status)) {
            const from = tokens[i + 1];
            const to = tokens[i + 2];
            if (from === undefined || to === undefined) break;
            out.push(from, to);
            i += 3;
        } else {
            const p = tokens[i + 1];
            if (p === undefined) break;
            out.push(p);
            i += 2;
        }
    }
    return out;
}

function normalizeChangedPaths(paths) {
    const bounded = paths.filter((p) => typeof p === "string" && p.length > 0 && p.length <= IMPACT_MAX_PATH_LEN);
    return [...new Set(bounded)].sort();
}

/**
 * Safely obtain changed paths between two 40-hex SHAs via execFile (no
 * shell). `execFileImpl` is an injectable seam: (file, args, opts, cb) or a
 * promise-returning function; defaults to child_process.execFile.
 */
async function getChangedPaths({ base, head, cwd, execFileImpl } = {}) {
    if (!SHA40.test(base) || !SHA40.test(head)) {
        return { ok: false, reason: "invalid-revision" };
    }
    const run = execFileImpl || require("child_process").execFile;
    try {
        const { stdout } = await new Promise((resolve, reject) => {
            run("git", ["diff", "--name-status", "-z", "-M", base, head], { cwd, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" }, (err, stdout, stderr) => {
                if (err) reject(err);
                else resolve({ stdout, stderr });
            });
        });
        const parsed = parseNameStatusZ(Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout), "utf8"));
        if (parsed.length > IMPACT_MAX_ENTRIES * 2) return { ok: false, reason: "too-many-changes" };
        return { ok: true, changed: normalizeChangedPaths(parsed) };
    } catch (err) {
        Logger.warning(`Impact: git diff failed, falling back to full run (${err && err.code ? err.code : "git-error"})`);
        return { ok: false, reason: "git-failure" };
    }
}

function isGlobalChange(filePath, globalGlobs) {
    for (const re of MANDATORY_GLOBAL_GLOBS) if (re.test(filePath)) return true;
    for (const g of globalGlobs || []) if (pathMatches(g, filePath)) return true;
    return false;
}

function selectionDigestOf(fields) {
    return digest({
        baseRevision: fields.baseRevision,
        headRevision: fields.headRevision,
        mapDigest: fields.mapDigest,
        changedPaths: fields.changedPaths,
        selected: fields.selected,
        skipped: fields.skipped,
        fullReason: fields.fullReason,
    });
}

function buildFull({ allIds, baseRevision, headRevision, mapVersion, mapDigest, changedPaths, fullReason }) {
    const selected = [...new Set(allIds)].sort();
    const provenance = {
        baseRevision: baseRevision || null,
        headRevision: headRevision || null,
        mapVersion: mapVersion || null,
        mapDigest: mapDigest || null,
        changedPaths,
        selected,
        skipped: [],
        fullReason,
    };
    provenance.selectionDigest = selectionDigestOf(provenance);
    Logger.warning(`Impact: falling back to full run (${fullReason})`);
    return { mode: "full", selected, skipped: [], fullReason, provenance };
}

/**
 * Pure selector. `optIn` must be true to attempt selection at all (A8/A12 —
 * default full-run is unchanged); `changed` must already be the normalized
 * path list (e.g. from getChangedPaths); `allIds` is the full known test id
 * set; `mandatoryIds` (optional) are gate ids that can never be skipped.
 */
function selectImpacted({ map, changed, allIds, optIn, headRevision, baseRevision, project, mandatoryIds = [] } = {}) {
    const allIdSet = new Set(allIds || []);
    const changedPaths = normalizeChangedPaths(Array.isArray(changed) ? changed : []);

    if (!optIn) {
        return buildFull({ allIds, headRevision, changedPaths, fullReason: "not-opted-in" });
    }
    if (map === null || map === undefined) {
        return buildFull({ allIds, headRevision, changedPaths, fullReason: "no-map" });
    }
    const validated = validateImpactMap(map);
    if (!validated.ok) {
        return buildFull({ allIds, headRevision, changedPaths, fullReason: validated.reason });
    }
    const m = validated.map;
    if (project !== undefined && m.project !== project) {
        return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "project-mismatch" });
    }
    if (baseRevision !== undefined && m.baseRevision !== baseRevision) {
        return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "stale-map" });
    }

    // Unknown test ids referenced anywhere in the map are ambiguous.
    for (const e of m.entries) {
        for (const id of e.tests) {
            if (typeof id !== "string" || !allIdSet.has(id)) {
                return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "ambiguous-map" });
            }
        }
    }

    if (changedPaths.length === 0) {
        return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "empty-diff" });
    }

    const selectedSet = new Set();
    for (const filePath of changedPaths) {
        if (isGlobalChange(filePath, m.global)) {
            return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "global-change" });
        }
        let matchedAny = false;
        for (const e of m.entries) {
            const pattern = e.path !== undefined ? e.path : e.glob;
            if (!pathMatches(pattern, filePath)) continue;
            matchedAny = true;
            if (e.risk === "high") {
                return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "high-risk-change" });
            }
            for (const id of e.tests) selectedSet.add(id);
        }
        if (!matchedAny) {
            return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "unmapped-path" });
        }
    }

    for (const id of mandatoryIds) if (allIdSet.has(id)) selectedSet.add(id);

    const selected = [...selectedSet].sort();
    const skipped = [...allIdSet]
        .filter((id) => !selectedSet.has(id))
        .sort()
        .map((id) => ({ id, reason: "NOT_TESTED" }));

    const provenance = {
        baseRevision: m.baseRevision,
        headRevision: headRevision || null,
        mapVersion: m.version,
        mapDigest: m.mapDigest,
        changedPaths,
        selected,
        skipped,
        fullReason: null,
    };
    provenance.selectionDigest = selectionDigestOf(provenance);
    return { mode: "selected", selected, skipped, fullReason: null, provenance };
}

module.exports = {
    selectImpacted,
    validateImpactMap,
    getChangedPaths,
    parseNameStatusZ,
    normalizeChangedPaths,
    globToRegExp,
    pathMatches,
    IMPACT_MAX_BYTES,
    IMPACT_MAX_DEPTH,
    IMPACT_MAX_ENTRIES,
};
