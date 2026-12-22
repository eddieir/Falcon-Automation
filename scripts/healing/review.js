#!/usr/bin/env node
/** Scoped repair review. Legacy decisions remain inspectable but do not
 * authorize automatic replay; use locator-* commands for scoped proposals.
 *
 * node scripts/healing/review.js locator-list
 * node scripts/healing/review.js locator-show "<identity-key>"
 * node scripts/healing/review.js locator-approve "<identity-key>" "<proposal-id>"
 * node scripts/healing/review.js locator-reject "<identity-key>" "<proposal-id>" "<reason>"
 * node scripts/healing/review.js locator-rollback "<identity-key>" "<revision>" ["note"]
 * node scripts/healing/review.js locator-report [--since=<Nd|ISO>] [--format=json|md] [--out=<file>]
 *                                                [--bulk-n=<n>] [--bulk-window-min=<n>] [--bulk-fast-sec=<n>]
 *                                                [--anonymize-actors]
 * node scripts/healing/review.js erase-actor <name> [--yes]
 * node scripts/healing/review.js ledger-prune
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const LocatorMemory = require(path.join("..", "..", "src", "core", "locator", "LocatorMemory"));
const LocatorMemoryWriter = require(path.join("..", "..", "src", "core", "locator", "LocatorMemoryWriter"));
const { sanitizeField } = require(path.join("..", "..", "src", "core", "util", "OutputSafe"));
const { buildAccountability, HISTORY_MAX } = require(path.join("..", "..", "src", "core", "locator", "AccountabilityReport"));
const { projectRoot } = require(path.join("..", "..", "src", "core", "util", "projectRoot"));

// `ReviewLedger` is a sibling module owned separately; require it lazily and
// tolerate it not existing yet (or not yet on disk in this checkout) so
// `locator-report` degrades to `ledger.present:false` instead of crashing.
function getReviewLedger() {
    try {
        return require(path.join("..", "..", "src", "core", "locator", "ReviewLedger"));
    } catch (error) {
        if (error && error.code === "MODULE_NOT_FOUND") return null;
        throw error;
    }
}

// Both `HealingTrust` and `LocatorMemory` are constructed/required lazily
// (not at module load) so that merely `require()`-ing this script — or
// running the read-only `locator-report` command — never triggers either
// store's own load-time side effects (LocatorMemory persists a freshly
// generated salt back to disk when FALCON_LOCATOR_SALT is unset; HealingTrust
// can rewrite its decisions ledger on load if it was over its row cap).
// `require()` caches modules, so calling this more than once never re-runs
// HealingTrust's own construction.
function getHealingTrust() {
    return require(path.join("..", "..", "src", "core", "AIHealer", "HealingTrust"));
}

// Newer test-only overrides (FALCON_TEST_HEALING_DECISIONS_PATH,
// FALCON_TEST_RACE_DELAY_MS) are honoured
// only under an explicit test seam — never in a normal run, so a stray
// FALCON_TEST_* variable in a real environment can't silently redirect a
// store or widen a race window.
function testSeamsEnabled() {
    return process.env.NODE_ENV === "test" || process.env.FALCON_TEST_MODE === "1";
}

// FALCON_TEST_LOCATOR_MEMORY_PATH lets tests point this CLI at a temp store
// instead of the real data/locator_memory.json, the same way other CLI
// regression fixtures redirect HealingTrust/FlakinessTracker — the option is
// already part of LocatorMemory's public constructor, not a new capability.
let _locatorMemory = null;
function getLocatorMemory() {
    if (!_locatorMemory) _locatorMemory = new LocatorMemory({ memoryPath: process.env.FALCON_TEST_LOCATOR_MEMORY_PATH });
    return _locatorMemory;
}

// Age and expiry run from `firstSeen` (when the proposal was first made),
// never `lastSeen` (when the matcher most recently re-sighted it) — a
// recurring heal must still age and eventually expire.
function ageNote(firstSeen) {
    const seen = Date.parse(firstSeen);
    const ttl = getLocatorMemory().proposalTtlDays();
    const expired = getLocatorMemory().proposalExpired({ firstSeen });
    // An unreadable time is stored as the epoch, and a time well in the future is not an age either.
    if (!Number.isFinite(seen) || seen < 86400000 || seen - Date.now() > 86400000) return ttl > 0 ? " (age unknown: EXPIRED, cannot be approved)" : "";
    return ttl > 0 ? ` (approvable for ${ttl}d${expired ? ": EXPIRED, cannot be approved" : ""})` : "";
}

function proposedAgo(firstSeen) {
    const seen = Date.parse(firstSeen);
    if (!Number.isFinite(seen) || seen < 86400000 || seen - Date.now() > 86400000) return "proposed age unknown";
    const days = Math.floor((Date.now() - seen) / 86400000);
    return `proposed ${days}d ago`;
}

function printList(entries) {
    if (entries.length === 0) {
        console.log("No healing fixes awaiting review.");
        return;
    }
    console.log(`${entries.length} healing fix(es) awaiting review:\n`);
    for (const entry of entries) {
        console.log(`  ${sanitizeField(entry.original)}`);
        console.log(`    -> ${sanitizeField(entry.suggested)}`);
        console.log(`    description: ${sanitizeField(entry.description || "(none)")}`);
        console.log(`    seen ${entry.occurrences}x, ${proposedAgo(entry.firstSeen)}, last seen ${sanitizeField(entry.lastSeen)}${entry.proposalExpired ? " (EXPIRED, cannot be approved)" : ""}`);
        console.log(`    Tier 3 invocations: ${entry.tier3Invocations ?? 0}`);
        // A legacy entry recorded before Phase 13 has no `previouslyRejected`
        // field at all — treat that the same as count 0, never crash on it.
        const previouslyRejected = entry.previouslyRejected;
        if (previouslyRejected && previouslyRejected.count > 0) {
            const lastBy = sanitizeField(previouslyRejected.lastRejectedBy ?? "(unknown)");
            console.log(`    ⚠ previously rejected ${previouslyRejected.count} time(s), last by ${lastBy} at ${sanitizeField(previouslyRejected.lastRejectedAt)}`);
        }
        console.log("");
    }
}

// ── Tier 2.5 — scoped locator evidence (Phase 14) ──────────────────────────
//
// Everything below operates on LocatorMemory, a structurally different
// store from HealingTrust above: entries are keyed by SCOPED identity, carry
// a three-state trust (trusted/unproven/revoked) rather than a flat
// pending/approved/rejected shape, and a `signature`'s `role` and every
// `attributes` value are SALTED HASHES — never plaintext, never rendered
// here. Explainability is satisfied by naming WHICH field matched (the
// object key), never the hashed value itself (see ElementSignature.js's
// "PRIVACY REWORK" doc comment, and EP-5's AC-45/AC-47).

/** Dimension scores from CandidateMatcher are plain numbers — safe to print as-is. */
function describeContributions(contributions) {
  if (!contributions || typeof contributions !== "object") return "(no scoring recorded)";
  const dims = ["attribute", "accessibleName", "structural", "text", "boundingBox"];
  const parts = dims
    .filter((dim) => typeof contributions[dim] === "number")
    .map((dim) => `${dim}=${contributions[dim]}`);
  const total = typeof contributions.rawTotal === "number" ? contributions.rawTotal : "(unknown)";
  return `${parts.join(" ")} (rawTotal=${total})`;
}

/**
 * Evidence summary for one signature — NEVER renders `role` or any
 * `attributes` value (both are salted hashes); names which attribute KEYS
 * are present instead, which is exactly what AC-45/AC-47 require for
 * explainability without ever reversing or displaying a hash.
 */
function describeSignature(signature) {
  if (!signature || typeof signature !== "object") return ["    (no trusted signature recorded)"];
  const attrKeys = signature.attributes && typeof signature.attributes === "object"
    ? Object.keys(signature.attributes)
    : [];
  const lines = [
    `    tagName: ${sanitizeField(signature.tagName ?? "(unknown)")}`,
    `    role: ${signature.role ? "present (hashed — value not displayed)" : "(none)"}`,
    `    attributes matched (keys only, values are hashed): ${attrKeys.length ? attrKeys.map(sanitizeField).join(", ") : "(none)"}`,
  ];
  if (signature.accessibleNameApprox) lines.push(`    accessibleNameApprox: ${sanitizeField(signature.accessibleNameApprox)}`);
  if (signature.textApprox) lines.push(`    textApprox: ${sanitizeField(signature.textApprox)}`);
  if (Array.isArray(signature.structuralPath) && signature.structuralPath.length) {
    lines.push(`    structuralPath: ${signature.structuralPath.map(sanitizeField).join(" > ")}`);
  }
  if (signature.boundingBoxBucket) lines.push(`    boundingBoxBucket: ${sanitizeField(signature.boundingBoxBucket)}`);
  return lines;
}

function describeIdentity(identity) {
  if (!identity || typeof identity !== "object") return "(no identity)";
  return `${sanitizeField(identity.action)} "${sanitizeField(identity.originalSelector)}" on ${sanitizeField(identity.origin)}${sanitizeField(identity.pathname)} [app: ${sanitizeField(identity.applicationId)}]`;
}

function printLocatorList(entries) {
  const pending = entries.filter((entry) => entry.pendingCandidate);
  if (pending.length === 0) {
    console.log("No scoped locator candidates awaiting review.");
    return;
  }
  console.log(`${pending.length} scoped locator candidate(s) awaiting review:\n`);
  for (const entry of pending) {
    console.log(`  ${describeIdentity(entry.identity)}`);
    console.log(`    key: ${sanitizeField(entry.key)}`);
    console.log(`    proposal: ${sanitizeField(entry.pendingCandidate.proposalId)}`);
    console.log(`    revision: ${sanitizeField(entry.revision)}`);
    console.log(`    current trust: ${sanitizeField(entry.trust)}`);
    console.log(`    proposed: ${sanitizeField(entry.pendingCandidate.selector)}`);
    console.log(`    scores: ${describeContributions(entry.pendingCandidate.contributions)}`);
    console.log(`    margin: ${sanitizeField(entry.pendingCandidate.margin)}`);
    console.log(`    runner-up: ${sanitizeField(entry.pendingCandidate.runnerUp?.selector ?? "none")}`);
    console.log(`    evidence: ${sanitizeField(JSON.stringify(entry.pendingCandidate.evidence || {}))}`);
    console.log(`    alternatives: ${sanitizeField(JSON.stringify(entry.pendingCandidate.alternativesConsidered || []))}`);
    console.log(`    seen ${entry.pendingCandidate.occurrences}x, ${proposedAgo(entry.pendingCandidate.firstSeen)}, last seen ${sanitizeField(entry.pendingCandidate.lastSeen)}${ageNote(entry.pendingCandidate.firstSeen)}`);
    const previouslyRejected = entry.pendingCandidate.previouslyRejected;
    if (previouslyRejected && previouslyRejected.count > 0) {
      const lastBy = sanitizeField(previouslyRejected.lastRejectedBy ?? "(unknown)");
      console.log(`    ⚠ previously rejected ${previouslyRejected.count} time(s), last by ${lastBy} at ${sanitizeField(previouslyRejected.lastRejectedAt)}`);
    }
    console.log("");
  }
}

function printLocatorEntry(entry) {
  console.log(`  ${describeIdentity(entry.identity)}`);
  console.log(`    key: ${sanitizeField(entry.key)}`);
  console.log(`    revision: ${sanitizeField(entry.revision)}`);
  console.log(`    trust: ${sanitizeField(entry.trust)}`);
  console.log(`    first seen ${sanitizeField(entry.firstSeen)}, last seen ${sanitizeField(entry.lastSeen)}`);
  console.log("    trusted signature:");
  for (const line of describeSignature(entry.signature)) console.log(line);
  if (entry.pendingCandidate) {
    console.log("    pending candidate:");
    console.log(`      proposal: ${sanitizeField(entry.pendingCandidate.proposalId)}`);
    console.log(`      proposed: ${sanitizeField(entry.pendingCandidate.selector)}`);
    console.log(`      scores: ${describeContributions(entry.pendingCandidate.contributions)}`);
    console.log(`      seen ${entry.pendingCandidate.occurrences}x, last ${sanitizeField(entry.pendingCandidate.lastSeen)}${ageNote(entry.pendingCandidate.lastSeen)}`);
    const previouslyRejected = entry.pendingCandidate.previouslyRejected;
    if (previouslyRejected && previouslyRejected.count > 0) {
      const lastBy = sanitizeField(previouslyRejected.lastRejectedBy ?? "(unknown)");
      console.log(`      ⚠ previously rejected ${previouslyRejected.count} time(s), last by ${lastBy} at ${sanitizeField(previouslyRejected.lastRejectedAt)}`);
    }
  } else {
    console.log("    pending candidate: (none)");
  }
  if (Array.isArray(entry.revocationHistory) && entry.revocationHistory.length) {
    console.log("    revocation history:");
    for (const row of entry.revocationHistory) {
      const note = row && row.note ? ` — ${sanitizeField(row.note)}` : "";
      console.log(`      ${row?.at ?? "(unknown time)"} by ${sanitizeField(row?.actor ?? "(unknown)")}${note}`);
    }
  }
  // Prior decisions: this is a local review log, not proof of
  // identity — it records what an operator did here, not who the operator
  // actually is.
  if (Array.isArray(entry.decisionHistory) && entry.decisionHistory.length) {
    console.log("    prior decisions (local review log, not identity proof):");
    for (const row of entry.decisionHistory) {
      const note = row && row.note ? ` — ${sanitizeField(row.note)}` : "";
      const proposed = row?.proposal?.selector ? ` proposed=${sanitizeField(row.proposal.selector)}` : "";
      console.log(`      ${sanitizeField(row?.at ?? "(unknown time)")} ${sanitizeField(row?.kind ?? "(unknown)")} by ${sanitizeField(row?.actor ?? "(unknown)")}${proposed}${note}`);
    }
  } else {
    console.log("    prior decisions: (none)");
  }
}

// ── locator-report (repair accountability report) ──────────────────────────
//
// `--out` is confined to this one directory, by filename only: no path
// separators and no ".." are accepted in the value at all (see
// resolveReportOutPath), so a traversal attempt such as `--out=../x` is
// rejected before any path resolution happens, not merely shown a path that
// happens to still land outside it.
const REPORTS_DIR = path.join(projectRoot(), "reports", "accountability");

const SINCE_DAYS_RE = /^(\d+)d$/i;
const MAX_SINCE_DAYS = 3650;
const MIN_SINCE_YEAR = 1970;
const MAX_SINCE_YEAR = 3000;

/** `{ ok:true, ms }` or `{ ok:false }` — never throws, never guesses, and
 * never lets an out-of-range value reach a later `new Date(...).toISOString()`
 * call (which throws RangeError on a value outside the representable range). */
function parseSince(raw, nowMs) {
    const daysMatch = SINCE_DAYS_RE.exec(raw);
    if (daysMatch) {
        const days = Number(daysMatch[1]);
        if (!Number.isFinite(days) || days > MAX_SINCE_DAYS) return { ok: false };
        return { ok: true, ms: nowMs - days * 86400000 };
    }
    const parsed = Date.parse(raw);
    if (!Number.isFinite(parsed)) return { ok: false };
    const year = new Date(parsed).getUTCFullYear();
    if (year < MIN_SINCE_YEAR || year > MAX_SINCE_YEAR) return { ok: false };
    return { ok: true, ms: parsed };
}

function parsePositiveInt(raw) {
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    return n > 0 ? n : null;
}

/**
 * Strict flag parsing for `locator-report`: every flag must be `--name=value`,
 * unknown flags and bad values exit 2 (never silently ignored or coerced).
 * Returns `{ ok:true, options }` or `{ ok:false, error }`.
 */
function parseReportArgs(args, nowMs) {
    const options = { sinceMs: nowMs - 30 * 86400000, format: "md", out: null, bulkN: 10, bulkWindowMin: 60, bulkFastSec: 15, anonymizeActors: false };
    const KNOWN = new Set(["since", "format", "out", "group-by", "bulk-n", "bulk-window-min", "bulk-fast-sec"]);
    for (const token of args) {
        // The only bare (valueless) flag; every other flag below is strictly `--name=value`.
        if (token === "--anonymize-actors") {
            options.anonymizeActors = true;
            continue;
        }
        const match = /^--([a-z-]+)=(.*)$/.exec(token);
        if (!match) return { ok: false, error: `Bad argument "${sanitizeField(token)}": expected --flag=value.` };
        const [, name, value] = match;
        const safeValue = sanitizeField(value);
        if (!KNOWN.has(name)) return { ok: false, error: `Unknown flag "--${sanitizeField(name)}".` };
        if (value === "") return { ok: false, error: `Flag "--${name}" needs a value.` };
        switch (name) {
            case "since": {
                const parsed = parseSince(value, nowMs);
                if (!parsed.ok) return { ok: false, error: `Bad --since value "${safeValue}": expected "<N>d" (max ${MAX_SINCE_DAYS}) or an ISO date between ${MIN_SINCE_YEAR} and ${MAX_SINCE_YEAR}.` };
                options.sinceMs = parsed.ms;
                break;
            }
            case "group-by":
                if (value !== "month" && value !== "quarter") return { ok: false, error: `Bad --group-by value "${safeValue}": expected "month" or "quarter".` };
                options.groupBy = value;
                break;
            case "format":
                if (value !== "json" && value !== "md") return { ok: false, error: `Bad --format value "${safeValue}": expected "json" or "md".` };
                options.format = value;
                break;
            case "out":
                if (value.includes("/") || value.includes("\\") || value.includes("..") || path.isAbsolute(value)) {
                    return { ok: false, error: `Bad --out value "${safeValue}": a plain filename is required, no path separators.` };
                }
                options.out = value;
                break;
            case "bulk-n": {
                const n = parsePositiveInt(value);
                if (n === null) return { ok: false, error: `Bad --bulk-n value "${safeValue}": expected a positive integer.` };
                options.bulkN = n;
                break;
            }
            case "bulk-window-min": {
                const n = parsePositiveInt(value);
                if (n === null) return { ok: false, error: `Bad --bulk-window-min value "${safeValue}": expected a positive integer.` };
                options.bulkWindowMin = n;
                break;
            }
            case "bulk-fast-sec": {
                const n = parsePositiveInt(value);
                if (n === null) return { ok: false, error: `Bad --bulk-fast-sec value "${safeValue}": expected a positive integer.` };
                options.bulkFastSec = n;
                break;
            }
        }
    }
    return { ok: true, options };
}

/** Resolve `--out`'s filename into REPORTS_DIR; the caller already rejected
 * any value containing a path separator or "..", so this can only ever
 * resolve to a direct child of REPORTS_DIR. */
function resolveReportOutPath(filename) {
    return path.join(REPORTS_DIR, filename);
}

function formatMs(value) {
    return typeof value === "number" ? `${Math.round(value)}ms` : "n/a";
}

/** `sanitizeField` neutralises terminal/control-character injection, but a
 * Markdown table cell or bullet line has its OWN structural characters —
 * an unescaped `|` ends a cell early (or forges extra columns) and an
 * unescaped backtick opens inline code that can swallow the rest of the
 * line. Escape those (and a literal backslash, so the escapes themselves
 * can't be reinterpreted) on top of sanitizeField, at the one point every
 * actor-controlled string reaches Markdown output. */
function escapeMarkdownCell(value) {
    return sanitizeField(value).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/`/g, "\\`");
}

/**
 * `--anonymize-actors`: replace every actor name with `approver-` + the
 * first 8 hex characters of HMAC-SHA256(key, actorName). `key` is
 * `FALCON_ANONYMIZE_KEY` when set (stable across reports, so the same actor
 * gets the same pseudonym run to run) or a fresh random 32-byte key
 * generated per process when unset (unlinkable across separate report runs
 * — the key is never logged or printed). A hash-derived pseudonym carries no
 * rank information, unlike a sequential `approver-1`/`approver-2` assigned
 * in alphabetical order, which leaked exactly that ordering.
 *
 * `truncatedEntries` holds raw LocatorMemory store keys (identity keys), not
 * actor names — those are pseudonymised separately as `entry-1`, `entry-2`,
 * ... in order of first appearance, so a leaked store key can never reach
 * the anonymised report either.
 */
const ANONYMIZE_KEY_MIN_LEN = 16;
const PSEUDONYM_HEX_LEN = 12;

function anonymizeActors(report) {
    const rawKey = process.env.FALCON_ANONYMIZE_KEY;
    const key = rawKey && rawKey.trim() !== "" ? rawKey : crypto.randomBytes(32);
    const pseudonymOf = new Map();
    const pseudonym = (name) => {
        if (!pseudonymOf.has(name)) {
            const digest = crypto.createHmac("sha256", key).update(String(name)).digest("hex").slice(0, PSEUDONYM_HEX_LEN);
            pseudonymOf.set(name, `approver-${digest}`);
        }
        return pseudonymOf.get(name);
    };
    const entryPseudonymOf = new Map();
    let entryCounter = 0;
    const entryPseudonym = (entryKey) => {
        if (!entryPseudonymOf.has(entryKey)) {
            entryCounter += 1;
            entryPseudonymOf.set(entryKey, `entry-${entryCounter}`);
        }
        return entryPseudonymOf.get(entryKey);
    };
    return {
        ...report,
        actors: report.actors.map((a) => ({ ...a, actor: pseudonym(a.actor) })),
        bulkWarnings: report.bulkWarnings.map((w) => ({ ...w, actor: pseudonym(w.actor) })),
        truncatedEntries: report.truncatedEntries.map((entryKey) => entryPseudonym(entryKey)),
    };
}

function renderMarkdown(report) {
    const lines = [];
    lines.push("# Repair accountability report");
    lines.push("");
    lines.push(`Window: ${sanitizeField(report.window.since)} to ${sanitizeField(report.window.now)} (start inclusive, end exclusive).`);
    lines.push(`Complete: ${report.complete}.${report.complete ? "" : " History is bounded and one or more entries may hide decisions older than the window start — see truncated entries below."}`);
    lines.push(`Ledger: ${report.ledger.present ? `present (first recorded ${sanitizeField(report.ledger.firstAt)}), covers period: ${report.ledger.coversPeriod}` : "absent"}.`);
    lines.push("");
    lines.push("## Counts");
    lines.push(`- decided: ${report.counts.decided} (approved: ${report.counts.approved}, rejected: ${report.counts.rejected})`);
    lines.push(`- reverted: ${report.counts.reverted}`);
    lines.push(`- rollback_unmatched: ${report.counts.rollbackUnmatched}`);
    lines.push(`- skipped (unparseable timestamps or over the row cap): ${report.counts.skipped}`);
    lines.push(`- time-to-decision: median ${formatMs(report.timeToDecision.medianMs)}, p90 ${formatMs(report.timeToDecision.p90Ms)}`);
    if (report.periods) {
        lines.push("");
        lines.push("## Per period (UTC)");
        lines.push("| period | decided | approved | rejected | rolled back | wrong-repair rate (of the period's approvals) |");
        lines.push("|---|---|---|---|---|---|");
        for (const p of report.periods) {
            const rate = p.wrongRepairRate === "n/a" ? "n/a" : `${Math.round(p.wrongRepairRate * 100)}%`;
            lines.push(`| ${p.period}${p.incomplete ? " (incomplete)" : ""} | ${p.decided} | ${p.approved} | ${p.rejected} | ${p.rolledBack} | ${rate} |`);
        }
    }
    lines.push("");
    lines.push("## Per actor");
    if (report.actors.length === 0) {
        lines.push("(no decided rows in window)");
    } else {
        lines.push("| actor | decided | approved | rejected | reverted | median | p90 | median dwell | p90 dwell |");
        lines.push("|---|---|---|---|---|---|---|---|---|");
        for (const a of report.actors) {
            lines.push(`| ${escapeMarkdownCell(a.actor)} | ${a.decided} | ${a.approved} | ${a.rejected} | ${a.reverted} | ${formatMs(a.medianMs)} | ${formatMs(a.p90Ms)} | ${formatMs(a.medianDwellMs)} | ${formatMs(a.p90DwellMs)} |`);
        }
    }
    lines.push("");
    lines.push("## Rubber-stamp signal (warn only — does not block approvals)");
    if (report.bulkWarnings.length === 0) {
        lines.push("(none)");
    } else {
        for (const w of report.bulkWarnings) {
            lines.push(`- ${escapeMarkdownCell(w.actor)}: ${w.count} decisions from ${sanitizeField(w.windowStart)}, median ${formatMs(w.medianMs)}`);
        }
    }
    lines.push("");
    lines.push(`## Limits`);
    lines.push(`- decision history is bounded to ${report.limits.historyMaxRows} rows per entry; older rows are evicted.`);
    lines.push(`- tier-3 (legacy HealingTrust) decisions recorded before proposal time was captured carry no proposal time at all, so their time-to-decision is "n/a", never invented.`);
    if (report.truncatedEntries.length) {
        lines.push(`- ${report.truncatedEntries.length} entr${report.truncatedEntries.length === 1 ? "y" : "ies"} may be missing decisions inside this window because of that bound.`);
    }
    lines.push("");
    return lines.join("\n");
}

// Read-only: `locator-report` never constructs a `LocatorMemory`/
// `HealingTrust` instance (both have side effects on load — a generated
// salt is persisted, and an over-cap decisions ledger is rewritten). It
// reads each store's JSON file directly, defensively and only, with no
// loop able to run away on a huge or adversarial file.
const REPORT_ENTRY_CAP = 5000;

function readJsonFileOrNull(filePath) {
    let buffer;
    try {
        // Bounded read (same MAX_BYTES bound LocatorMemory itself enforces):
        // throws EFBIG instead of loading an arbitrarily large file into memory.
        buffer = LocatorMemoryWriter.readBoundedSync(filePath);
    } catch (error) {
        if (error.code === "ENOENT") return null;
        if (error.code === "EFBIG") throw new Error(`cannot read ${path.basename(filePath)}: file exceeds the size bound`);
        throw error;
    }
    try {
        return JSON.parse(buffer.toString("utf8"));
    } catch {
        // An unreadable store must not look like "no decisions": fail instead of reporting an empty period.
        throw new Error(`cannot read ${path.basename(filePath)}: not valid JSON`);
    }
}

function reportLocatorMemoryPath() {
    const override = process.env.FALCON_TEST_LOCATOR_MEMORY_PATH;
    return override || path.join(projectRoot(), "data", "locator_memory.json");
}

function loadLocatorEntriesReadOnly() {
    const raw = readJsonFileOrNull(reportLocatorMemoryPath());
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    // Same rule LocatorMemory itself applies on load (see LocatorMemory.js's
    // `_blockedEnvelope`/schemaVersion check): a mismatched schemaVersion is
    // rejected outright, never silently read as if it were current — so
    // this report can never disagree with `locator-list` about what a
    // mismatched store contains.
    if (raw.schemaVersion !== LocatorMemory.SCHEMA_VERSION) {
        throw new Error("locator memory store schemaVersion is not supported by this build");
    }
    if (!raw.entries || typeof raw.entries !== "object" || Array.isArray(raw.entries)) return [];
    return Object.entries(raw.entries)
        .slice(0, REPORT_ENTRY_CAP)
        .map(([key, entry]) => ({
            key,
            decisionHistory: entry && Array.isArray(entry.decisionHistory) ? entry.decisionHistory.slice(-HISTORY_MAX) : [],
        }));
}

function loadTrustDecisionsReadOnly() {
    const raw = readJsonFileOrNull((testSeamsEnabled() ? process.env.FALCON_TEST_HEALING_DECISIONS_PATH : undefined) || path.join(projectRoot(), "data", "healing_decisions.json"));
    return Array.isArray(raw) ? raw : [];
}

/**
 * Refuse to proceed if REPORTS_DIR (or anything on its path that this
 * function creates) is itself a symlink — a directory symlink would let
 * `--out`'s otherwise-confined filename resolve outside the real reports
 * directory even though the filename itself contains no "..". Creates
 * REPORTS_DIR (and its "reports" parent) only when each segment is
 * genuinely absent; never follows or replaces an existing symlink.
 */
async function ensureReportsDirIsReal() {
    for (const dir of [path.join(projectRoot(), "reports"), REPORTS_DIR]) {
        let stat;
        try {
            stat = await fs.promises.lstat(dir);
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
            await fs.promises.mkdir(dir);
            continue;
        }
        if (stat.isSymbolicLink()) {
            const err = new Error(`refusing to use "${path.basename(dir)}" because it is a symlink`);
            err.code = "EREPORTSDIRSYMLINK";
            throw err;
        }
        if (!stat.isDirectory()) {
            const err = new Error(`refusing to use "${path.basename(dir)}" because it is not a directory`);
            err.code = "EREPORTSDIRNOTDIR";
            throw err;
        }
    }
}

async function runLocatorReport(args) {
    const nowMs = Date.now();
    const parsed = parseReportArgs(args, nowMs);
    if (!parsed.ok) {
        console.error(parsed.error);
        process.exitCode = 2;
        return;
    }
    const { options } = parsed;

    let entries;
    let trustDecisions;
    try {
        // True read-only path: reads each store's JSON file directly, never
        // constructing a LocatorMemory/HealingTrust instance (see the doc
        // comment above loadLocatorEntriesReadOnly).
        entries = loadLocatorEntriesReadOnly();
        trustDecisions = loadTrustDecisionsReadOnly();
    } catch (error) {
        console.error(`Could not read the locator memory store: ${sanitizeField(error.message)}`);
        process.exitCode = 1;
        return;
    }

    // ReviewLedger.readRows() never throws (its own contract) and is read-only
    // (lstat + bounded read, no mutation); it has no `present` field, so
    // "present" is derived here: a ledger with at least one row inside its
    // own retention window is present, otherwise it has nothing to add.
    let ledger = null;
    const ReviewLedger = getReviewLedger();
    if (ReviewLedger) {
        const read = ReviewLedger.readRows(ReviewLedger.ledgerPath(path.dirname(reportLocatorMemoryPath())));
        ledger = { present: typeof read.firstAt === "string", firstAt: read.firstAt, droppedByRetention: read.droppedByRetention, rows: read.rows };
    }

    let report = buildAccountability({
        entries,
        trustDecisions,
        since: options.sinceMs,
        now: nowMs,
        thresholds: { bulkN: options.bulkN, bulkWindowMin: options.bulkWindowMin, bulkFastSec: options.bulkFastSec },
        ledger,
        groupBy: options.groupBy,
    });
    if (options.anonymizeActors) {
        // An empty or whitespace-only value is "genuinely blank" (per
        // .env.example's own convention for optional values) — unset, not a
        // too-short key: a random per-run key is used, same as when the
        // variable isn't set at all. Only a non-empty value under the
        // minimum length is refused.
        const rawKey = process.env.FALCON_ANONYMIZE_KEY;
        const isBlank = rawKey === undefined || rawKey.trim() === "";
        if (!isBlank && rawKey.length < ANONYMIZE_KEY_MIN_LEN) {
            console.error(`FALCON_ANONYMIZE_KEY must be at least ${ANONYMIZE_KEY_MIN_LEN} characters.`);
            process.exitCode = 2;
            return;
        }
        report = anonymizeActors(report);
    }

    const rendered = options.format === "json" ? JSON.stringify(report, null, 2) : renderMarkdown(report);

    if (options.out) {
        const outPath = resolveReportOutPath(options.out);
        try {
            await ensureReportsDirIsReal();
            const expectedRealDir = await fs.promises.realpath(REPORTS_DIR);
            // "wx": O_CREAT|O_EXCL|O_WRONLY — fails with EEXIST if the path
            // already exists in ANY form, including a symlink (dangling or
            // not), so this refuses both an existing file and a symlink
            // without a separate lstat race.
            // Write through the resolved directory, not the swappable lexical path, and
            // clean up through the same resolved path.
            const realOutPath = path.join(expectedRealDir, path.basename(outPath));
            const handle = await fs.promises.open(realOutPath, "wx", 0o600);
            try {
                await handle.writeFile(rendered);
            } finally {
                await handle.close();
            }
            // Test-only seam (mirrors FALCON_TEST_LOCATOR_MEMORY_PATH elsewhere):
            // widen the window between the write above and the realpath check
            // below so a test can swap REPORTS_DIR for a symlink in between.
            // Honoured only when the test store override is set, never in a normal run.
            if (testSeamsEnabled() && process.env.FALCON_TEST_RACE_DELAY_MS && process.env.FALCON_TEST_LOCATOR_MEMORY_PATH) {
                await new Promise((resolve) => setTimeout(resolve, Number(process.env.FALCON_TEST_RACE_DELAY_MS)));
            }
            // Close the lstat-then-write race: REPORTS_DIR could have been
            // replaced with a symlink between the check above and the write —
            // verify the file actually landed inside the real reports
            // directory, and delete it otherwise rather than leave it in
            // place through a swapped-in symlink.
            const actualRealDir = await fs.promises.realpath(path.dirname(outPath));
            if (actualRealDir !== expectedRealDir) {
                await fs.promises.unlink(realOutPath).catch(() => {});
                console.error("Refusing to keep report: the reports directory changed while writing.");
                process.exitCode = 1;
                return;
            }
        } catch (error) {
            if (error && (error.code === "EEXIST" || error.code === "EREPORTSDIRSYMLINK" || error.code === "EREPORTSDIRNOTDIR")) {
                console.error(`Refusing to write report: ${sanitizeField(error.code === "EEXIST" ? `existing path "${options.out}"` : error.message)}.`);
                process.exitCode = 2;
            } else {
                console.error(`Could not write report to "${sanitizeField(options.out)}": ${sanitizeField(error.message)}`);
                process.exitCode = 1;
            }
            return;
        }
        console.log(`Report written to ${path.relative(path.join(projectRoot(), "reports"), outPath)}`);
        return;
    }

    console.log(rendered);
}

/**
 * Privacy erasure: replace every stored `name` with the fixed token
 * `"erased"` across the review ledger, `data/healing_decisions.json`, and
 * `data/locator_memory.json`. Without `--yes`, this is a dry run — it counts
 * what would change in each store and writes nothing. Prints only counts,
 * never any row content. Exits 1 if any store cannot be erased (e.g. a
 * symlinked path).
 */
const ERASE_NAME_MAX_LEN = 128;
// Both the dashboard's default approvedBy and the CLI's own default/forced
// actor — erasing either wipes attribution for every decision nobody
// explicitly named an actor for, not one specific person. Allowed only with
// an explicit --yes and a loud warning, never silently.
const SHARED_DEFAULT_ACTORS = new Set(["dashboard", "cli"]);

async function runEraseActor(actor, name, flags) {
    const yes = flags.includes("--yes");
    const unknownFlags = flags.some((f) => f !== "--yes");
    if (!name || unknownFlags) {
        console.error('Usage: node scripts/healing/review.js erase-actor "<name>" [--yes]');
        process.exitCode = 2;
        return;
    }
    if (!name.trim() || name === "erased") {
        console.error("Refusing to erase: name must not be empty, whitespace-only, or the reserved token \"erased\".");
        process.exitCode = 2;
        return;
    }
    if (name.length > ERASE_NAME_MAX_LEN) {
        console.error(`Refusing to erase: name exceeds ${ERASE_NAME_MAX_LEN} characters.`);
        process.exitCode = 2;
        return;
    }
    if (SHARED_DEFAULT_ACTORS.has(name) && !yes) {
        console.error(
            `Refusing to erase actor "${name}" without --yes: this is a shared default actor, `
            + "not one specific person — erasing it wipes attribution for every decision made under it.",
        );
        process.exitCode = 2;
        return;
    }
    if (SHARED_DEFAULT_ACTORS.has(name) && yes) {
        console.error(`Warning: "${name}" is a shared default actor, not one specific person.`);
    }

    const storeDir = path.dirname(reportLocatorMemoryPath());

    let ledgerCount = 0;
    let decisionsCount = 0;
    let locatorCount = 0;
    try {
        const ReviewLedger = getReviewLedger();
        if (ReviewLedger) {
            ledgerCount = yes ? ReviewLedger.eraseActor(name, storeDir) : ReviewLedger.countActor(name, storeDir);
        }
        const trust = getHealingTrust();
        // FALCON_TEST_HEALING_DECISIONS_PATH, same seam `locator-report` already
        // honours: point only the decisions ledger at a temp store, never the
        // real data/healing_decisions.json, and never touch the pending file.
        const decisionsOverride = testSeamsEnabled() ? process.env.FALCON_TEST_HEALING_DECISIONS_PATH : undefined;
        if (decisionsOverride && trust.decisionsPath !== decisionsOverride) {
            trust.decisionsPath = decisionsOverride;
            trust.decisions = require(path.join("..", "..", "src", "core", "util", "AtomicJsonStore")).readJsonSync(decisionsOverride, []);
            trust._buildRejectionIndex();
        }
        decisionsCount = trust.eraseActor(name, { dryRun: !yes });
        if (yes) await trust._queue;
        locatorCount = getLocatorMemory().eraseActor(name, { dryRun: !yes });
        if (yes) await getLocatorMemory()._queue;
    } catch (error) {
        console.error(`Erasure failed: ${sanitizeField(error.message)}`);
        process.exitCode = 1;
        return;
    }

    // AC P2-1: a queued write can settle without throwing (writeJsonAtomic
    // never rejects by design) yet still fail to land durably — e.g. the
    // digest guard refusing a concurrently-changed locator_memory.json. That
    // must never print "Erased" and exit 0; detect it from each store's own
    // write-failure tracker and fail loudly, naming no actor.
    if (yes && (getHealingTrust().hasUnpersistedWriteFailure() || getLocatorMemory().hasUnpersistedWriteFailure())) {
        console.error("Erasure failed: a store write did not durably land on disk.");
        process.exitCode = 1;
        return;
    }

    console.log(
        `${yes ? "Erased" : "Would erase"} actor "${sanitizeField(name)}": `
        + `ledger=${ledgerCount}, healing_decisions=${decisionsCount}, locator_memory=${locatorCount}.`,
    );

    if (yes) {
        const ReviewLedger = getReviewLedger();
        if (ReviewLedger) {
            const appended = ReviewLedger.append({
                src: "t2", kind: "erase", actor, at: new Date().toISOString(),
                proposedAt: null, proposalId: null, count: ledgerCount + decisionsCount + locatorCount,
            }, storeDir);
            if (!appended) {
                console.error("Warning: the audit ledger row for this erasure could not be written.");
                process.exitCode = 1;
                return;
            }
        }
    }
}

const MIN_LEDGER_PRUNE_RETENTION_DAYS = 30;

/** Physically prune the review ledger to its retention window now,
 * regardless of file size, using the existing atomic compaction. */
function runLedgerPrune(actor, flags) {
    const yes = flags.includes("--yes");
    if (flags.some((f) => f !== "--yes")) {
        console.error("Usage: node scripts/healing/review.js ledger-prune [--yes]");
        process.exitCode = 2;
        return;
    }
    const ReviewLedger = getReviewLedger();
    if (!ReviewLedger) {
        console.log("No review ledger present; nothing to prune.");
        return;
    }
    const retentionDays = Number(process.env.FALCON_REVIEW_LEDGER_RETENTION_DAYS);
    if (Number.isInteger(retentionDays) && retentionDays > 0 && retentionDays < MIN_LEDGER_PRUNE_RETENTION_DAYS && !yes) {
        console.error(
            `Refusing to prune: FALCON_REVIEW_LEDGER_RETENTION_DAYS is set to ${retentionDays} days `
            + `(below the ${MIN_LEDGER_PRUNE_RETENTION_DAYS}-day minimum); pass --yes to prune anyway.`,
        );
        process.exitCode = 2;
        return;
    }
    const storeDir = path.dirname(reportLocatorMemoryPath());
    const filePath = ReviewLedger.ledgerPath(storeDir);
    const pruned = ReviewLedger.applyRetention(filePath, { force: true });
    console.log(pruned ? "Ledger pruned to its retention window." : "Nothing to prune.");
    if (pruned) {
        const appended = ReviewLedger.append({
            src: "t2", kind: "prune", actor, at: new Date().toISOString(),
            proposedAt: null, proposalId: null,
        }, storeDir);
        if (!appended) {
            console.error("Warning: the audit ledger row for this prune could not be written.");
            process.exitCode = 1;
            return;
        }
    }
}

/**
 * The CLI's actor for every decision/audit row it writes this run: the
 * real person or script behind the terminal, not a shared "cli" token that
 * blends every operator's approvals into one bulk-cap bucket and one
 * unattributed ledger row.
 *
 * `FALCON_ACTOR` (blank/unset) resolves to `cli:<os-username>` so even an
 * operator who never sets it still gets their own per-actor cap and ledger
 * rows, distinct from every other machine's `cli:<their-username>`.
 * `FALCON_ACTOR` set to a non-blank value is validated (<=128 chars, no
 * control/format characters, not the reserved `"dashboard"` actor) and used
 * verbatim; an invalid value prints an error and exits 2 without writing
 * anything.
 *
 * `"cli"` itself is never resolved to here — it remains only as a legacy
 * token recognised by `SHARED_DEFAULT_ACTORS` for rows written before this
 * change.
 */
function resolveActor() {
    const raw = process.env.FALCON_ACTOR;
    if (raw === undefined || raw.trim() === "") {
        let user = "unknown";
        try { user = os.userInfo().username || user; } catch { /* no passwd entry in some containers */ }
        return `cli:${user}`;
    }
    const lowered = raw.trim().toLowerCase();
    if (typeof raw !== "string" || raw.length > 128 || /[\p{Cc}\p{Cf}]/u.test(raw) || lowered === "dashboard" || lowered === "cli" || lowered.startsWith("cli:")) {
        console.error(
            'Invalid FALCON_ACTOR: must be 1-128 characters, contain no control characters, and not be "dashboard", "cli" or start with "cli:".',
        );
        return null;
    }
    return raw;
}

async function main() {
    const [, , command, arg, secondArg, thirdArg] = process.argv;
    const actor = resolveActor();
    if (actor === null) {
        process.exitCode = 2;
        return;
    }

    switch (command) {
        case "list":
        case undefined:
            printList(getHealingTrust().list());
            return;

        case "approve": {
            if (!arg || !secondArg) {
                console.error('Usage: node scripts/healing/review.js approve "<selector>" "<reason>"');
                process.exitCode = 1;
                return;
            }
            const shown = getHealingTrust().list().find((e) => e.original === arg);
            let decision;
            try {
                decision = getHealingTrust().approve(arg, { approvedBy: actor, suggested: shown?.suggested, reason: secondArg });
            } catch (error) {
                if (!error || (error.status !== 429 && error.status !== 409 && error.status !== 400)) throw error;
                if (error.status === 400) {
                    console.error(`Approval failed (400): ${error.message}. Usage: approve "<selector>" "<reason>"`);
                } else {
                    console.error(error.status === 429
                        ? "Approval rate limit reached; nothing was approved."
                        : `Approval failed (409): ${sanitizeField(error.message)}.`);
                }
                process.exitCode = 1;
                return;
            }
            await getHealingTrust()._queue;
            if (!decision) {
                console.error(`No pending entry for "${arg}".`);
                process.exitCode = 1;
                return;
            }
            console.log(`Approved "${sanitizeField(arg)}" -> "${sanitizeField(decision.suggested)}". Legacy decision recorded. Scoped locator approval is required for replay.`);
            return;
        }

        case "reject": {
            if (!arg) {
                console.error('Usage: node scripts/healing/review.js reject "<selector>" "<reason>"');
                process.exitCode = 1;
                return;
            }
            let decision;
            try {
                decision = getHealingTrust().reject(arg, { rejectedBy: actor, reason: secondArg });
            } catch (error) {
                if (!error || error.status !== 400) throw error;
                console.error(`Rejection failed (400): ${error.message}. Usage: reject "<selector>" "<reason>"`);
                process.exitCode = 1;
                return;
            }
            await getHealingTrust()._queue;
            if (!decision) {
                console.error(`No pending entry for "${arg}".`);
                process.exitCode = 1;
                return;
            }
            console.log(`Rejected "${sanitizeField(arg)}" -> "${sanitizeField(decision.suggested)}". Discarded; not written to LocatorStore.`);
            return;
        }

        case "approve-all": {
            // Validated BEFORE any approval is attempted: a missing/invalid
            // --reason must approve zero entries, not approve some and then
            // fail partway through.
            const reasonFlag = process.argv.slice(3).find((f) => f.startsWith("--reason="));
            const bulkReason = reasonFlag ? reasonFlag.slice("--reason=".length) : undefined;
            if (!bulkReason || bulkReason.trim() === "") {
                console.error('Usage: node scripts/healing/review.js approve-all --reason="<text>"');
                process.exitCode = 1;
                return;
            }
            const entries = getHealingTrust().list();
            let approved = 0;
            for (const entry of entries) {
                try {
                    if (getHealingTrust().approve(entry.original, { approvedBy: actor, suggested: entry.suggested, reason: bulkReason })) approved++;
                } catch (error) {
                    if (!error || (error.status !== 429 && error.status !== 409)) throw error;
                    if (error.status === 429) {
                        console.error("Approval rate limit reached; the remaining fixes stay pending.");
                        process.exitCode = 1;
                        break;
                    }
                    // Expired entry: skip it and keep approving the rest.
                    console.error(`Skipped expired proposal for "${sanitizeField(entry.original)}" (409): ${sanitizeField(error.message)}.`);
                    process.exitCode = 1;
                }
            }
            await getHealingTrust()._queue;
            console.log(`Approved ${approved} of ${entries.length} pending fix(es).`);
            return;
        }

        // ── Tier 2.5 — scoped locator evidence (Phase 14) ──────────────────

        case "locator-list":
            printLocatorList(Object.values(getLocatorMemory().list()));
            return;

        case "locator-show": {
            if (!arg) {
                console.error('Usage: node scripts/healing/review.js locator-show "<identity-key>"');
                process.exitCode = 1;
                return;
            }
            const entry = getLocatorMemory().getEntry(arg);
            if (!entry) {
                console.error(`No tracked identity for key "${sanitizeField(arg)}".`);
                process.exitCode = 1;
                return;
            }
            entry.key = arg;
            printLocatorEntry(entry);
            if (entry.pendingCandidate) getLocatorMemory().recordOpen(arg, entry.pendingCandidate.proposalId, actor);
            return;
        }

        case "locator-approve":
        case "locator-reject":
        case "locator-rollback": {
            const kind = command.slice("locator-".length);
            if (!arg || !secondArg || (kind === "reject" && !thirdArg)) {
                console.error(`Usage: node scripts/healing/review.js ${command} "<identity-key>" "<${kind === "rollback" ? "expected-revision" : "proposal-id"}>" ${kind === "reject" ? '"<reason>"' : '["note"]'}`);
                process.exitCode = 1;
                return;
            }
            const decision = await getLocatorMemory().decide(kind, arg, {
                actor, proposalId: kind === "rollback" ? undefined : secondArg,
                expectedRevision: kind === "rollback" ? secondArg : undefined, note: thirdArg,
            });
            if (!decision.ok) {
                // 84-A5: on a stale/revoked 409, name the current revision so
                // the operator can re-read and retry rather than guessing.
                const staleSuffix = decision.status === 409 && typeof decision.currentRevision === "string"
                    ? ` Stale: current revision is ${sanitizeField(decision.currentRevision)}.`
                    : "";
                console.error(`Locator decision failed (${decision.status}): ${sanitizeField(decision.error)}.${staleSuffix}`);
                process.exitCode = 1;
                return;
            }
            console.log(`Persisted ${kind} decision for "${sanitizeField(arg)}".`);
            return;
        }

        case "locator-report":
            await runLocatorReport(process.argv.slice(3));
            return;

        case "erase-actor":
            await runEraseActor(actor, arg, process.argv.slice(4));
            return;

        case "ledger-prune":
            runLedgerPrune(actor, process.argv.slice(3));
            return;

        default:
            console.error(
                `Unknown command "${command}". Use: list | approve <selector> | reject <selector> <reason> | approve-all | `
                + "locator-list | locator-show <key> | locator-approve <key> | locator-reject <key> <proposal-id> <reason> | locator-rollback <key> [note] | "
                + "locator-report [--since=<Nd|ISO>] [--group-by=month|quarter] [--format=json|md] [--out=<file>] [--bulk-n=<n>] [--bulk-window-min=<n>] [--bulk-fast-sec=<n>] [--anonymize-actors] | "
                + "erase-actor <name> [--yes] | ledger-prune [--yes]",
            );
            process.exitCode = 1;
    }
}

if (require.main === module) main();
else module.exports = { ageNote, printList, proposedAgo, parseReportArgs, parseSince, renderMarkdown, resolveReportOutPath, REPORTS_DIR };
