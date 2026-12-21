"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { root, temp } = require("./helpers.cjs");

const LocatorMemory = require(path.join(root, "src/core/locator/LocatorMemory.js"));
const LocatorIdentity = require(path.join(root, "src/core/locator/LocatorIdentity.js"));
const ElementSignature = require(path.join(root, "src/core/locator/ElementSignature.js"));
const HealingTrust = require(path.join(root, "src/core/AIHealer/HealingTrust.js"));
process.env.FALCON_TEST_MODE = "1";

function setup(t) {
  const dir = temp();
  const ledgerPath = path.join(dir, "ledger.jsonl");
  const old = process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
  process.env.FALCON_TEST_REVIEW_LEDGER_PATH = ledgerPath;
  const memory = new LocatorMemory({ memoryPath: path.join(dir, "locator_memory.json"), env: { FALCON_LOCATOR_SALT: "approve-reason-test" } });
  const identity = LocatorIdentity.buildIdentity({ url: "https://example.com/x", action: "click", originalSelector: "#a", env: {} }).identity;
  const signature = ElementSignature.capture({ tagName: "button", role: "button", attributes: { id: "n" }, ownText: "Save", structuralPath: ["body"] }, { salt: memory.salt });
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
    else process.env.FALCON_TEST_REVIEW_LEDGER_PATH = old;
  });
  return { memory, identity, signature, ledgerPath, dir };
}

// AC-4.1: an AI-inferred (Tier 2.5 / HealingTrust) approval without a reason
// is refused, and leaves the pending store and decisions ledger untouched.
test("HealingTrust.approve refuses a missing or invalid reason; the store stays unchanged", async (t) => {
  const dir = temp();
  HealingTrust.pendingPath = path.join(dir, "pending.json");
  HealingTrust.decisionsPath = path.join(dir, "decisions.json");
  HealingTrust._reload();
  t.after(async () => { await HealingTrust._queue; fs.rmSync(dir, { recursive: true, force: true }); });

  HealingTrust.recordPending({ original: "#ai1", suggested: "#ai1-fixed" });
  for (const reason of [undefined, "   ", "x".repeat(501)]) {
    assert.throws(() => HealingTrust.approve("#ai1", { approvedBy: "erin", reason }), (error) => error.status === 400);
  }
  assert.ok(HealingTrust.list().some((e) => e.original === "#ai1"), "the entry is still pending after every refused approval");

  const decision = HealingTrust.approve("#ai1", { approvedBy: "erin", reason: "matches site copy" });
  assert.equal(decision.decision, "approved");
  assert.equal(decision.reason, "matches site copy");
  await HealingTrust._queue;
});

// AC-4.2: `approve-all` without --reason approves zero entries. The CLI
// validates --reason before it ever lists or touches a pending entry (see
// review.js), so this never reads or writes the real data/ store.
test("CLI approve-all without --reason refuses before approving anything", () => {
  const env = { ...process.env, FALCON_TEST_MODE: "1" };
  assert.throws(
    () => execFileSync("node", [path.join(root, "scripts/healing/review.js"), "approve-all"], { env, encoding: "utf8" }),
    (error) => error.status === 1 && /--reason/.test(error.stderr),
  );
});

test("CLI approve-all with a blank --reason also refuses", () => {
  const env = { ...process.env, FALCON_TEST_MODE: "1" };
  assert.throws(
    () => execFileSync("node", [path.join(root, "scripts/healing/review.js"), "approve-all", "--reason=   "], { env, encoding: "utf8" }),
    (error) => error.status === 1,
  );
});

// AC-4.3: locator approve persists an optional note on both the
// decisionHistory row and the ledger — this fails on 5eb28d3, where
// `_applyApprove`/`decide()` silently dropped `note` for "approve".
test("locator approve persists an optional note in decisionHistory and the ledger", async (t) => {
  const { memory, identity, signature, ledgerPath } = setup(t);
  const key = LocatorIdentity.serialiseIdentity(identity);
  const { pendingCandidate } = memory.recordPendingCandidate(identity, { selector: "#n1", signature });
  await memory._queue;
  const { proposalId } = pendingCandidate;

  const result = await memory.decide("approve", key, { actor: "dana", proposalId, note: "  matches real element  " });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.entry.decisionHistory.at(-1).note, "matches real element");
  assert.equal(result.entry.approvedAlternative.note, "matches real element");

  const rows = fs.readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.at(-1).kind, "approve");
  assert.equal(rows.at(-1).reason, "matches real element");
});

test("locator approve without a note still succeeds and stores no note", async (t) => {
  const { memory, identity, signature } = setup(t);
  const key = LocatorIdentity.serialiseIdentity(identity);
  const { pendingCandidate } = memory.recordPendingCandidate(identity, { selector: "#n2", signature });
  await memory._queue;
  const { proposalId } = pendingCandidate;

  const result = await memory.decide("approve", key, { actor: "dana", proposalId });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.entry.decisionHistory.at(-1).note, undefined);
});
