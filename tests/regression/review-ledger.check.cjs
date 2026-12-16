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

test("off by default: FALCON_REVIEW_BULK_LIMIT unset never refuses approvals", async (t) => {
  const { memory, identity, signature } = setup(t);
  await withEnv("FALCON_REVIEW_BULK_LIMIT", undefined, async () => {
    for (let i = 0; i < 12; i++) {
      const r = await approveFresh(memory, identity, signature, `#s${i}`, "alice");
      assert.equal(r.ok, true, JSON.stringify(r));
    }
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
    const rejected = await memory.decide("reject", key, { actor: "dana", proposalId: entry2.pendingCandidate.proposalId });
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
    const first = trust.approve("#a", { approvedBy: "erin" });
    assert.ok(first && first.decision === "approved", JSON.stringify(first));
    assert.equal(typeof first.proposedAt === "string" || first.proposedAt === null, true);

    trust.recordPending({ original: "#b", suggested: "#b-fixed" });
    // Must throw: a truthy return would be read by the dashboard and CLI as an approval.
    assert.throws(() => trust.approve("#b", { approvedBy: "erin" }), (error) => error.status === 429);
    assert.ok(trust.list().some((e) => e.original === "#b"), "the refused entry stays pending");

    trust.recordPending({ original: "#c", suggested: "#c-fixed" });
    const rejected = trust.reject("#c", { rejectedBy: "erin" });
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
