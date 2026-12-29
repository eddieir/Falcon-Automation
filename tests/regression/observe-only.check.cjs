"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { root, temp } = require("./helpers.cjs");

const Observation = require(path.join(root, "src/core/integration/Observation.js"));
const Reporter = require(path.join(root, "src/core/integration/Reporter.js"));

function sha(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

test("Observation.js source never touches fs, page, or a provider transport", () => {
  const src = fs.readFileSync(path.join(root, "src/core/integration/Observation.js"), "utf8");
  assert.ok(!/require\(\s*["']node:fs["']\s*\)/.test(src));
  assert.ok(!/require\(\s*["']fs["']\s*\)/.test(src));
  assert.ok(!/playwright/i.test(src));
  assert.ok(!/LlmProviderRegistry|ProviderContext|openai|AIHealer/i.test(src));
});

test("Observation.project is pure: same inputs always give the same output, with no side effects", () => {
  const snapshot = {
    entries: new Map(Object.entries({
      k1: { trust: "trusted", approvedAlternative: { selector: "#new" }, revision: "r1" },
      k2: { trust: "unproven", pendingCandidate: { selector: "#maybe" }, revision: "r2" },
      k3: { trust: "revoked", revision: "r3" },
      k4: { trust: "unproven", pendingCandidate: { selector: "#old", firstSeen: "expired" }, revision: "r4" },
    })),
  };
  assert.deepEqual(Observation.project({ identityKey: "k1" }, snapshot), { state: "approved", key: "k1", proposedSelector: "#new", revision: "r1", source: "memory" });
  assert.deepEqual(Observation.project({ identityKey: "k2" }, snapshot), { state: "pending", key: "k2", proposedSelector: "#maybe", revision: "r2", source: "memory" });
  assert.deepEqual(Observation.project({ identityKey: "k3" }, snapshot), { state: "refused", key: "k3", proposedSelector: null, revision: "r3", source: "memory" });
  assert.deepEqual(Observation.project({ identityKey: "k4" }, snapshot, (seenAt) => seenAt === "expired"), { state: "stale", key: "k4", proposedSelector: null, revision: "r4", source: "memory" });
  assert.deepEqual(Observation.project({ identityKey: "missing" }, snapshot), { state: "none", key: "missing", proposedSelector: null, revision: null, source: "memory" });
  // Re-running with the exact same inputs yields the exact same output (no hidden state).
  assert.deepEqual(Observation.project({ identityKey: "k1" }, snapshot), Observation.project({ identityKey: "k1" }, snapshot));
});

test("Observation.project never fabricates identity: no key means state 'none', regardless of snapshot content", () => {
  const snapshot = { entries: new Map([["anything", { trust: "trusted", approvedAlternative: { selector: "#x" } }]]) };
  assert.deepEqual(Observation.project({}, snapshot), { state: "none", key: null, proposedSelector: null, revision: null, source: "memory" });
  assert.deepEqual(Observation.project({ identityKey: null }, snapshot), { state: "none", key: null, proposedSelector: null, revision: null, source: "memory" });
  assert.deepEqual(Observation.project(null, null), { state: "none", key: null, proposedSelector: null, revision: null, source: "memory" });
});

test("a throwing proposal projection never escapes onTestEnd and never blocks the failed count", async () => {
  const dir = temp();
  const reporter = new Reporter({ outputDir: path.join(dir, "out") });
  reporter._propose = () => { throw new Error("boom from a broken proposal projection"); };
  assert.doesNotThrow(() => reporter.onTestEnd({ id: "t1", title: "x", outcome: () => "unexpected" }, { status: "failed", retry: 0, errors: [{ message: "e" }], attachments: [] }));
  // Reporter's own onTestEnd try/catch absorbs the throw; the native exit
  // code this contributes to (failed count) is unaffected either way.
  assert.equal(reporter._summary().failed, 1);
});

test("observing a run makes zero writes to locator memory, healing decisions, or the review ledger", async () => {
  const dir = temp();
  const dataDir = path.join(dir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const locatorMemory = path.join(dataDir, "locator_memory.json");
  const healingDecisions = path.join(dataDir, "healing_decisions.json");
  const reviewLedger = path.join(dataDir, "review_ledger.json");
  for (const f of [locatorMemory, healingDecisions, reviewLedger]) {
    fs.writeFileSync(f, JSON.stringify({ schemaVersion: 1, entries: {} }));
  }
  const before = { locatorMemory: sha(locatorMemory), healingDecisions: sha(healingDecisions), reviewLedger: sha(reviewLedger) };

  const reporter = new Reporter({ outputDir: path.join(dir, "out"), memoryPath: locatorMemory });
  reporter.onTestEnd({ id: "t1", title: "x", parent: { project: () => ({ name: "p" }) } }, {
    status: "failed", retry: 0, errors: [{ message: "locator('#x') timeout", stack: "Error" }], attachments: [],
  });
  await reporter.onEnd();

  const after = { locatorMemory: sha(locatorMemory), healingDecisions: sha(healingDecisions), reviewLedger: sha(reviewLedger) };
  assert.deepEqual(after, before, "observation must never write to locator/healing/review state files");
});

test("an identity attachment from an allowed origin reaches the recorded repair", () => {
  const { serialiseIdentity } = require(path.join(root, "src/core/locator/LocatorIdentity.js"));
  const dir = temp();
  const key = serialiseIdentity({ schemaVersion: 1, applicationId: "https://x.test", origin: "https://x.test", pathname: "/p", action: "click", originalSelector: "#old" });
  const memoryPath = path.join(dir, "memory.json");
  fs.writeFileSync(memoryPath, JSON.stringify({ schemaVersion: 1, entries: { [key]: { trust: "trusted", approvedAlternative: { selector: "#new" } } } }));
  const state = (allowedOrigins) => {
    const reporter = new Reporter({ memoryPath, allowedOrigins });
    reporter.onTestEnd({ id: "t", title: "t" }, { status: "failed", errors: [], attachments: [{ name: "falcon-target-identity", body: Buffer.from(JSON.stringify({ key })) }] });
    return reporter._failures[0].proposal.state;
  };
  assert.equal(state(["https://x.test"]), "approved");
  assert.equal(state([]), "none");
});
