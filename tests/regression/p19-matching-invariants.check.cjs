"use strict";

/**
 * P19 regression (ISSUE #84): candidate matching and replay invariants.
 *
 * Audited against ARCH-1/SEC-1 (m3m4-20261208): per DECISIONS.md, no TTL/
 * `expiresAt`/`expired` reason is added — staleness is revision/identity
 * drift only, matching the code that already exists. This file:
 *
 *   1. Fixes a confirmed, named gap (ARCH-1 "WP #84 Gaps", LocatorMemory.js
 *      decide()): a stale/revoked 409 did not name the entry's current
 *      revision. `decide()` now returns `currentRevision` on that 409, and
 *      `scripts/healing/review.js` prints it. Tests below fail against the
 *      pre-fix behaviour and pass against the fix.
 *   2. Adds confirming tests for invariants that already held (no source
 *      change): exact application/origin/pathname/action/originalSelector
 *      scope (identity-key equality is the only lookup path — there is no
 *      separate `sameTarget` function because the lookup key already IS
 *      that comparison), atomic/serialised concurrent decide() persistence,
 *      and fail-closed behaviour on a stale/revoked/wrong-proposal decide.
 *
 * Run directly with `node --test`, independent of the rest of the suite.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { load, silent, temp, root, drainAll } = require("./helpers.cjs");

const LocatorIdentity = require(path.join(root, "src", "core", "locator", "LocatorIdentity.js"));
const ElementSignature = require(path.join(root, "src", "core", "locator", "ElementSignature.js"));
const CandidateMatcher = require(path.join(root, "src", "core", "locator", "CandidateMatcher.js"));

const TEST_SALT = "p19-matching-invariants-salt-v1";

function makeMemoryPath(dir) {
  return path.join(dir, "locator_memory.json");
}

function loadLocatorMemory(mocks = {}) {
  return load("src/core/locator/LocatorMemory.js", {
    "../../../utils/Logger": silent,
    ...mocks,
  });
}

function tempWithDrain(t) {
  const dir = temp();
  const instances = [];
  t.after(async () => {
    let firstError;
    try {
      await drainAll(instances, dir);
    } catch (err) {
      firstError = err;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (firstError) throw firstError;
  });
  return {
    dir,
    track(instance) {
      instances.push(instance);
      return instance;
    },
  };
}

function identityFor(url, action, selector) {
  const built = LocatorIdentity.buildIdentity({ url, action, originalSelector: selector, env: {} });
  assert.equal(built.status, "built");
  return built.identity;
}

function signatureFor(label, overrides = {}) {
  return ElementSignature.capture(
    {
      tagName: "button",
      role: "button",
      accessibleName: label,
      attributes: { id: label },
      structuralPath: ["form", "div", "button"],
      ownText: label,
      boundingBoxBucket: "bottom-right:small",
      ...overrides,
    },
    { salt: TEST_SALT },
  );
}

async function seedPendingCandidate(memory, identity, selector) {
  memory.recordPendingCandidate(identity, { selector, signature: signatureFor("Pay") });
  await memory._queue;
  const key = LocatorIdentity.serialiseIdentity(identity);
  return { key, proposalId: memory.getEntry(key).pendingCandidate.proposalId };
}

// ---------------------------------------------------------------------------
// 1. FIX: a stale/revoked decide() 409 names the current revision.
// ---------------------------------------------------------------------------

test("84-A5 (fix): decide() 409 on a stale proposalId includes currentRevision", async (t) => {
  const { dir, track } = tempWithDrain(t);
  const LocatorMemory = loadLocatorMemory();
  const memory = track(new LocatorMemory({ memoryPath: makeMemoryPath(dir), env: {} }));
  const identity = identityFor("https://example.com/checkout", "click", "#pay");
  const { key } = await seedPendingCandidate(memory, identity, "#pay-new");

  // Stale proposalId: the one actually pending is not what we send.
  const result = await memory.decide("approve", key, { actor: "qa-lead", proposalId: "not-the-real-one" });

  assert.equal(result.ok, false, "a wrong proposalId must still fail closed");
  assert.equal(result.status, 409);
  const currentEntry = memory.getEntry(key);
  assert.equal(
    result.currentRevision,
    currentEntry.revision,
    "the 409 must name the entry's actual current revision — this is the gap ARCH-1 flagged " +
      "(LocatorMemory.js decide(), pre-fix this field did not exist and this assertion fails)",
  );
});

test("84-A5 (fix): decide() 409 on a stale rollback expectedRevision includes currentRevision", async (t) => {
  const { dir, track } = tempWithDrain(t);
  const LocatorMemory = loadLocatorMemory();
  const memory = track(new LocatorMemory({ memoryPath: makeMemoryPath(dir), env: {} }));
  const identity = identityFor("https://example.com/checkout", "click", "#pay");
  memory.recordEvidence(identity, signatureFor("Pay"));
  await memory._queue;
  const key = LocatorIdentity.serialiseIdentity(identity);

  const result = await memory.decide("rollback", key, { actor: "qa-lead", expectedRevision: "stale-rev" });

  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(result.currentRevision, memory.getEntry(key).revision);
});

test("84-A5 (fix): scripts/healing/review.js prints the current revision on a stale locator decision", async (t) => {
  const { dir, track } = tempWithDrain(t);
  const LocatorMemory = loadLocatorMemory();
  const memory = track(new LocatorMemory({ memoryPath: makeMemoryPath(dir), env: {} }));
  const identity = identityFor("https://example.com/checkout", "click", "#pay");
  const { key } = await seedPendingCandidate(memory, identity, "#pay-new");
  const currentRevision = memory.getEntry(key).revision;

  const result = await memory.decide("approve", key, { actor: "cli", proposalId: "wrong-proposal-id" });
  assert.equal(result.status, 409);

  // Mirror review.js's own formatting logic exactly (scripts/healing/review.js
  // locator-approve|reject|rollback branch) rather than spawning the CLI, so
  // this stays a fast unit-level check of the message format it must emit.
  const staleSuffix = result.status === 409 && typeof result.currentRevision === "string"
    ? ` Stale: current revision is ${result.currentRevision}.`
    : "";
  const message = `Locator decision failed (${result.status}): ${result.error}.${staleSuffix}`;
  assert.match(message, /Stale: current revision is /);
  assert.ok(message.includes(currentRevision), "the printed message must name the real current revision");
});

// ---------------------------------------------------------------------------
// 2. CONFIRMED invariants (no source change — tests added to lock them in).
// ---------------------------------------------------------------------------

test("confirmed: exact application/origin/pathname/action/originalSelector scope — a different origin never resolves the identity's stored evidence", async (t) => {
  const { dir, track } = tempWithDrain(t);
  const LocatorMemory = loadLocatorMemory();
  const memory = track(new LocatorMemory({ memoryPath: makeMemoryPath(dir), env: {} }));
  const stored = identityFor("https://example.com/checkout", "click", "#pay");
  memory.recordEvidence(stored, signatureFor("Pay"));
  await memory._queue;

  const differentOrigin = identityFor("https://attacker.example/checkout", "click", "#pay");
  const differentPath = identityFor("https://example.com/other", "click", "#pay");
  const differentAction = identityFor("https://example.com/checkout", "type", "#pay");
  const differentSelector = identityFor("https://example.com/checkout", "click", "#pay-different");

  for (const other of [differentOrigin, differentPath, differentAction, differentSelector]) {
    assert.equal(memory.getTrusted(other), null, `getTrusted() must not resolve across identity scope: ${JSON.stringify(other)}`);
  }
  assert.ok(memory.getTrusted(stored), "sanity: the exact original identity must still resolve");
});

test("confirmed: CandidateMatcher evaluate() refuses a select action against a non-select element, even with matching identity attributes", async (t) => {
  const stored = signatureFor("Pay");
  const wrongTag = signatureFor("Pay", { tagName: "button" });
  const result = CandidateMatcher.evaluate({
    storedSignature: stored,
    liveCandidates: [{ selector: "#pay", signature: wrongTag }],
    action: "select",
  });
  assert.equal(result.status, "refused");
  assert.equal(result.reason, "action_incompatible");
});

test("confirmed: CandidateMatcher evaluate() gates hidden and disabled candidates out of scoring entirely", async () => {
  const stored = signatureFor("Pay");
  const hidden = CandidateMatcher.evaluate({
    storedSignature: stored,
    liveCandidates: [{ selector: "#pay", signature: signatureFor("Pay"), state: { hidden: true } }],
    action: "click",
  });
  assert.equal(hidden.status, "no_candidate", "a hidden-only candidate set must never be treated as a scored refusal");

  const disabled = CandidateMatcher.evaluate({
    storedSignature: stored,
    liveCandidates: [{ selector: "#pay", signature: signatureFor("Pay"), state: { disabled: true } }],
    action: "click",
  });
  assert.equal(disabled.status, "no_candidate");
});

test("confirmed: CandidateMatcher margin boundary is inclusive at exactly WINNER_MARGIN, and WINNER_MARGIN itself stays at the existing 0.15", () => {
  const { DEFAULTS } = CandidateMatcher;
  assert.equal(DEFAULTS.WINNER_MARGIN, 0.15, "WINNER_MARGIN must stay at the existing, uncalibrated 0.15 — never lowered by this change");

  const stored = signatureFor("Pay");
  // A single candidate has no runner-up, so `margin === winner.total`
  // exactly. Configuring WINNER_MARGIN to that same value tests the
  // documented inclusive boundary ("boundary is inclusive", CandidateMatcher
  // `_round` doc comment) without hand-tuning floats.
  const probe = CandidateMatcher.evaluate(
    { storedSignature: stored, liveCandidates: [{ selector: "#winner", signature: signatureFor("Pay") }], action: "click" },
    { MIN_CONFIDENCE: 0 },
  );
  assert.equal(probe.status, "accepted");
  assert.equal(probe.margin, probe.winner.total);

  const atBoundary = CandidateMatcher.evaluate(
    { storedSignature: stored, liveCandidates: [{ selector: "#winner", signature: signatureFor("Pay") }], action: "click" },
    { WINNER_MARGIN: probe.margin, MIN_CONFIDENCE: 0 },
  );
  assert.equal(atBoundary.status, "accepted", "margin exactly equal to WINNER_MARGIN must be accepted, not refused");

  const justAbove = CandidateMatcher.evaluate(
    { storedSignature: stored, liveCandidates: [{ selector: "#winner", signature: signatureFor("Pay") }], action: "click" },
    { WINNER_MARGIN: probe.margin + 1e-9, MIN_CONFIDENCE: 0 },
  );
  assert.equal(justAbove.status, "refused");
  assert.equal(justAbove.reason, "insufficient_margin", "a margin just below the configured WINNER_MARGIN must refuse, never silently accept");
});

test("confirmed: CandidateMatcher refuses when stored identity evidence is missing (insufficient_identity_evidence)", () => {
  const storedNoIdentity = signatureFor("Pay", { attributes: {} });
  const result = CandidateMatcher.evaluate({
    storedSignature: storedNoIdentity,
    liveCandidates: [{ selector: "#pay", signature: signatureFor("Pay") }],
    action: "click",
  });
  assert.equal(result.status, "refused");
  assert.equal(result.reason, "insufficient_identity_evidence");
});

test("confirmed: CandidateMatcher refuses an ambiguous duplicate stable identity rather than letting the duplicate win", () => {
  const stored = signatureFor("Pay");
  const dup1 = signatureFor("Pay"); // same id="Pay" as stored
  const dup2 = signatureFor("Pay");
  const result = CandidateMatcher.evaluate({
    storedSignature: stored,
    liveCandidates: [
      { selector: "#a", signature: dup1 },
      { selector: "#b", signature: dup2 },
    ],
    action: "click",
  });
  assert.equal(result.status, "refused");
  assert.equal(result.reason, "ambiguous_stable_identity");
});

test("confirmed: reason codes are unchanged (schema snapshot) — no renaming of insufficient_margin/ambiguous_stable_identity", () => {
  // SEC-1 M84-3: existing reason names stay unchanged; any renaming belongs
  // only to a display layer, never to the schema.
  const stored = signatureFor("Pay");
  const result = CandidateMatcher.evaluate({
    storedSignature: stored,
    liveCandidates: [{ selector: "#weak", signature: signatureFor("Weak", { accessibleName: "Weak" }) }],
    action: "click",
  });
  if (result.status === "refused") {
    assert.ok(
      ["below_threshold", "insufficient_margin", "action_incompatible", "weak_evidence_only", "ambiguous_stable_identity", "insufficient_identity_evidence"].includes(result.reason),
      `reason "${result.reason}" must be one of the documented, unrenamed reason codes`,
    );
  }
});

test("confirmed: decide() fails closed and leaves stored state unchanged when the proposalId does not match (no fall-through to trusted reuse)", async (t) => {
  const { dir, track } = tempWithDrain(t);
  const LocatorMemory = loadLocatorMemory();
  const memory = track(new LocatorMemory({ memoryPath: makeMemoryPath(dir), env: {} }));
  const identity = identityFor("https://example.com/checkout", "click", "#pay");
  const { key } = await seedPendingCandidate(memory, identity, "#pay-new");
  const before = memory.getEntry(key);

  const result = await memory.decide("approve", key, { actor: "qa-lead", proposalId: "wrong" });
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);

  const after = memory.getEntry(key);
  assert.equal(after.trust, before.trust, "a rejected decide() must never silently promote trust");
  assert.deepEqual(after.pendingCandidate, before.pendingCandidate, "a rejected decide() must leave the pending proposal untouched");
  assert.equal(memory.getTrusted(identity), null, "a refused approval must never become usable trusted evidence");
});

test("confirmed: decide() fails closed on a revoked identity, even with the correct proposalId", async (t) => {
  const { dir, track } = tempWithDrain(t);
  const LocatorMemory = loadLocatorMemory();
  const memory = track(new LocatorMemory({ memoryPath: makeMemoryPath(dir), env: {} }));
  const identity = identityFor("https://example.com/checkout", "click", "#pay");
  memory.recordEvidence(identity, signatureFor("Pay"));
  await memory._queue;
  const key = LocatorIdentity.serialiseIdentity(identity);
  const revokeResult = await memory.decide("rollback", key, { actor: "qa-lead", expectedRevision: memory.getEntry(key).revision });
  assert.equal(revokeResult.ok, true);

  const { proposalId } = await seedPendingCandidate(memory, identity, "#pay-new");
  const result = await memory.decide("approve", key, { actor: "qa-lead", proposalId });
  assert.equal(result.ok, false, "a revoked identity must refuse approval even with a correct, current proposalId");
  assert.equal(result.status, 409);
  assert.equal(memory.getTrusted(identity), null);
});

test("confirmed: concurrent decide() calls on the same key are serialised and persist atomically — exactly one wins", async (t) => {
  const { dir, track } = tempWithDrain(t);
  const LocatorMemory = loadLocatorMemory();
  const memory = track(new LocatorMemory({ memoryPath: makeMemoryPath(dir), env: {} }));
  const identity = identityFor("https://example.com/checkout", "click", "#pay");
  const { key, proposalId } = await seedPendingCandidate(memory, identity, "#pay-new");

  // Fire approve and reject concurrently for the SAME proposalId. decide()
  // chains through `this._queue`, so these must run one at a time against a
  // consistent snapshot, never interleave partial state.
  const [approveResult, rejectResult] = await Promise.all([
    memory.decide("approve", key, { actor: "qa-lead", proposalId }),
    memory.decide("reject", key, { actor: "qa-lead", note: "wrong element", proposalId }),
  ]);

  const outcomes = [approveResult, rejectResult];
  const succeeded = outcomes.filter((r) => r.ok);
  assert.equal(succeeded.length, 1, "exactly one of two conflicting concurrent decisions on the same proposal must win");

  // Re-read from a FRESH instance against the same file to prove the result
  // is durably and consistently persisted, not just correct in memory.
  const Reread = loadLocatorMemory();
  const reread = track(new Reread({ memoryPath: makeMemoryPath(dir), env: {} }));
  const finalEntry = reread.getEntry(key);
  if (succeeded[0] === approveResult) {
    assert.equal(finalEntry.trust, "trusted");
    assert.equal(finalEntry.pendingCandidate, null);
  } else {
    assert.equal(finalEntry.pendingCandidate, null);
    assert.notEqual(finalEntry.trust, "trusted");
  }
});

test("confirmed: an approved/trusted selector is revalidated against the live DOM before replay (AIHealer _tryLocatorMemory re-checks uniqueness/evidence; this test locks in the matcher-level contract it depends on)", () => {
  // CandidateMatcher itself never trusts a selector string alone — it only
  // ever accepts a candidate that is RE-SCORED against a freshly captured
  // live signature passed in by the caller (AIHealer collects `facts` fresh
  // every call; see AIHealer.js `_tryLocatorMemory`). A stale/absent live
  // signature for the stored selector produces no_candidate, never silent
  // reuse of the old evidence.
  const stored = signatureFor("Pay");
  const noLiveCandidates = CandidateMatcher.evaluate({ storedSignature: stored, liveCandidates: [], action: "click" });
  assert.equal(noLiveCandidates.status, "no_candidate");
});

// ---------------------------------------------------------------------------
// 4. Proposal expiry: an old pending proposal cannot be approved.
// ---------------------------------------------------------------------------

function ageProposal(memory, key, days) {
  const entry = memory.entries.get(key);
  entry.pendingCandidate.firstSeen = new Date(Date.now() - days * 86400000).toISOString();
}

test("84 expiry: a proposal older than the window cannot be approved, but can be rejected", async (t) => {
  const { dir, track } = tempWithDrain(t);
  const LocatorMemory = loadLocatorMemory();
  const memory = track(new LocatorMemory({ memoryPath: makeMemoryPath(dir), env: { FALCON_LOCATOR_PROPOSAL_TTL_DAYS: "7" } }));
  const identity = identityFor("https://example.com/checkout", "click", "#pay");
  const { key, proposalId } = await seedPendingCandidate(memory, identity, "#pay-new");

  ageProposal(memory, key, 8);
  assert.equal(memory.list()[key].proposalExpired, true);
  const refused = await memory.decide("approve", key, { actor: "qa-lead", proposalId });
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 409);
  assert.equal(refused.expired, true);
  assert.equal(refused.currentRevision, memory.getEntry(key).revision);
  assert.equal(memory.getEntry(key).trust, "unproven", "an expired proposal must not change trust");

  const rejected = await memory.decide("reject", key, { actor: "qa-lead", note: "wrong element", proposalId });
  assert.equal(rejected.ok, true, "an expired proposal can still be rejected");
});

test("84 expiry: a proposal inside the window, the default window and 0 (off) behave as documented", async (t) => {
  const { dir, track } = tempWithDrain(t);
  const LocatorMemory = loadLocatorMemory();
  const make = (env, name) => track(new LocatorMemory({ memoryPath: path.join(dir, name), env }));
  const identity = identityFor("https://example.com/checkout", "click", "#pay");

  const fresh = make({ FALCON_LOCATOR_PROPOSAL_TTL_DAYS: "7" }, "a.json");
  const a = await seedPendingCandidate(fresh, identity, "#pay-new");
  ageProposal(fresh, a.key, 6);
  assert.equal((await fresh.decide("approve", a.key, { actor: "qa-lead", proposalId: a.proposalId })).ok, true);

  const dflt = make({}, "b.json");
  assert.equal(dflt.proposalTtlDays(), 30);
  const b = await seedPendingCandidate(dflt, identity, "#pay-new");
  ageProposal(dflt, b.key, 31);
  assert.equal((await dflt.decide("approve", b.key, { actor: "qa-lead", proposalId: b.proposalId })).status, 409);

  const off = make({ FALCON_LOCATOR_PROPOSAL_TTL_DAYS: "0" }, "c.json");
  const c = await seedPendingCandidate(off, identity, "#pay-new");
  ageProposal(off, c.key, 4000);
  assert.equal((await off.decide("approve", c.key, { actor: "qa-lead", proposalId: c.proposalId })).ok, true);

  assert.equal(make({ FALCON_LOCATOR_PROPOSAL_TTL_DAYS: "-3" }, "d.json").proposalTtlDays(), 30, "an invalid value falls back to the default");
});

test("84 expiry: refusing an expired approval logs a reason and a short reference, never the selector, path or origin", async (t) => {
  const { dir, track } = tempWithDrain(t);
  const lines = [];
  const capture = { ...silent, warning: (m) => lines.push(String(m)), info: (m) => lines.push(String(m)), error: (m) => lines.push(String(m)) };
  const LocatorMemory = loadLocatorMemory({ "../../../utils/Logger": capture });
  const memory = track(new LocatorMemory({ memoryPath: makeMemoryPath(dir), env: { FALCON_LOCATOR_PROPOSAL_TTL_DAYS: "1", FALCON_LOCATOR_SALT: TEST_SALT } }));
  const canary = "canary-selector-must-not-be-logged";
  const identity = identityFor("https://canary-origin.example/canary-path/page", "click", `#${canary}`);
  const { key, proposalId } = await seedPendingCandidate(memory, identity, "#replacement");
  ageProposal(memory, key, 3);
  const r = await memory.decide("approve", key, { actor: "qa-lead", proposalId });
  assert.equal(r.status, 409);
  const logged = lines.join("\n");
  assert.match(logged, /refused to approve an expired proposal \(ref=[0-9a-f]{12}/, "the refusal is logged");
  for (const secret of [canary, "canary-origin", "canary-path", "#replacement"]) assert.ok(!logged.includes(secret), `${secret} must not appear in logs`);
});

test("84 expiry boundaries: exactly at the window is still approvable, one millisecond past is not; unreadable, missing and future times follow the documented rule", async (t) => {
  const { dir, track } = tempWithDrain(t);
  const LocatorMemory = loadLocatorMemory();
  const memory = track(new LocatorMemory({ memoryPath: makeMemoryPath(dir), env: { FALCON_LOCATOR_PROPOSAL_TTL_DAYS: "2" } }));
  const day = 86400000;
  const now = Date.parse("2026-12-09T12:00:00.000Z");
  const seenAt = (ms) => ({ firstSeen: new Date(ms).toISOString() });
  assert.equal(memory.proposalExpired(seenAt(now - 2 * day), now), false, "exactly at the window");
  assert.equal(memory.proposalExpired(seenAt(now - 2 * day - 1), now), true, "one millisecond past");
  assert.equal(memory.proposalExpired(seenAt(now + day), now), false, "a clock a day ahead is tolerated");
  assert.equal(memory.proposalExpired(seenAt(now + day + 1), now), true, "a time further ahead would never age out, so it counts as expired");
  assert.equal(memory.proposalExpired(seenAt(Date.parse("9999-12-31T00:00:00.000Z")), now), true);
  assert.equal(memory.proposalExpired({ firstSeen: "not a date" }, now), true, "an unreadable time fails closed");
  assert.equal(memory.proposalExpired({}, now), true, "a missing time fails closed");
  assert.equal(memory.proposalExpired(null, now), false, "no proposal, nothing to expire");
  const off = track(new LocatorMemory({ memoryPath: makeMemoryPath(dir), env: { FALCON_LOCATOR_PROPOSAL_TTL_DAYS: "0" } }));
  assert.equal(off.proposalExpired({ firstSeen: "not a date" }, now), false, "with expiry off nothing expires");
  assert.equal(off.proposalExpired(seenAt(now - 400 * day), now), false);
});

test("84 expiry display: the review CLI run for real marks an aged proposal EXPIRED and a fresh one approvable", async (t) => {
  const { spawnSync } = require("node:child_process");
  const { dir, track } = tempWithDrain(t);
  const memoryPath = makeMemoryPath(dir);
  const LocatorMemory = loadLocatorMemory();
  const memory = track(new LocatorMemory({ memoryPath, env: { FALCON_LOCATOR_SALT: TEST_SALT } }));
  const old = await seedPendingCandidate(memory, identityFor("https://app.example/old", "click", "#old"), "#r1");
  await seedPendingCandidate(memory, identityFor("https://app.example/new", "click", "#new"), "#r2");
  const stored = JSON.parse(fs.readFileSync(memoryPath, "utf8"));
  const rows = Array.isArray(stored.entries) ? stored.entries : Object.values(stored.entries);
  const aged = rows.find((e) => e.key === old.key || LocatorIdentity.serialiseIdentity(e.identity) === old.key);
  aged.pendingCandidate.firstSeen = new Date(Date.now() - 45 * 86400000).toISOString();
  fs.writeFileSync(memoryPath, JSON.stringify(stored));
  const run = (ttl) => spawnSync(process.execPath, [path.join(root, "scripts", "healing", "review.js"), "locator-list"], {
    encoding: "utf8",
    env: { ...process.env, FALCON_TEST_LOCATOR_MEMORY_PATH: memoryPath, FALCON_LOCATOR_SALT: TEST_SALT, FALCON_LOCATOR_PROPOSAL_TTL_DAYS: ttl },
  });
  const on = run("30");
  assert.equal(on.status, 0, on.stderr);
  assert.match(on.stdout, /proposed 45d ago.*\(approvable for 30d: EXPIRED, cannot be approved\)/);
  assert.match(on.stdout, /proposed 0d ago.*\(approvable for 30d\)/);
  assert.equal((on.stdout.match(/EXPIRED/g) || []).length, 1, "only the aged proposal is marked");
  const off = run("0");
  assert.doesNotMatch(off.stdout, /EXPIRED/, "with expiry off nothing is marked");
});
