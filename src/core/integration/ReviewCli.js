"use strict";

/**
 * ReviewCli — scoped-locator rendering and a read-only proposal reader.
 *
 * `printLocatorList`/`printLocatorEntry` and their `describe*`/age helpers
 * were moved here verbatim (D4) from scripts/healing/review.js so a
 * read-only caller (falcon.js's `proposals list|show`) can render the same
 * output without pulling in review.js's mutable, side-effecting
 * `getLocatorMemory()`. The only shape change is that each function now
 * RETURNS a string instead of calling console.log per line, and takes the
 * proposal TTL/expiry as parameters instead of reading them off a live
 * `LocatorMemory` instance — review.js supplies those from its own store,
 * `loadProposalsReadOnly` below computes the same pure values without ever
 * constructing one. Joining the returned lines with "\n" and printing the
 * result once produces the exact same bytes as the original per-line
 * console.log calls, so review.js's own output is unchanged.
 */

const fs = require("fs");
const path = require("path");
const { sanitizeField } = require("../util/OutputSafe");
const { projectRoot } = require("../util/projectRoot");
const LocatorMemory = require("../locator/LocatorMemory");
const { hash, MAX_BYTES } = require("../locator/LocatorMemoryValidation");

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

// Age and expiry run from `firstSeen` (when the proposal was first made),
// never `lastSeen` (when the matcher most recently re-sighted it) — a
// recurring heal must still age and eventually expire.
function proposedAgo(firstSeen) {
  const seen = Date.parse(firstSeen);
  if (!Number.isFinite(seen) || seen < 86400000 || seen - Date.now() > 86400000) return "proposed age unknown";
  const days = Math.floor((Date.now() - seen) / 86400000);
  return `proposed ${days}d ago`;
}

/**
 * `ttlDays`/`expired` are passed in rather than read off a live store: the
 * caller (review.js's mutable commands, or `loadProposalsReadOnly` below)
 * computes them from whichever store it has.
 */
function ageNote(seenAt, ttlDays, expired) {
  const seen = Date.parse(seenAt);
  if (!Number.isFinite(seen) || seen < 86400000 || seen - Date.now() > 86400000) return ttlDays > 0 ? " (age unknown: EXPIRED, cannot be approved)" : "";
  return ttlDays > 0 ? ` (approvable for ${ttlDays}d${expired ? ": EXPIRED, cannot be approved" : ""})` : "";
}

function printLocatorList(entries, { ttlDays = 30, isExpired = () => false } = {}) {
  const pending = entries.filter((entry) => entry.pendingCandidate);
  if (pending.length === 0) return "No scoped locator candidates awaiting review.";
  const lines = [`${pending.length} scoped locator candidate(s) awaiting review:\n`];
  for (const entry of pending) {
    lines.push(`  ${describeIdentity(entry.identity)}`);
    lines.push(`    key: ${sanitizeField(entry.key)}`);
    lines.push(`    proposal: ${sanitizeField(entry.pendingCandidate.proposalId)}`);
    lines.push(`    revision: ${sanitizeField(entry.revision)}`);
    lines.push(`    current trust: ${sanitizeField(entry.trust)}`);
    lines.push(`    proposed: ${sanitizeField(entry.pendingCandidate.selector)}`);
    lines.push(`    scores: ${describeContributions(entry.pendingCandidate.contributions)}`);
    lines.push(`    margin: ${sanitizeField(entry.pendingCandidate.margin)}`);
    lines.push(`    runner-up: ${sanitizeField(entry.pendingCandidate.runnerUp?.selector ?? "none")}`);
    lines.push(`    evidence: ${sanitizeField(JSON.stringify(entry.pendingCandidate.evidence || {}))}`);
    lines.push(`    alternatives: ${sanitizeField(JSON.stringify(entry.pendingCandidate.alternativesConsidered || []))}`);
    lines.push(`    seen ${sanitizeField(entry.pendingCandidate.occurrences)}x, ${proposedAgo(entry.pendingCandidate.firstSeen)}, last seen ${sanitizeField(entry.pendingCandidate.lastSeen)}${ageNote(entry.pendingCandidate.firstSeen, ttlDays, isExpired(entry.pendingCandidate.firstSeen))}`);
    const previouslyRejected = entry.pendingCandidate.previouslyRejected;
    if (previouslyRejected && previouslyRejected.count > 0) {
      const lastBy = sanitizeField(previouslyRejected.lastRejectedBy ?? "(unknown)");
      lines.push(`    ⚠ previously rejected ${previouslyRejected.count} time(s), last by ${lastBy} at ${sanitizeField(previouslyRejected.lastRejectedAt)}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

function printLocatorEntry(entry, { ttlDays = 30, isExpired = () => false } = {}) {
  const lines = [`  ${describeIdentity(entry.identity)}`];
  lines.push(`    key: ${sanitizeField(entry.key)}`);
  lines.push(`    revision: ${sanitizeField(entry.revision)}`);
  lines.push(`    trust: ${sanitizeField(entry.trust)}`);
  lines.push(`    first seen ${sanitizeField(entry.firstSeen)}, last seen ${sanitizeField(entry.lastSeen)}`);
  lines.push("    trusted signature:");
  for (const line of describeSignature(entry.signature)) lines.push(line);
  if (entry.pendingCandidate) {
    lines.push("    pending candidate:");
    lines.push(`      proposal: ${sanitizeField(entry.pendingCandidate.proposalId)}`);
    lines.push(`      proposed: ${sanitizeField(entry.pendingCandidate.selector)}`);
    lines.push(`      scores: ${describeContributions(entry.pendingCandidate.contributions)}`);
    // Expiry runs from firstSeen, same as printLocatorList and the store
    // itself (LocatorMemory#proposalExpired) — never lastSeen, which a
    // recurring heal keeps refreshing.
    lines.push(`      seen ${sanitizeField(entry.pendingCandidate.occurrences)}x, last ${sanitizeField(entry.pendingCandidate.lastSeen)}${ageNote(entry.pendingCandidate.firstSeen, ttlDays, isExpired(entry.pendingCandidate.firstSeen))}`);
    const previouslyRejected = entry.pendingCandidate.previouslyRejected;
    if (previouslyRejected && previouslyRejected.count > 0) {
      const lastBy = sanitizeField(previouslyRejected.lastRejectedBy ?? "(unknown)");
      lines.push(`      ⚠ previously rejected ${previouslyRejected.count} time(s), last by ${lastBy} at ${sanitizeField(previouslyRejected.lastRejectedAt)}`);
    }
  } else {
    lines.push("    pending candidate: (none)");
  }
  if (Array.isArray(entry.revocationHistory) && entry.revocationHistory.length) {
    lines.push("    revocation history:");
    for (const row of entry.revocationHistory) {
      const note = row && row.note ? ` — ${sanitizeField(row.note)}` : "";
      lines.push(`      ${sanitizeField(row?.at ?? "(unknown time)")} by ${sanitizeField(row?.actor ?? "(unknown)")}${note}`);
    }
  }
  // Prior decisions: this is a local review log, not proof of
  // identity — it records what an operator did here, not who the operator
  // actually is.
  if (Array.isArray(entry.decisionHistory) && entry.decisionHistory.length) {
    lines.push("    prior decisions (local review log, not identity proof):");
    for (const row of entry.decisionHistory) {
      const note = row && row.note ? ` — ${sanitizeField(row.note)}` : "";
      const proposed = row?.proposal?.selector ? ` proposed=${sanitizeField(row.proposal.selector)}` : "";
      lines.push(`      ${sanitizeField(row?.at ?? "(unknown time)")} ${sanitizeField(row?.kind ?? "(unknown)")} by ${sanitizeField(row?.actor ?? "(unknown)")}${proposed}${note}`);
    }
  } else {
    lines.push("    prior decisions: (none)");
  }
  return lines.join("\n");
}

// ── Read-only proposal loading (falcon proposals list|show) ────────────────
//
// Mirrors review.js's own `loadLocatorEntriesReadOnly`/schemaVersion rule:
// never constructs a `LocatorMemory` (that has load-time side effects — a
// generated salt is persisted, an over-cap legacy row is rewritten); reads
// the store's JSON file directly, bounded, and only.

const MAX_LIST_ENTRIES = 5000;

function testSeamsEnabled(env = process.env) {
  return env.NODE_ENV === "test" || env.FALCON_TEST_MODE === "1";
}

function locatorMemoryPath(env = process.env) {
  const override = testSeamsEnabled(env) ? env.FALCON_TEST_LOCATOR_MEMORY_PATH : undefined;
  return override || path.join(projectRoot(), "data", "locator_memory.json");
}

/** FALCON_LOCATOR_PROPOSAL_TTL_DAYS: blank = 30, "0" = never expires. Pure
 * duplicate of LocatorMemory#proposalTtlDays — kept tiny and dependency-free
 * so this read-only path never has to construct a LocatorMemory instance. */
function ttlDaysFromEnv(env = process.env) {
  const raw = String(env.FALCON_LOCATOR_PROPOSAL_TTL_DAYS ?? "").trim();
  if (raw === "") return 30;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 3650 ? n : 30;
}

/** Pure duplicate of LocatorMemory#proposalExpired's formula (fail closed: an
 * unreadable or implausibly-future `seenAt` counts as expired). */
function isProposalExpired(seenAt, ttlDays, now = Date.now()) {
  if (!(ttlDays > 0)) return false;
  const seen = Date.parse(seenAt);
  return !Number.isFinite(seen) || seen - now > 86400000 || now - seen > ttlDays * 86400000;
}

/** Pure duplicate of LocatorMemory#_revision — a hash of the entry with its
 * ever-changing timestamp/counter fields excluded, so re-seeing an unchanged
 * proposal doesn't look like a new revision. */
function substantive(v) {
  if (Array.isArray(v)) return v.map(substantive);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v)
        .filter(([k]) => !["lastSeen", "firstSeen", "occurrences", "capturedAt"].includes(k))
        .map(([k, value]) => [k, substantive(value)]),
    );
  }
  return v;
}
function revisionOf(entry) {
  return hash(substantive(entry));
}

/**
 * Bounded read that never follows a symlink — closes the exact TOCTOU gap
 * between the caller's `lstatSync` check above and this read: if the path
 * was swapped for a symlink in between, `O_NOFOLLOW` makes `open` fail with
 * `ELOOP` instead of silently reading through it. Local to this read-only
 * path rather than a change to the shared `LocatorMemoryWriter.readBoundedSync`
 * (other callers there construct/own the file and don't face this swap).
 */
function _readBoundedNoFollowSync(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("locator memory store is not a regular file");
    if (stat.size > MAX_BYTES) throw Object.assign(new Error("memory file exceeds size bound"), { code: "EFBIG" });
    const chunks = [];
    let total = 0;
    while (total <= MAX_BYTES) {
      const buffer = Buffer.alloc(Math.min(65536, MAX_BYTES + 1 - total));
      const count = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      total += count;
      chunks.push(buffer.subarray(0, count));
    }
    if (total > MAX_BYTES) throw Object.assign(new Error("memory file exceeds size bound"), { code: "EFBIG" });
    return Buffer.concat(chunks, total);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Pure duplicate of LocatorMemory#_buildRejectionIndex +
 * LocatorMemory#previouslyRejected — the raw store's own `rejections` array,
 * folded the same way, so the read-only list shows the same "previously
 * rejected" warning `LocatorMemory.list()` does instead of silently dropping
 * it (this path never constructs a LocatorMemory instance). */
function _rejectionIndexOf(rejections) {
  const index = new Map();
  for (const row of Array.isArray(rejections) ? rejections : []) {
    if (!row || typeof row !== "object") continue;
    if (typeof row.identityKey !== "string" || typeof row.candidateSelector !== "string") continue;
    if (typeof row.rejectedAt !== "string" || Number.isNaN(Date.parse(row.rejectedAt))) continue;
    const key = JSON.stringify([row.identityKey, row.candidateSelector]);
    const prior = index.get(key) ?? { count: 0, lastRejectedAt: null, lastRejectedBy: null };
    index.set(key, {
      count: prior.count + 1,
      lastRejectedAt: row.rejectedAt,
      lastRejectedBy: typeof row.rejectedBy === "string" ? row.rejectedBy : null,
    });
  }
  return index;
}
function _previouslyRejected(index, identityKey, candidateSelector) {
  const found = index.get(JSON.stringify([identityKey, candidateSelector]));
  return found ? { ...found } : { count: 0, lastRejectedAt: null, lastRejectedBy: null };
}

/**
 * Read-only loader for `falcon proposals list|show`. Returns
 * `{ ok:true, entries:Map }` or `{ ok:false, error }`. Refuses a symlinked
 * store outright (a swapped-in symlink could otherwise redirect this read
 * anywhere on disk even though the CLI never accepts a path argument), and
 * is bounded by LocatorMemoryWriter's own size cap. Keyed by a `Map` (never
 * plain-object property access) so a stored identity key of `"__proto__"`
 * reads back as an ordinary entry instead of colliding with the prototype
 * chain.
 */
function loadProposalsReadOnly(filePath) {
  let lst;
  try {
    lst = fs.lstatSync(filePath);
  } catch (error) {
    if (error.code === "ENOENT") return { ok: true, entries: new Map() };
    return { ok: false, error: error.message };
  }
  if (lst.isSymbolicLink()) return { ok: false, error: "refusing to read a symlinked locator memory store" };
  if (!lst.isFile()) return { ok: false, error: "locator memory store is not a regular file" };

  let buffer;
  try {
    buffer = _readBoundedNoFollowSync(filePath);
  } catch (error) {
    if (error.code === "ELOOP") return { ok: false, error: "refusing to read a symlinked locator memory store" };
    if (error.code === "EFBIG") return { ok: false, error: "locator memory store exceeds the size bound" };
    return { ok: false, error: error.message };
  }
  let raw;
  try {
    raw = JSON.parse(buffer.toString("utf8"));
  } catch {
    return { ok: false, error: "locator memory store is not valid JSON" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: true, entries: new Map() };
  // Same rule LocatorMemory itself applies on load: a mismatched
  // schemaVersion is rejected outright, never silently read as current.
  if (raw.schemaVersion !== LocatorMemory.SCHEMA_VERSION) {
    return { ok: false, error: "locator memory store schemaVersion is not supported by this build" };
  }
  if (!raw.entries || typeof raw.entries !== "object" || Array.isArray(raw.entries)) return { ok: true, entries: new Map() };

  const rejectionIndex = _rejectionIndexOf(raw.rejections);
  const entries = new Map();
  const all = Object.entries(raw.entries);
  // Refused rather than truncated: a partial list would read as the whole one.
  if (all.length > MAX_LIST_ENTRIES) return { ok: false, error: `locator memory store has more than ${MAX_LIST_ENTRIES} entries` };
  for (const [key, value] of all) {
    if (!value || typeof value !== "object") continue;
    const pendingCandidate = value.pendingCandidate && typeof value.pendingCandidate === "object"
      ? { ...value.pendingCandidate, previouslyRejected: _previouslyRejected(rejectionIndex, key, value.pendingCandidate.selector) }
      : value.pendingCandidate;
    let revision;
    try {
      revision = revisionOf(value);
    } catch {
      return { ok: false, error: "locator memory store is nested too deeply" };
    }
    entries.set(key, { ...value, key, revision, pendingCandidate });
  }
  return { ok: true, entries };
}

module.exports = {
  describeContributions,
  describeSignature,
  describeIdentity,
  proposedAgo,
  ageNote,
  printLocatorList,
  printLocatorEntry,
  locatorMemoryPath,
  ttlDaysFromEnv,
  isProposalExpired,
  loadProposalsReadOnly,
};
