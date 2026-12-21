"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { root, temp } = require("./helpers.cjs");

const LocatorMemory = require(path.join(root, "src/core/locator/LocatorMemory.js"));
const LocatorIdentity = require(path.join(root, "src/core/locator/LocatorIdentity.js"));
const ElementSignature = require(path.join(root, "src/core/locator/ElementSignature.js"));
const HealingTrust = require(path.join(root, "src/core/AIHealer/HealingTrust.js"));
// This file exercises FALCON_TEST_REVIEW_LEDGER_PATH in-process; that seam is
// honoured only under an explicit test mode (see ReviewLedger.js's testSeamsEnabled()).
process.env.FALCON_TEST_MODE = "1";

async function withEnv(name, value, fn) {
  const old = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  try { return await fn(); } finally {
    if (old === undefined) delete process.env[name];
    else process.env[name] = old;
  }
}

function setup(t) {
  const dir = temp();
  const ledgerPath = path.join(dir, "ledger.jsonl");
  const old = process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
  process.env.FALCON_TEST_REVIEW_LEDGER_PATH = ledgerPath;
  const memory = new LocatorMemory({ memoryPath: path.join(dir, "locator_memory.json"), env: { FALCON_LOCATOR_SALT: "review-ledger-test" } });
  const identity = LocatorIdentity.buildIdentity({ url: "https://example.com/x", action: "click", originalSelector: "#a", env: {} }).identity;
  const signature = ElementSignature.capture({ tagName: "button", role: "button", attributes: { id: "n" }, ownText: "Save", structuralPath: ["body"] }, { salt: memory.salt });
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
    else process.env.FALCON_TEST_REVIEW_LEDGER_PATH = old;
  });
  return { memory, identity, signature, ledgerPath };
}

async function approveFresh(memory, identity, signature, selector, actor) {
  const entry = memory.recordPendingCandidate(identity, { selector, signature });
  await memory._queue;
  const proposalId = entry.pendingCandidate.proposalId;
  const key = LocatorIdentity.serialiseIdentity(identity);
  return memory.decide("approve", key, { actor, proposalId });
}

for (const [label, value] of [["blank", ""], ["unset", undefined], ["invalid", "lots"]]) {
  test(`a ${label} FALCON_REVIEW_BULK_LIMIT refuses the 21st approval in the window`, async (t) => {
    const { memory, identity, signature } = setup(t);
    await withEnv("FALCON_REVIEW_BULK_LIMIT", value, async () => {
      for (let i = 0; i < 20; i++) assert.equal((await approveFresh(memory, identity, signature, `#s${i}`, "alice")).ok, true);
      assert.equal((await approveFresh(memory, identity, signature, "#s20", "alice")).status, 429);
    });
  });
}

test("FALCON_REVIEW_BULK_LIMIT=0 turns the limit off", async (t) => {
  const { memory, identity, signature } = setup(t);
  await withEnv("FALCON_REVIEW_BULK_LIMIT", "0", async () => {
    for (let i = 0; i < 22; i++) assert.equal((await approveFresh(memory, identity, signature, `#s${i}`, "alice")).ok, true);
  });
});

test("an invalid FALCON_REVIEW_BULK_LIMIT value is ignored, never crashes", async (t) => {
  const { memory, identity, signature } = setup(t);
  await withEnv("FALCON_REVIEW_BULK_LIMIT", "not-a-limit", async () => {
    const r = await approveFresh(memory, identity, signature, "#x", "bob");
    assert.equal(r.ok, true, JSON.stringify(r));
  });
});

test("the limit refuses the Nth+1 approval by the same actor, with a 429", async (t) => {
  const { memory, identity, signature } = setup(t);
  await withEnv("FALCON_REVIEW_BULK_LIMIT", "3/60", async () => {
    for (let i = 0; i < 3; i++) {
      const r = await approveFresh(memory, identity, signature, `#y${i}`, "carol");
      assert.equal(r.ok, true, JSON.stringify(r));
    }
    const blocked = await approveFresh(memory, identity, signature, "#y3", "carol");
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 429);
  });
});

test("the limit does not apply to reject or rollback", async (t) => {
  const { memory, identity, signature } = setup(t);
  await withEnv("FALCON_REVIEW_BULK_LIMIT", "1/60", async () => {
    const approved = await approveFresh(memory, identity, signature, "#z0", "dana");
    assert.equal(approved.ok, true);
    const key = LocatorIdentity.serialiseIdentity(identity);

    const entry2 = memory.recordPendingCandidate(identity, { selector: "#z1", signature });
    await memory._queue;
    const rejected = await memory.decide("reject", key, { actor: "dana", note: "wrong element", proposalId: entry2.pendingCandidate.proposalId });
    assert.equal(rejected.ok, true, JSON.stringify(rejected));

    const current = memory.getEntry(key);
    const rolledBack = await memory.decide("rollback", key, { actor: "dana", expectedRevision: current.revision });
    assert.equal(rolledBack.ok, true, JSON.stringify(rolledBack));
  });
});

test("HealingTrust.approve is rate limited the same way, and reject is not", async (t) => {
  const trust = HealingTrust;
  const dir = temp();
  trust.pendingPath = path.join(dir, "pending.json");
  trust.decisionsPath = path.join(dir, "decisions.json");
  trust._reload();
  const ledgerPath = path.join(dir, "ledger.jsonl");
  const old = process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
  process.env.FALCON_TEST_REVIEW_LEDGER_PATH = ledgerPath;
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
    else process.env.FALCON_TEST_REVIEW_LEDGER_PATH = old;
  });

  await withEnv("FALCON_REVIEW_BULK_LIMIT", "1/60", async () => {
    trust.recordPending({ original: "#a", suggested: "#a-fixed" });
    const first = trust.approve("#a", { approvedBy: "erin", reason: "matches site copy" });
    assert.ok(first && first.decision === "approved", JSON.stringify(first));
    assert.equal(typeof first.proposedAt === "string" || first.proposedAt === null, true);

    trust.recordPending({ original: "#b", suggested: "#b-fixed" });
    // Must throw: a truthy return would be read by the dashboard and CLI as an approval.
    assert.throws(() => trust.approve("#b", { approvedBy: "erin", reason: "matches site copy" }), (error) => error.status === 429);
    assert.ok(trust.list().some((e) => e.original === "#b"), "the refused entry stays pending");

    trust.recordPending({ original: "#c", suggested: "#c-fixed" });
    const rejected = trust.reject("#c", { rejectedBy: "erin", reason: "wrong element" });
    assert.equal(rejected && rejected.decision, "rejected");
  });
  await trust._queue;
});

const ReviewLedger = require(path.join(root, "src/core/locator/ReviewLedger.js"));
const rowAt = (at, actor = "zed") => JSON.stringify({ v: 1, src: "t2", kind: "approve", actor, at, proposedAt: null, proposalId: null }) + "\n";

test("past the read cap the newest rows are read and the clip is reported", () => {
  const dir = temp();
  const file = path.join(dir, "ledger.jsonl");
  const now = Date.now();
  const filler = rowAt(new Date(now - 3600000).toISOString(), "old");
  const count = Math.ceil((17 * 1024 * 1024) / filler.length);
  fs.writeFileSync(file, filler.repeat(count) + rowAt(new Date(now - 1000).toISOString(), "newest"));
  const read = ReviewLedger.readRows(file);
  assert.equal(read.droppedByRetention, true);
  assert.ok(read.rows.some((r) => r.actor === "newest"), "the newest row survives the cap");
});

test("a forged future-dated row never counts toward the approval limit", async () => {
  const dir = temp();
  const file = path.join(dir, "ledger.jsonl");
  fs.writeFileSync(file, rowAt(new Date(Date.now() + 86400000).toISOString(), "victim"));
  await withEnv("FALCON_TEST_REVIEW_LEDGER_PATH", file, () => withEnv("FALCON_REVIEW_BULK_LIMIT", "1/60", () => {
    assert.equal(ReviewLedger.bulkLimitExceeded("victim"), false);
  }));
});

test("append refuses a symlinked ledger and writes nothing through it", () => {
  const dir = temp();
  const target = path.join(dir, "target.txt");
  fs.writeFileSync(target, "keep");
  const link = path.join(dir, "ledger.jsonl");
  try { fs.symlinkSync(target, link); } catch (error) { if (error.code === "EPERM") return; throw error; }
  const ok = withEnvSync("FALCON_TEST_REVIEW_LEDGER_PATH", link, () => ReviewLedger.append({ src: "t2", kind: "approve", actor: "a", at: new Date().toISOString(), proposedAt: null, proposalId: null }));
  assert.equal(ok, false);
  assert.equal(fs.readFileSync(target, "utf8"), "keep");
});

test("compaction with nothing to drop does not rewrite the file", () => {
  const dir = temp();
  const file = path.join(dir, "ledger.jsonl");
  const line = rowAt(new Date().toISOString());
  fs.writeFileSync(file, line.repeat(Math.ceil((9 * 1024 * 1024) / line.length)));
  const before = fs.statSync(file);
  assert.equal(ReviewLedger.applyRetention(file), false);
  assert.equal(fs.statSync(file).ino, before.ino, "same file, not replaced");
});

function withEnvSync(name, value, fn) {
  const old = process.env[name];
  process.env[name] = value;
  try { return fn(); } finally { if (old === undefined) delete process.env[name]; else process.env[name] = old; }
}

test("a rejection needs a reason of 1 to 500 characters, and the ledger keeps it with the dwell time", async (t) => {
  const { memory, identity, signature, ledgerPath } = setup(t);
  const key = LocatorIdentity.serialiseIdentity(identity);
  const { pendingCandidate } = memory.recordPendingCandidate(identity, { selector: "#r1", signature });
  await memory._queue;
  const { proposalId } = pendingCandidate;
  for (const note of [undefined, "   ", "x".repeat(501)]) {
    assert.equal((await memory.decide("reject", key, { actor: "dana", proposalId, note })).status, 400);
  }
  assert.equal(memory.recordOpen(key, proposalId, "dana"), true);
  assert.equal(memory.recordOpen(key, "not-the-pending-one", "dana"), false);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal((await memory.decide("reject", key, { actor: "dana", proposalId, note: " wrong element " })).ok, true);
  const rows = fs.readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(rows.map((r) => r.kind), ["open", "reject"]);
  assert.equal(rows[1].reason, "wrong element");
  assert.ok(rows[1].dwellMs >= 10, String(rows[1].dwellMs));
  assert.equal(memory.getEntry(key).decisionHistory.at(-1).note, "wrong element");

  const ledger = require(path.join(root, "src/core/locator/ReviewLedger.js")).readRows(ledgerPath);
  const { buildAccountability } = require(path.join(root, "src/core/locator/AccountabilityReport.js"));
  const report = buildAccountability({ since: new Date(Date.now() - 60000).toISOString(), now: new Date(Date.now() + 1000).toISOString(), entries: Object.values(memory.list()), ledger: { present: true, ...ledger } });
  const dana = report.actors.find((a) => a.actor === "dana");
  assert.deepEqual([dana.rejected, dana.medianDwellMs, dana.p90DwellMs], [1, rows[1].dwellMs, rows[1].dwellMs]);
  assert.equal(report.counts.decided, 1, "the open row is not counted as a decision");
});

test("HealingTrust.reject refuses a missing reason and records dwell from an open", async (t) => {
  const dir = temp();
  HealingTrust.pendingPath = path.join(dir, "pending.json");
  HealingTrust.decisionsPath = path.join(dir, "decisions.json");
  HealingTrust._reload();
  const ledgerPath = path.join(dir, "ledger.jsonl");
  const old = process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
  process.env.FALCON_TEST_REVIEW_LEDGER_PATH = ledgerPath;
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
    else process.env.FALCON_TEST_REVIEW_LEDGER_PATH = old;
  });
  HealingTrust.recordPending({ original: "#d", suggested: "#d-fixed" });
  assert.throws(() => HealingTrust.reject("#d", { rejectedBy: "erin" }), (error) => error.status === 400);
  assert.equal(HealingTrust.recordOpen("#d", "erin"), true);
  const decision = HealingTrust.reject("#d", { rejectedBy: "erin", reason: "wrong element" });
  assert.equal(decision.reason, "wrong element");
  const last = JSON.parse(fs.readFileSync(ledgerPath, "utf8").trim().split("\n").at(-1));
  assert.equal(last.reason, "wrong element");
  assert.ok(Number.isInteger(last.dwellMs) && last.dwellMs >= 0);
  await HealingTrust._queue;
});

test("erase-actor removes the actor's reasons, and reopening the same evidence adds one row", async (t) => {
  const { memory, identity, signature, ledgerPath } = setup(t);
  const key = LocatorIdentity.serialiseIdentity(identity);
  const { pendingCandidate } = memory.recordPendingCandidate(identity, { selector: "#e1", signature });
  await memory._queue;
  const { proposalId } = pendingCandidate;
  for (let i = 0; i < 5; i++) assert.equal(memory.recordOpen(key, proposalId, "dana"), true);
  assert.equal((await memory.decide("reject", key, { actor: "dana", proposalId, note: "ask Dana Smith" })).ok, true);
  assert.equal(fs.readFileSync(ledgerPath, "utf8").trim().split("\n").length, 2);
  require(path.join(root, "src/core/locator/ReviewLedger.js")).eraseActor("dana", path.dirname(ledgerPath));
  memory.eraseActor("dana");
  await memory._queue;
  assert.ok(!fs.readFileSync(ledgerPath, "utf8").includes("Dana Smith"));
  assert.ok(!JSON.stringify(memory.list()).includes("Dana Smith"));
});
