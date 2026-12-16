#!/usr/bin/env node
/** Scoped repair review. Legacy decisions remain inspectable but do not
 * authorize automatic replay; use locator-* commands for scoped proposals.
 *
 * node scripts/healing/review.js locator-list
 * node scripts/healing/review.js locator-show "<identity-key>"
 * node scripts/healing/review.js locator-approve "<identity-key>" "<proposal-id>"
 * node scripts/healing/review.js locator-reject "<identity-key>" "<proposal-id>"
 * node scripts/healing/review.js locator-rollback "<identity-key>" "<revision>" ["note"]
 * node scripts/healing/review.js locator-report [--since=<Nd|ISO>] [--format=json|md] [--out=<file>]
 *                                                [--bulk-n=<n>] [--bulk-window-min=<n>] [--bulk-fast-sec=<n>]
 */
const fs = require("fs");
const path = require("path");
const HealingTrust = require(path.join("..", "..", "src", "core", "AIHealer", "HealingTrust"));
const LocatorMemory = require(path.join("..", "..", "src", "core", "locator", "LocatorMemory"));
const { sanitizeField } = require(path.join("..", "..", "src", "core", "util", "OutputSafe"));
const { buildAccountability } = require(path.join("..", "..", "src", "core", "locator", "AccountabilityReport"));
const { projectRoot } = require(path.join("..", "..", "src", "core", "util", "projectRoot"));

// FALCON_TEST_LOCATOR_MEMORY_PATH lets tests point this CLI at a temp store
// instead of the real data/locator_memory.json, the same way other CLI
// regression fixtures redirect HealingTrust/FlakinessTracker — the option is
// already part of LocatorMemory's public constructor, not a new capability.
const locatorMemory = new LocatorMemory({ memoryPath: process.env.FALCON_TEST_LOCATOR_MEMORY_PATH });

function ageNote(lastSeen) {
    const seen = Date.parse(lastSeen);
    const ttl = locatorMemory.proposalTtlDays();
    const expired = locatorMemory.proposalExpired({ lastSeen });
    // An unreadable time is stored as the epoch, and a time well in the future is not an age either.
    if (!Number.isFinite(seen) || seen < 86400000 || seen - Date.now() > 86400000) return ttl > 0 ? " (age unknown: EXPIRED, cannot be approved)" : "";
    const days = Math.floor((Date.now() - seen) / 86400000);
    return ` (${days}d old${ttl > 0 ? `, approvable for ${ttl}d${expired ? ": EXPIRED, cannot be approved" : ""}` : ""})`;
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
        console.log(`    seen ${entry.occurrences}x, last ${sanitizeField(entry.lastSeen)}`);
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
    console.log(`    seen ${entry.pendingCandidate.occurrences}x, last ${sanitizeField(entry.pendingCandidate.lastSeen)}${ageNote(entry.pendingCandidate.lastSeen)}`);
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

/** `{ ok:true, ms }` or `{ ok:false }` — never throws, never guesses. */
function parseSince(raw, nowMs) {
    const daysMatch = SINCE_DAYS_RE.exec(raw);
    if (daysMatch) return { ok: true, ms: nowMs - Number(daysMatch[1]) * 86400000 };
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return { ok: true, ms: parsed };
    return { ok: false };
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
    const options = { sinceMs: nowMs - 30 * 86400000, format: "md", out: null, bulkN: 10, bulkWindowMin: 60, bulkFastSec: 15 };
    const KNOWN = new Set(["since", "format", "out", "bulk-n", "bulk-window-min", "bulk-fast-sec"]);
    for (const token of args) {
        const match = /^--([a-z-]+)=(.*)$/.exec(token);
        if (!match) return { ok: false, error: `Bad argument "${token}": expected --flag=value.` };
        const [, name, value] = match;
        if (!KNOWN.has(name)) return { ok: false, error: `Unknown flag "--${name}".` };
        if (value === "") return { ok: false, error: `Flag "--${name}" needs a value.` };
        switch (name) {
            case "since": {
                const parsed = parseSince(value, nowMs);
                if (!parsed.ok) return { ok: false, error: `Bad --since value "${value}": expected "<N>d" or an ISO date.` };
                options.sinceMs = parsed.ms;
                break;
            }
            case "format":
                if (value !== "json" && value !== "md") return { ok: false, error: `Bad --format value "${value}": expected "json" or "md".` };
                options.format = value;
                break;
            case "out":
                if (value.includes("/") || value.includes("\\") || value.includes("..") || path.isAbsolute(value)) {
                    return { ok: false, error: `Bad --out value "${value}": a plain filename is required, no path separators.` };
                }
                options.out = value;
                break;
            case "bulk-n": {
                const n = parsePositiveInt(value);
                if (n === null) return { ok: false, error: `Bad --bulk-n value "${value}": expected a positive integer.` };
                options.bulkN = n;
                break;
            }
            case "bulk-window-min": {
                const n = parsePositiveInt(value);
                if (n === null) return { ok: false, error: `Bad --bulk-window-min value "${value}": expected a positive integer.` };
                options.bulkWindowMin = n;
                break;
            }
            case "bulk-fast-sec": {
                const n = parsePositiveInt(value);
                if (n === null) return { ok: false, error: `Bad --bulk-fast-sec value "${value}": expected a positive integer.` };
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

function renderMarkdown(report) {
    const lines = [];
    lines.push("# Repair accountability report");
    lines.push("");
    lines.push(`Window: ${sanitizeField(report.window.since)} to ${sanitizeField(report.window.now)} (start inclusive, end exclusive).`);
    lines.push(`Complete: ${report.complete}.${report.complete ? "" : " History is bounded and one or more entries may hide decisions older than the window start — see truncated entries below."}`);
    lines.push("");
    lines.push("## Counts");
    lines.push(`- decided: ${report.counts.decided} (approved: ${report.counts.approved}, rejected: ${report.counts.rejected})`);
    lines.push(`- reverted: ${report.counts.reverted}`);
    lines.push(`- rollback_unmatched: ${report.counts.rollbackUnmatched}`);
    lines.push(`- skipped (unparseable timestamps): ${report.counts.skipped}`);
    lines.push(`- time-to-decision: median ${formatMs(report.timeToDecision.medianMs)}, p90 ${formatMs(report.timeToDecision.p90Ms)}`);
    lines.push("");
    lines.push("## Per actor");
    if (report.actors.length === 0) {
        lines.push("(no decided rows in window)");
    } else {
        lines.push("| actor | decided | approved | rejected | reverted | median | p90 |");
        lines.push("|---|---|---|---|---|---|---|");
        for (const a of report.actors) {
            lines.push(`| ${sanitizeField(a.actor)} | ${a.decided} | ${a.approved} | ${a.rejected} | ${a.reverted} | ${formatMs(a.medianMs)} | ${formatMs(a.p90Ms)} |`);
        }
    }
    lines.push("");
    lines.push("## Rubber-stamp signal (warn only — does not block approvals)");
    if (report.bulkWarnings.length === 0) {
        lines.push("(none)");
    } else {
        for (const w of report.bulkWarnings) {
            lines.push(`- ${sanitizeField(w.actor)}: ${w.count} decisions from ${sanitizeField(w.windowStart)}, median ${formatMs(w.medianMs)}`);
        }
    }
    lines.push("");
    lines.push(`## Limits`);
    lines.push(`- decision history is bounded to ${report.limits.historyMaxRows} rows per entry; older rows are evicted.`);
    if (report.truncatedEntries.length) {
        lines.push(`- ${report.truncatedEntries.length} entr${report.truncatedEntries.length === 1 ? "y" : "ies"} may be missing decisions inside this window because of that bound.`);
    }
    lines.push("");
    return lines.join("\n");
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
        // Read-only: list() returns defensive copies; nothing here ever calls
        // approve/reject/rollback/save.
        entries = Object.values(locatorMemory.list());
        trustDecisions = Array.isArray(HealingTrust.decisions) ? HealingTrust.decisions : [];
    } catch (error) {
        console.error(`Could not read the locator memory store: ${sanitizeField(error.message)}`);
        process.exitCode = 1;
        return;
    }

    const report = buildAccountability({
        entries,
        trustDecisions,
        since: options.sinceMs,
        now: nowMs,
        thresholds: { bulkN: options.bulkN, bulkWindowMin: options.bulkWindowMin, bulkFastSec: options.bulkFastSec },
    });

    const rendered = options.format === "json" ? JSON.stringify(report, null, 2) : renderMarkdown(report);

    if (options.out) {
        const outPath = resolveReportOutPath(options.out);
        try {
            await fs.promises.mkdir(REPORTS_DIR, { recursive: true });
            // "wx": O_CREAT|O_EXCL|O_WRONLY — fails with EEXIST if the path
            // already exists in ANY form, including a symlink (dangling or
            // not), so this refuses both an existing file and a symlink
            // without a separate lstat race.
            await fs.promises.writeFile(outPath, rendered, { flag: "wx" });
        } catch (error) {
            if (error && error.code === "EEXIST") {
                console.error(`Refusing to overwrite existing path "${sanitizeField(options.out)}".`);
                process.exitCode = 2;
            } else {
                console.error(`Could not write report to "${sanitizeField(options.out)}": ${sanitizeField(error.message)}`);
                process.exitCode = 1;
            }
            return;
        }
        console.log(`Report written to ${outPath}`);
        return;
    }

    console.log(rendered);
}

async function main() {
    const [, , command, arg, secondArg, thirdArg] = process.argv;

    switch (command) {
        case "list":
        case undefined:
            printList(HealingTrust.list());
            return;

        case "approve": {
            if (!arg) {
                console.error('Usage: node scripts/healing/review.js approve "<selector>"');
                process.exitCode = 1;
                return;
            }
            const shown = HealingTrust.list().find((e) => e.original === arg);
            const decision = HealingTrust.approve(arg, { approvedBy: "cli", suggested: shown?.suggested });
            await HealingTrust._queue;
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
                console.error('Usage: node scripts/healing/review.js reject "<selector>"');
                process.exitCode = 1;
                return;
            }
            const decision = HealingTrust.reject(arg, { rejectedBy: "cli" });
            await HealingTrust._queue;
            if (!decision) {
                console.error(`No pending entry for "${arg}".`);
                process.exitCode = 1;
                return;
            }
            console.log(`Rejected "${sanitizeField(arg)}" -> "${sanitizeField(decision.suggested)}". Discarded; not written to LocatorStore.`);
            return;
        }

        case "approve-all": {
            const entries = HealingTrust.list();
            for (const entry of entries) HealingTrust.approve(entry.original, { approvedBy: "cli", suggested: entry.suggested });
            await HealingTrust._queue;
            console.log(`Approved ${entries.length} pending fix(es).`);
            return;
        }

        // ── Tier 2.5 — scoped locator evidence (Phase 14) ──────────────────

        case "locator-list":
            printLocatorList(Object.values(locatorMemory.list()));
            return;

        case "locator-show": {
            if (!arg) {
                console.error('Usage: node scripts/healing/review.js locator-show "<identity-key>"');
                process.exitCode = 1;
                return;
            }
            const entry = locatorMemory.getEntry(arg);
            if (!entry) {
                console.error(`No tracked identity for key "${sanitizeField(arg)}".`);
                process.exitCode = 1;
                return;
            }
            entry.key = arg;
            printLocatorEntry(entry);
            return;
        }

        case "locator-approve":
        case "locator-reject":
        case "locator-rollback": {
            const kind = command.slice("locator-".length);
            if (!arg || !secondArg) {
                console.error(`Usage: node scripts/healing/review.js ${command} "<identity-key>" "<${kind === "rollback" ? "expected-revision" : "proposal-id"}>" ["note"]`);
                process.exitCode = 1;
                return;
            }
            const decision = await locatorMemory.decide(kind, arg, {
                actor: "cli", proposalId: kind === "rollback" ? undefined : secondArg,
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

        default:
            console.error(
                `Unknown command "${command}". Use: list | approve <selector> | reject <selector> | approve-all | `
                + "locator-list | locator-show <key> | locator-approve <key> | locator-reject <key> | locator-rollback <key> [note] | "
                + "locator-report [--since=<Nd|ISO>] [--format=json|md] [--out=<file>] [--bulk-n=<n>] [--bulk-window-min=<n>] [--bulk-fast-sec=<n>]",
            );
            process.exitCode = 1;
    }
}

if (require.main === module) main();
else module.exports = { ageNote, parseReportArgs, parseSince, renderMarkdown, resolveReportOutPath, REPORTS_DIR };
