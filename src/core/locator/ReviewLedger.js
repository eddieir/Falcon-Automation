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
 * other notes. A rejection reason is stored as the reviewer typed it, so it
 * must not contain secrets.
 */

const MAX_READ_BYTES = 16 * 1024 * 1024;
const COMPACT_THRESHOLD_BYTES = 8 * 1024 * 1024;
const DEFAULT_RETENTION_DAYS = 400;
const MAX_RETENTION_DAYS = 3650;
const ACTOR_MAX_LEN = 128;
const PROPOSAL_ID_MAX_LEN = 64;
const ERASED_ACTOR_TOKEN = "erased";

const ALLOWED_SRC = new Set(["t2", "t3"]);
// "erase"/"prune" are administrative audit events (erase-actor, ledger-prune),
// never a review decision: AccountabilityReport and bulkLimitExceeded both
// only ever match the original three decision kinds, so adding these here
// cannot affect approvals or decided/approved/rejected counts.
// "open" records that a reviewer opened a proposal's evidence; it is not a decision.
const ALLOWED_KIND = new Set(["approve", "reject", "rollback", "erase", "prune", "open"]);
const REASON_MAX_LEN = 500;
const DEFAULT_BULK_LIMIT = "20/60";
// Re-opening the same evidence inside this window adds no row, and each actor
// is capped per hour, so toggling cannot push decisions out of the ledger.
const OPEN_DEDUPE_MS = 60000;
const OPENS_PER_HOUR = 200;
let _bulkLimitWarned = false;

/** The trimmed rejection reason, or null unless it is 1-500 characters. */
function cleanReason(value) {
    if (typeof value !== "string") return null;
    // Control and format characters (ANSI, bidi overrides) are never stored.
    const reason = value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim();
    return reason.length >= 1 && reason.length <= REASON_MAX_LEN ? reason : null;
}

// Test-only path overrides are honoured only under an explicit test seam
// (NODE_ENV=test or FALCON_TEST_MODE=1) — never in a normal run, so a stray
// FALCON_TEST_* variable in a real environment can't silently redirect the
// ledger.
function testSeamsEnabled() {
    return process.env.NODE_ENV === "test" || process.env.FALCON_TEST_MODE === "1";
}

// The ledger sits beside the store it records, so a store redirected to a temp
// directory (tests, alternate data roots) never writes into the real data folder.
function ledgerPath(storeDir) {
    const override = testSeamsEnabled() ? process.env.FALCON_TEST_REVIEW_LEDGER_PATH : undefined;
    return override || path.join(storeDir || path.join(projectRoot(), "data"), "review_ledger.jsonl");
}

// Logged once per process — same "first occurrence only" posture as every
// other rotation/eviction warning in this codebase (never a warning per call).
let _retentionWarningLogged = false;

// readRows() must never let an unreadable approval history look identical to
// a clean, never-used one: only a genuinely absent file (ENOENT) is quiet.
// Every other failure class warns exactly once per process (same posture as
// every other warning here) with a fixed, redacted message — never a path,
// actor name or raw error string, which could leak into logs.
const WARN_UNREADABLE = "ReviewLedger: approval history could not be read; treating it as unavailable, not empty.";
const WARN_NON_REGULAR = "ReviewLedger: approval history path is not a regular file (symlink or special file); treating it as unavailable, not empty.";
const WARN_MALFORMED = "ReviewLedger: approval history is present but unreadable (malformed content); treating it as unavailable, not empty.";
let _unreadableWarned = false;
let _nonRegularWarned = false;
let _malformedWarned = false;

// Test-only: each of these warnings is logged once per process by design
// (same posture as every other warning here), so a single test process that
// exercises more than one malformed-ledger case needs a way to clear the
// latch between cases. Guarded by the same test seam as the path override
// above — never callable outside NODE_ENV=test / FALCON_TEST_MODE=1.
function __resetWarnOnceForTests() {
    if (!testSeamsEnabled()) return;
    _unreadableWarned = false;
    _nonRegularWarned = false;
    _malformedWarned = false;
}

function retentionDays() {
    const raw = process.env.FALCON_REVIEW_LEDGER_RETENTION_DAYS;
    // Genuinely blank (unset, or whitespace-only) is "use the default",
    // never "invalid" — no warning either, same as unset.
    if (raw === undefined || raw.trim() === "") return DEFAULT_RETENTION_DAYS;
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
    // `count` only ever appears on "erase"/"prune" audit rows — a plain
    // non-negative integer, never echoed back if malformed.
    const count = Number.isInteger(row.count) && row.count >= 0 ? row.count : null;
    return {
        v: 1,
        src: row.src,
        kind: row.kind,
        actor,
        at,
        proposedAt: _isoOrNull(row.proposedAt),
        proposalId,
        ...(count === null ? {} : { count }),
        ...(cleanReason(row.reason) ? { reason: cleanReason(row.reason) } : {}),
        ...(Number.isInteger(row.dwellMs) && row.dwellMs >= 0 ? { dwellMs: row.dwellMs } : {}),
    };
}

const LOCK_STALE_MS = 5000;
const LOCK_WAIT_MS = 10000;

/**
 * One writer at a time: without this, a rewrite (erase or compaction) renames
 * over a row appended after it read the file.
 * shortcut: two waiters breaking the same stale lock can both proceed; only
 * reachable after a crashed holder. Use an OS lock if that ever matters.
 */
function _locked(filePath, fn) {
    const lock = `${filePath}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    let fd;
    while (fd === undefined) {
        try {
            fd = fs.openSync(lock, "wx", 0o600);
        } catch (error) {
            if (error.code !== "EEXIST") throw error;
            try {
                if (Date.now() - fs.lstatSync(lock).mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { force: true });
            } catch { /* released meanwhile */ }
            if (Date.now() > deadline) throw Object.assign(new Error("ledger is locked; retry"), { code: "ELOCKED" });
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
    }
    try {
        return fn();
    } finally {
        fs.closeSync(fd);
        fs.rmSync(lock, { force: true });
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
// A row dated further ahead than this is forged or badly skewed and never counts toward the limit.
const FUTURE_SKEW_MS = 5 * 60000;
let _noopSize = 0;

function append(row, storeDir) {
    try {
        const sanitized = _sanitize(row);
        const filePath = ledgerPath(storeDir);
        fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
        _locked(filePath, () => {
            // O_NOFOLLOW closes the check-then-open race: a symlink swapped in refuses with ELOOP.
            const fd = fs.openSync(filePath, fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0), 0o600);
            try {
                // A torn last line (crash mid-write) must not swallow this row.
                const stat = fs.fstatSync(fd);
                if (!stat.isFile()) throw Object.assign(new Error("ledger is not a regular file"), { code: "NOT_REGULAR_FILE" });
                const { size } = stat;
                const last = Buffer.alloc(1);
                const torn = size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
                fs.writeSync(fd, `${torn ? "\n" : ""}${JSON.stringify(sanitized)}\n`);
            } finally {
                fs.closeSync(fd);
            }
        });
        try {
            const size = fs.statSync(filePath).size;
            // After a compaction that freed little, wait for 25% more data before trying again.
            if (size > COMPACT_THRESHOLD_BYTES && size > _noopSize * 1.25) {
                if (!applyRetention(filePath)) _noopSize = size;
            }
        } catch { /* best-effort compaction trigger only */ }
        return true;
    } catch (error) {
        Logger.warning(`ReviewLedger: failed to append a decision row — ${error.code || "invalid row"}`);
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
    // O_NOFOLLOW/O_NONBLOCK: a symlink or pipe swapped in after the caller's lstat must not be read or block.
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    let text;
    try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) throw Object.assign(new Error("ledger is not a regular file"), { code: "EINVAL" });
        const size = stat.size;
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
    // Its own corruption (it was never a whole row) must never count as a
    // malformed row — it's an artifact of the cap, not of the file's content.
    if (clippedHead) lines.shift(); // the first line of a tail read is cut mid-row
    const valid = [];
    let malformedSkipped = false;
    for (const line of lines) {
        if (!line.trim()) continue;
        try {
            const parsed = JSON.parse(line);
            if (_validRow(parsed)) {
                valid.push(parsed);
            } else {
                malformedSkipped = true;
            }
        } catch {
            malformedSkipped = true; // malformed line — skipped
        }
    }
    return { valid, clippedHead, malformedSkipped };
}

/**
 * Read the ledger. Never throws: a missing, unreadable, symlinked or corrupt
 * file reads as empty rows (never a synthetic row). Only a genuinely absent
 * file (first use) is quiet; every other case — unreadable, non-regular, or
 * present-but-malformed — logs one fixed, redacted warning per failure class
 * (no path, actor or raw error text) so it is never mistaken for a clean,
 * never-used ledger. Rows older than the retention window are excluded from
 * `rows` (the file itself is only rewritten by `applyRetention`).
 *
 * @returns {{rows: object[], firstAt: string|null, droppedByRetention: boolean}}
 */
function readRows(filePath = ledgerPath()) {
    const empty = { rows: [], firstAt: null, droppedByRetention: false };
    let st;
    try {
        st = fs.lstatSync(filePath);
    } catch (error) {
        // A first-ever use (no file yet) is quiet; anything else (permission
        // denied, an unreadable parent directory, ...) is not "empty", it is
        // unreadable, and must not look the same as a clean ledger.
        if (error.code !== "ENOENT" && !_unreadableWarned) {
            _unreadableWarned = true;
            Logger.warning(WARN_UNREADABLE);
        }
        return empty;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
        if (!_nonRegularWarned) {
            _nonRegularWarned = true;
            Logger.warning(WARN_NON_REGULAR);
        }
        return empty;
    }
    let parsed;
    try {
        parsed = _parse(filePath, MAX_READ_BYTES);
    } catch {
        if (!_unreadableWarned) {
            _unreadableWarned = true;
            Logger.warning(WARN_UNREADABLE);
        }
        return empty;
    }
    const all = parsed.valid;
    // Any non-blank line in the read window that was rejected (malformed JSON,
    // or valid JSON that failed the row schema) is corrupt content, not
    // "empty" or "clean" — whether or not other rows on the same read are
    // valid. A clipped head line from the byte cap is excluded already (it
    // never reaches this parser), so a legitimately oversized file never
    // triggers this warning on its first partial line alone.
    if (parsed.malformedSkipped && !_malformedWarned) {
        _malformedWarned = true;
        Logger.warning(WARN_MALFORMED);
    }
    const cutoffMs = Date.now() - retentionDays() * 86400000;
    const kept = all.filter((row) => Date.parse(row.at) >= cutoffMs);
    return {
        rows: kept,
        firstAt: kept.length ? kept[0].at : null,
        droppedByRetention: kept.length < all.length || parsed.clippedHead,
    };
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
        return _locked(filePath, () => {
            const st = fs.lstatSync(filePath);
            // Re-parse through the capped reader (newest rows win past the cap).
            const rows = _parse(filePath, MAX_READ_BYTES).valid;
            const cutoffMs = Date.now() - retentionDays() * 86400000;
            const kept = rows.filter((row) => Date.parse(row.at) >= cutoffMs);
            if (kept.length === rows.length && st.size <= MAX_READ_BYTES) return false; // nothing to drop: do not rewrite
            const dir = path.dirname(filePath);
            const tmp = path.join(dir, `${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`);
            const body = kept.map((row) => JSON.stringify(row)).join("\n") + (kept.length ? "\n" : "");
            try {
                fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
                // Another process appended while we compacted: keep the file as is and try later,
                // rather than rename over rows we never read.
                if (fs.lstatSync(filePath).size !== st.size) {
                    return false;
                }
                fs.renameSync(tmp, filePath);
            } finally {
                fs.rmSync(tmp, { force: true }); // a failed rewrite must not leave names behind
            }
            return true;
        });
    } catch (error) {
        Logger.warning(`ReviewLedger: retention compaction failed — ${error.code || "unexpected error"}`);
        return false;
    }
}

/**
 * Approval rate limit (`FALCON_REVIEW_BULK_LIMIT='N/MINUTES'`). Blank uses 20/60
 * and `0` turns it off. An invalid value falls back to the default with a warning.
 * Only approvals count, and only approvals are refused. It fails open when the
 * ledger cannot be read, so it is a guard rail and not a security boundary.
 */
function bulkLimitExceeded(actor, storeDir) {
    const raw = String(process.env.FALCON_REVIEW_BULK_LIMIT ?? "").trim();
    if (raw === "0") return false;
    const parse = (value) => {
        const m = /^(\d+)\/(\d+)$/.exec(value);
        return m && Number(m[1]) > 0 && Number(m[2]) > 0 ? [Number(m[1]), Number(m[2])] : null;
    };
    let limit = raw === "" ? null : parse(raw);
    if (raw !== "" && !limit && !_bulkLimitWarned) {
        _bulkLimitWarned = true;
        Logger.warning(`ReviewLedger: invalid FALCON_REVIEW_BULK_LIMIT (expected 'N/MINUTES' or 0); using ${DEFAULT_BULK_LIMIT}`);
    }
    const [limitN, minutes] = limit || parse(DEFAULT_BULK_LIMIT);
    const cutoff = Date.now() - minutes * 60000;
    const count = readRows(ledgerPath(storeDir)).rows.filter((r) => r.kind === "approve" && r.actor === actor && Date.parse(r.at) >= cutoff && Date.parse(r.at) <= Date.now() + FUTURE_SKEW_MS).length;
    return count >= limitN;
}

/** Note that `actor` opened the evidence for proposal `ref`. */
function recordOpen({ src, actor, ref }, storeDir) {
    const now = Date.now();
    const opens = readRows(ledgerPath(storeDir)).rows.filter((r) => r.kind === "open" && r.actor === actor && now - Date.parse(r.at) < 3600000);
    if (opens.some((r) => r.src === src && r.proposalId === ref && now - Date.parse(r.at) < OPEN_DEDUPE_MS)) return true;
    if (opens.length >= OPENS_PER_HOUR) return false;
    return append({ src, kind: "open", actor, at: new Date().toISOString(), proposalId: ref }, storeDir);
}

/**
 * Milliseconds since `actor` last opened `ref`, or null when there is no open
 * on record since the proposal was made (`since`).
 */
function dwellFor({ src, actor, ref, since }, storeDir) {
    const floor = Date.parse(since);
    let opened = null;
    for (const r of readRows(ledgerPath(storeDir)).rows) {
        if (r.kind !== "open" || r.src !== src || r.actor !== actor || r.proposalId !== ref) continue;
        const at = Date.parse(r.at);
        if (at >= (Number.isFinite(floor) ? floor : -Infinity) && at <= Date.now() && (opened === null || at > opened)) opened = at;
    }
    return opened === null ? null : Date.now() - opened;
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

/**
 * Open the ledger file for erase/count with O_NOFOLLOW, closing the
 * lstat-then-open race (a symlink swapped in between the check and the open
 * refuses with ELOOP instead of being silently followed). Returns the whole
 * file's lines (same "every line, matching rows only" scan `eraseActor` and
 * `countActor` must share so a dry-run count can never disagree with what a
 * real erase actually changes) plus the stat used for the race-guard rename.
 */
function _openAndReadAllLines(filePath) {
    // Belt and suspenders: an explicit lstat symlink refusal first (the only
    // guard on a platform where fs.constants.O_NOFOLLOW is 0, e.g. Windows),
    // THEN open with O_NOFOLLOW where it's supported — closing the
    // lstat-then-open race on platforms that do support it, while still
    // refusing a pre-existing symlink everywhere else.
    const pre = fs.lstatSync(filePath);
    if (pre.isSymbolicLink()) {
        const err = new Error(`refusing to read symlinked ledger path: ${filePath}`);
        err.code = "ELOOP";
        throw err;
    }
    const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) return { st, lines: [] };
        if (st.size > MAX_ERASE_BYTES) throw new Error("ledger too large to erase safely; run ledger-prune first");
        const buf = Buffer.alloc(st.size);
        fs.readSync(fd, buf, 0, st.size, 0);
        return { st, lines: buf.toString("utf8").split("\n") };
    } finally {
        fs.closeSync(fd);
    }
}

/** Shared scan used by both `eraseActor` and `countActor` — the exact same
 * per-line matching logic, so a dry-run count is always identical to what a
 * real erase would change. */
function _scanForActor(name) {
    return (line) => {
        if (!line.trim()) return { match: false, line };
        try {
            const row = JSON.parse(line);
            if (row && row.actor === name) {
                // The free-text reason is the actor's own words, so it goes too.
                const { reason: _reason, ...rest } = row;
                return { match: true, line: JSON.stringify({ ...rest, actor: ERASED_ACTOR_TOKEN }) };
            }
        } catch (_) { /* keep as-is */ }
        return { match: false, line };
    };
}

function eraseActor(name, storeDir) {
    const filePath = ledgerPath(storeDir);
    try {
        return _locked(filePath, () => _eraseLocked(name, filePath));
    } catch (error) {
        if (error.code === "ENOENT") return 0; // no ledger folder yet
        throw error;
    }
}

function _eraseLocked(name, filePath) {
    let read;
    try {
        read = _openAndReadAllLines(filePath);
    } catch (error) {
        if (error.code === "ENOENT") return 0;
        throw error;
    }
    const { st, lines } = read;
    if (!st.isFile()) return 0;

    const scan = _scanForActor(name);
    let changed = 0;
    const rewritten = lines.map((line) => {
        const { match, line: out } = scan(line);
        if (match) changed += 1;
        return out;
    });
    if (changed === 0) return 0;

    const dir = path.dirname(filePath);
    const tmp = path.join(dir, `${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}`);
    const body = rewritten.join("\n");
    try {
        fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
        // Another process appended while we rewrote: keep the file as-is and let
        // the caller retry, rather than rename over rows we never read.
        if (fs.lstatSync(filePath).size !== st.size) {
            throw new Error("ledger changed while erasing; retry");
        }
        fs.renameSync(tmp, filePath);
    } finally {
        fs.rmSync(tmp, { force: true }); // a failed rewrite must not leave names behind
    }
    return changed;
}

/** Dry-run companion to `eraseActor`: counts matching rows without writing,
 * over the exact same all-lines scan `eraseActor` uses — never the
 * retention/schema-filtered `_parse()` reader, so the count a dry run
 * reports always equals what a real erase would change. */
function countActor(name, storeDir) {
    const filePath = ledgerPath(storeDir);
    let read;
    try {
        read = _openAndReadAllLines(filePath);
    } catch (error) {
        if (error.code === "ENOENT") return 0;
        throw error;
    }
    const scan = _scanForActor(name);
    let count = 0;
    for (const line of read.lines) {
        if (scan(line).match) count += 1;
    }
    return count;
}

module.exports = { ledgerPath, append, readRows, applyRetention, bulkLimitExceeded, eraseActor, countActor, cleanReason, recordOpen, dwellFor, ERASED_ACTOR_TOKEN, __resetWarnOnceForTests };
