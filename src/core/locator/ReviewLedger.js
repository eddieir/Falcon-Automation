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
const ACTOR_MAX_LEN = 128;
const PROPOSAL_ID_MAX_LEN = 64;

const ALLOWED_SRC = new Set(["t2", "t3"]);
const ALLOWED_KIND = new Set(["approve", "reject", "rollback"]);

// The ledger sits beside the store it records, so a store redirected to a temp
// directory (tests, alternate data roots) never writes into the real data folder.
function ledgerPath(storeDir) {
    return process.env.FALCON_TEST_REVIEW_LEDGER_PATH || path.join(storeDir || path.join(projectRoot(), "data"), "review_ledger.jsonl");
}

function retentionDays() {
    const raw = process.env.FALCON_REVIEW_LEDGER_RETENTION_DAYS;
    if (raw === undefined) return DEFAULT_RETENTION_DAYS;
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : DEFAULT_RETENTION_DAYS;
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

function _isSymlink(filePath) {
    try {
        return fs.lstatSync(filePath).isSymbolicLink();
    } catch {
        return false;
    }
}

/**
 * Append one sanitised decision row as a single JSON line. Never throws and
 * never fails the caller's decision: any problem (bad shape, symlinked
 * target, disk error) is logged with `Logger.warning` — naming no row
 * values — and this returns `false`.
 *
 * @returns {boolean} true if the row was durably appended.
 */
function append(row, storeDir) {
    try {
        const sanitized = _sanitize(row);
        const filePath = ledgerPath(storeDir);
        if (_isSymlink(filePath)) {
            Logger.warning("ReviewLedger: refusing to append — ledger path is a symlink");
            return false;
        }
        fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
        fs.appendFileSync(filePath, `${JSON.stringify(sanitized)}\n`, { mode: 0o600 });
        try {
            const size = fs.statSync(filePath).size;
            if (size > COMPACT_THRESHOLD_BYTES) applyRetention(filePath);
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
    const fd = fs.openSync(filePath, "r");
    let text;
    try {
        const size = fs.fstatSync(fd).size;
        const toRead = Math.min(size, maxBytes);
        const buf = Buffer.alloc(toRead);
        fs.readSync(fd, buf, 0, toRead, 0);
        text = buf.toString("utf8");
    } finally {
        fs.closeSync(fd);
    }
    const lines = text.split("\n");
    // A byte-capped read can end mid-line; never trust a line that wasn't
    // terminated by the newline we expect to follow every written row.
    if (text.length >= maxBytes) lines.pop();
    const valid = [];
    for (const line of lines) {
        if (!line.trim()) continue;
        try {
            const parsed = JSON.parse(line);
            if (_validRow(parsed)) valid.push(parsed);
        } catch { /* malformed line — skipped */ }
    }
    return valid;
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
        const all = _parse(filePath, MAX_READ_BYTES);
        const cutoffMs = Date.now() - retentionDays() * 86400000;
        const kept = all.filter((row) => Date.parse(row.at) >= cutoffMs);
        return {
            rows: kept,
            firstAt: kept.length ? kept[0].at : null,
            droppedByRetention: kept.length < all.length,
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
 * @returns {boolean} true if the file was rewritten.
 */
function applyRetention(filePath = ledgerPath()) {
    try {
        const st = fs.lstatSync(filePath);
        if (st.isSymbolicLink() || !st.isFile() || st.size <= COMPACT_THRESHOLD_BYTES) return false;
        const fd = fs.openSync(filePath, "r");
        let text;
        try {
            text = fs.readFileSync(fd, "utf8");
        } finally {
            fs.closeSync(fd);
        }
        const cutoffMs = Date.now() - retentionDays() * 86400000;
        const kept = [];
        for (const line of text.split("\n")) {
            if (!line.trim()) continue;
            try {
                const parsed = JSON.parse(line);
                if (_validRow(parsed) && Date.parse(parsed.at) >= cutoffMs) kept.push(parsed);
            } catch { /* malformed line — dropped on compaction */ }
        }
        const dir = path.dirname(filePath);
        const tmp = path.join(dir, `${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`);
        const body = kept.map((row) => JSON.stringify(row)).join("\n") + (kept.length ? "\n" : "");
        fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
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
    const count = readRows(ledgerPath(storeDir)).rows.filter((r) => r.kind === "approve" && r.actor === actor && Date.parse(r.at) >= cutoff).length;
    return count >= limitN;
}

module.exports = { ledgerPath, append, readRows, applyRetention, bulkLimitExceeded };
