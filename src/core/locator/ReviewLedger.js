"use strict";

const fs = require("fs");
const path = require("path");
const { projectRoot } = require("../util/projectRoot");
const Logger = require("../../../utils/Logger");

/**
 * ReviewLedger — an append-only, bounded-content audit trail of human
 * decisions on healing proposals (Tier 2 locator memory and Tier 3 LLM
 * suggestions).
 *
 * Unlike HealingTrust's decisions ledger (capped at a fixed row count, oldest
 * rows silently dropped), this ledger never caps row COUNT — it only trims by
 * AGE (retention days) and only rewrites the file when it has grown past a
 * size threshold. Each row carries only the minimum needed to answer "who
 * decided what, when, on a proposal first seen when" — no selectors, URLs,
 * notes or secrets.
 */

const MAX_READ_BYTES = 16 * 1024 * 1024;
const COMPACT_THRESHOLD_BYTES = 8 * 1024 * 1024;
const DEFAULT_RETENTION_DAYS = 400;
const MAX_RETENTION_DAYS = 3650;
const ACTOR_MAX_LEN = 128;
const PROPOSAL_ID_MAX_LEN = 64;
const ERASED_ACTOR_TOKEN = "erased";

const ALLOWED_SRC = new Set(["t2", "t3"]);
const ALLOWED_KIND = new Set(["approve", "reject", "rollback"]);

// The ledger sits beside the store it records, so a store redirected to a temp
// directory (tests, alternate data roots) never writes into the real data folder.
function ledgerPath(storeDir) {
    return process.env.FALCON_TEST_REVIEW_LEDGER_PATH || path.join(storeDir || path.join(projectRoot(), "data"), "review_ledger.jsonl");
}

// Logged once per process — same "first occurrence only" posture as every
// other rotation/eviction warning in this codebase (never a warning per call).
let _retentionWarningLogged = false;

function retentionDays() {
    const raw = process.env.FALCON_REVIEW_LEDGER_RETENTION_DAYS;
    if (raw === undefined) return DEFAULT_RETENTION_DAYS;
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0 && n <= MAX_RETENTION_DAYS) return n;
    if (!_retentionWarningLogged) {
        _retentionWarningLogged = true;
        Logger.warning(
            `ReviewLedger: ignoring invalid or out-of-range FALCON_REVIEW_LEDGER_RETENTION_DAYS `
            + `(max ${MAX_RETENTION_DAYS} days); using the default of ${DEFAULT_RETENTION_DAYS} days.`,
        );
    }
    return DEFAULT_RETENTION_DAYS;
}

function _isoOrNull(value) {
    if (value === null || value === undefined) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Build the exact, allow-listed row shape. Throws on an invalid src/kind/actor. */
function _sanitize(row) {
    if (!row || typeof row !== "object") throw new Error("invalid row");
    if (!ALLOWED_SRC.has(row.src)) throw new Error("invalid src");
    if (!ALLOWED_KIND.has(row.kind)) throw new Error("invalid kind");
    const actor = typeof row.actor === "string" ? row.actor.slice(0, ACTOR_MAX_LEN) : "";
    if (!actor) throw new Error("invalid actor");
    const atMs = Date.parse(row.at);
    const at = Number.isFinite(atMs) ? new Date(atMs).toISOString() : new Date().toISOString();
    const proposalId = typeof row.proposalId === "string" ? row.proposalId.slice(0, PROPOSAL_ID_MAX_LEN) : null;
    return {
        v: 1,
        src: row.src,
        kind: row.kind,
        actor,
        at,
        proposedAt: _isoOrNull(row.proposedAt),
        proposalId,
    };
}

/**
 * Append one sanitised decision row as a single JSON line. Never throws and
 * never fails the caller's decision: any problem (bad shape, symlinked
 * target, disk error) is logged with `Logger.warning` — naming no row
 * values — and this returns `false`.
 *
 * @returns {boolean} true if the row was durably appended.
 */
// A row dated further ahead than this is forged or badly skewed and never counts toward the limit.
const FUTURE_SKEW_MS = 5 * 60000;
let _noopSize = 0;

function append(row, storeDir) {
    try {
        const sanitized = _sanitize(row);
        const filePath = ledgerPath(storeDir);
        fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
        // O_NOFOLLOW closes the check-then-open race: a symlink swapped in refuses with ELOOP.
        const fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0), 0o600);
        try {
            fs.writeSync(fd, `${JSON.stringify(sanitized)}\n`);
        } finally {
            fs.closeSync(fd);
        }
        try {
            const size = fs.statSync(filePath).size;
            // After a compaction that freed little, wait for 25% more data before trying again.
            if (size > COMPACT_THRESHOLD_BYTES && size > _noopSize * 1.25) {
                if (!applyRetention(filePath)) _noopSize = size;
            }
        } catch { /* best-effort compaction trigger only */ }
        return true;
    } catch (error) {
        Logger.warning(`ReviewLedger: failed to append a decision row — ${error.message}`);
        return false;
    }
}

function _validRow(parsed) {
    return parsed
        && parsed.v === 1
        && ALLOWED_SRC.has(parsed.src)
        && ALLOWED_KIND.has(parsed.kind)
        && typeof parsed.actor === "string"
        && typeof parsed.at === "string"
        && Number.isFinite(Date.parse(parsed.at))
        && (parsed.proposedAt === null || (typeof parsed.proposedAt === "string" && Number.isFinite(Date.parse(parsed.proposedAt))))
        && (parsed.proposalId === null || typeof parsed.proposalId === "string");
}

/** Parse a ledger file (bytes capped) into `{valid, malformedSkipped}` rows, in file order. */
function _parse(filePath, maxBytes) {
    let clippedHead = false;
    const fd = fs.openSync(filePath, "r");
    let text;
    try {
        const size = fs.fstatSync(fd).size;
        const toRead = Math.min(size, maxBytes);
        const buf = Buffer.alloc(toRead);
        // Past the cap keep the NEWEST rows: they decide the rate limit and the period end.
        fs.readSync(fd, buf, 0, toRead, size - toRead);
        text = buf.toString("utf8");
        clippedHead = size > maxBytes;
    } finally {
        fs.closeSync(fd);
    }
    const lines = text.split("\n");
    // A byte-capped read can end mid-line; never trust a line that wasn't
    // terminated by the newline we expect to follow every written row.
    if (clippedHead) lines.shift(); // the first line of a tail read is cut mid-row
    const valid = [];
    for (const line of lines) {
        if (!line.trim()) continue;
        try {
            const parsed = JSON.parse(line);
            if (_validRow(parsed)) valid.push(parsed);
        } catch { /* malformed line — skipped */ }
    }
    return { valid, clippedHead };
}

/**
 * Read the ledger. Never throws: a missing, unreadable or symlinked file
 * reads as empty. Rows older than the retention window are excluded from
 * `rows` (the file itself is only rewritten by `applyRetention`).
 *
 * @returns {{rows: object[], firstAt: string|null, droppedByRetention: boolean}}
 */
function readRows(filePath = ledgerPath()) {
    const empty = { rows: [], firstAt: null, droppedByRetention: false };
    try {
        let st;
        try {
            st = fs.lstatSync(filePath);
        } catch {
            return empty;
        }
        if (st.isSymbolicLink() || !st.isFile()) return empty;
        const parsed = _parse(filePath, MAX_READ_BYTES);
        const all = parsed.valid;
        const cutoffMs = Date.now() - retentionDays() * 86400000;
        const kept = all.filter((row) => Date.parse(row.at) >= cutoffMs);
        return {
            rows: kept,
            firstAt: kept.length ? kept[0].at : null,
            droppedByRetention: kept.length < all.length || parsed.clippedHead,
        };
    } catch {
        return empty;
    }
}

/**
 * Compact the ledger by atomic rewrite, keeping only rows inside the
 * retention window — but only when the file currently exceeds 8 MiB. A
 * no-op (returns false) otherwise, or on any error.
 *
 * `force: true` (used by the `ledger-prune` CLI command) skips the 8 MiB
 * gate and compacts regardless of file size — the operator asked for
 * retention to be applied right now, not merely opportunistically.
 *
 * @returns {boolean} true if the file was rewritten.
 */
function applyRetention(filePath = ledgerPath(), { force = false } = {}) {
    try {
        const st = fs.lstatSync(filePath);
        if (st.isSymbolicLink() || !st.isFile() || (!force && st.size <= COMPACT_THRESHOLD_BYTES)) return false;
        // Re-parse through the capped reader (newest rows win past the cap).
        const rows = _parse(filePath, MAX_READ_BYTES).valid;
        const cutoffMs = Date.now() - retentionDays() * 86400000;
        const kept = rows.filter((row) => Date.parse(row.at) >= cutoffMs);
        if (kept.length === rows.length && st.size <= MAX_READ_BYTES) return false; // nothing to drop: do not rewrite
        const dir = path.dirname(filePath);
        const tmp = path.join(dir, `${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`);
        const body = kept.map((row) => JSON.stringify(row)).join("\n") + (kept.length ? "\n" : "");
        fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
        // Another process appended while we compacted: keep the file as is and try later,
        // rather than rename over rows we never read.
        if (fs.lstatSync(filePath).size !== st.size) {
            fs.rmSync(tmp, { force: true });
            return false;
        }
        fs.renameSync(tmp, filePath);
        return true;
    } catch (error) {
        Logger.warning(`ReviewLedger: retention compaction failed — ${error.message}`);
        return false;
    }
}

/**
 * Opt-in approval rate limit (`FALCON_REVIEW_BULK_LIMIT='N/MINUTES'`). Unset is a
 * no-op; an invalid value is ignored with one warning, never thrown. Only
 * approvals count, and only approvals are refused.
 */
function bulkLimitExceeded(actor, storeDir) {
    const raw = process.env.FALCON_REVIEW_BULK_LIMIT;
    if (!raw) return false;
    const m = /^(\d+)\/(\d+)$/.exec(String(raw).trim());
    const limitN = m && Number(m[1]);
    const minutes = m && Number(m[2]);
    if (!(limitN > 0) || !(minutes > 0)) {
        Logger.warning("ReviewLedger: ignoring invalid FALCON_REVIEW_BULK_LIMIT (expected 'N/MINUTES')");
        return false;
    }
    const cutoff = Date.now() - minutes * 60000;
    const count = readRows(ledgerPath(storeDir)).rows.filter((r) => r.kind === "approve" && r.actor === actor && Date.parse(r.at) >= cutoff && Date.parse(r.at) <= Date.now() + FUTURE_SKEW_MS).length;
    return count >= limitN;
}

/**
 * Erasure: rewrite every row whose `actor` equals `name` to the fixed token
 * `"erased"`, keeping every other field (kind, at, proposalId, proposedAt)
 * untouched so counts and audit integrity stay valid. Operates on the WHOLE
 * file (not just the retention-kept window), via the same capped reader
 * (`_parse`) and atomic rename used by `applyRetention`. A missing file is
 * not an error (nothing to erase); a symlinked or non-regular path is
 * refused rather than followed. Guards against a concurrent append the same
 * way `applyRetention` does: if the file's size changed between the read and
 * the rename, the rewrite is abandoned and the caller can retry.
 *
 * @returns {number} how many rows were changed (0 if the file is absent, the
 *   name never appears, or nothing could be written).
 */
const MAX_ERASE_BYTES = 64 * 1024 * 1024;

function eraseActor(name, storeDir) {
    const filePath = ledgerPath(storeDir);
    let st;
    try {
        st = fs.lstatSync(filePath);
    } catch (error) {
        if (error.code === "ENOENT") return 0;
        throw error;
    }
    if (st.isSymbolicLink()) throw new Error(`refusing to modify symlinked ledger path: ${filePath}`);
    if (!st.isFile()) return 0;

    // Rewrite every line: matching rows are scrubbed, all others (including
    // unparseable ones and rows older than the report read window) stay verbatim.
    if (st.size > MAX_ERASE_BYTES) throw new Error("ledger too large to erase safely; run ledger-prune first");
    const lines = fs.readFileSync(filePath, "utf8").split("\n");
    let changed = 0;
    const rewritten = lines.map((line) => {
        if (!line.trim()) return line;
        try {
            const row = JSON.parse(line);
            if (row && row.actor === name) {
                changed += 1;
                return JSON.stringify({ ...row, actor: ERASED_ACTOR_TOKEN });
            }
        } catch (_) { /* keep as-is */ }
        return line;
    });
    if (changed === 0) return 0;

    const dir = path.dirname(filePath);
    const tmp = path.join(dir, `${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`);
    const body = rewritten.join("\n");
    fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
    // Another process appended while we rewrote: keep the file as-is and let
    // the caller retry, rather than rename over rows we never read.
    if (fs.lstatSync(filePath).size !== st.size) {
        fs.rmSync(tmp, { force: true });
        throw new Error("ledger changed while erasing; retry");
    }
    fs.renameSync(tmp, filePath);
    return changed;
}

/** Dry-run companion to `eraseActor`: counts matching rows without writing. */
function countActor(name, storeDir) {
    const filePath = ledgerPath(storeDir);
    let st;
    try {
        st = fs.lstatSync(filePath);
    } catch (error) {
        if (error.code === "ENOENT") return 0;
        throw error;
    }
    if (st.isSymbolicLink()) throw new Error(`refusing to read symlinked ledger path: ${filePath}`);
    if (!st.isFile()) return 0;
    return _parse(filePath, MAX_READ_BYTES).valid.filter((row) => row.actor === name).length;
}

module.exports = { ledgerPath, append, readRows, applyRetention, bulkLimitExceeded, eraseActor, countActor, ERASED_ACTOR_TOKEN };
