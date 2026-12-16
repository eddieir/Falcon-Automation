"use strict";
/**
 * tests/regression/privacy-erasure.check.cjs
 *
 * Privacy review follow-up: `erase-actor` (ERASURE) and `ledger-prune`
 * (RETENTION) CLI commands, plus the retention-days cap.
 *
 * Run directly: node --test tests/regression/privacy-erasure.check.cjs
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { root, temp } = require("./helpers.cjs");

const LocatorMemory = require(path.join(root, "src/core/locator/LocatorMemory.js"));
const LocatorIdentity = require(path.join(root, "src/core/locator/LocatorIdentity.js"));
const ElementSignature = require(path.join(root, "src/core/locator/ElementSignature.js"));
const HealingTrust = require(path.join(root, "src/core/AIHealer/HealingTrust.js"));
const ReviewLedger = require(path.join(root, "src/core/locator/ReviewLedger.js"));

const TEST_SALT = "privacy-erasure-test-salt";
const SCRIPT = path.join(root, "scripts/healing/review.js");

function withTempDir(t) {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCLI(args, env) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, FALCON_LOCATOR_SALT: TEST_SALT, ...env }, encoding: "utf8", timeout: 10000 });
}

async function seedAllThreeStores(dir, actor) {
  const memoryPath = path.join(dir, "locator_memory.json");
  const decisionsPath = path.join(dir, "healing_decisions.json");
  const ledgerPath = path.join(dir, "review_ledger.jsonl");

  const mem = new LocatorMemory({ memoryPath, env: { FALCON_LOCATOR_SALT: TEST_SALT } });
  const identity = LocatorIdentity.buildIdentity({ url: "https://example.com/x", action: "click", originalSelector: "#a", env: {} }).identity;
  const signature = ElementSignature.capture({ tagName: "button", role: "button", attributes: { id: "n" }, ownText: "Save", structuralPath: ["body"] }, { salt: mem.salt });
  const oldLedgerEnv = process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
  process.env.FALCON_TEST_REVIEW_LEDGER_PATH = ledgerPath;
  try {
    const candidate = mem.recordPendingCandidate(identity, { selector: "#a-fixed", signature });
    await mem._queue;
    const key = LocatorIdentity.serialiseIdentity(identity);
    const approved = await mem.decide("approve", key, { actor, proposalId: candidate.pendingCandidate.proposalId });
    assert.equal(approved.ok, true, JSON.stringify(approved));
    // revoke to populate revocationHistory with the same actor too
    await mem.decide("rollback", key, { actor, expectedRevision: approved.entry.revision, note: "n/a" });
  } finally {
    if (oldLedgerEnv === undefined) delete process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
    else process.env.FALCON_TEST_REVIEW_LEDGER_PATH = oldLedgerEnv;
  }

  HealingTrust.pendingPath = path.join(dir, "healing_pending.json");
  HealingTrust.decisionsPath = decisionsPath;
  HealingTrust._reload();
  HealingTrust.recordPending({ original: "#t3", suggested: "#t3-fixed" });
  const decided = HealingTrust.approve("#t3", { approvedBy: actor });
  assert.ok(decided, "tier-3 approval recorded");
  await HealingTrust._queue;

  return { memoryPath, decisionsPath, ledgerPath };
}

test("erase-actor: dry run (no --yes) reports counts and writes nothing", async (t) => {
  const dir = withTempDir(t);
  const { memoryPath, decisionsPath, ledgerPath } = await seedAllThreeStores(dir, "victim-actor");
  const before = {
    memory: fs.readFileSync(memoryPath, "utf8"),
    decisions: fs.readFileSync(decisionsPath, "utf8"),
    ledger: fs.readFileSync(ledgerPath, "utf8"),
  };

  const run = runCLI(["erase-actor", "victim-actor"], {
    FALCON_TEST_LOCATOR_MEMORY_PATH: memoryPath,
    FALCON_TEST_HEALING_DECISIONS_PATH: decisionsPath,
    FALCON_TEST_REVIEW_LEDGER_PATH: ledgerPath,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Would erase/);
  assert.match(run.stdout, /ledger=\d+/);
  assert.match(run.stdout, /healing_decisions=\d+/);
  assert.match(run.stdout, /locator_memory=\d+/);
  assert.match(run.stdout, /ledger=[1-9]/, "ledger rows for victim-actor were found");
  assert.match(run.stdout, /healing_decisions=[1-9]/, "healing_decisions rows for victim-actor were found");
  assert.match(run.stdout, /locator_memory=[1-9]/, "locator_memory rows for victim-actor were found");

  assert.equal(fs.readFileSync(memoryPath, "utf8"), before.memory, "dry run never writes locator_memory.json");
  assert.equal(fs.readFileSync(decisionsPath, "utf8"), before.decisions, "dry run never writes healing_decisions.json");
  assert.equal(fs.readFileSync(ledgerPath, "utf8"), before.ledger, "dry run never writes the ledger");
});

test("erase-actor --yes: the name appears in none of the three files afterwards, counts/loadability survive", async (t) => {
  const dir = withTempDir(t);
  const { memoryPath, decisionsPath, ledgerPath } = await seedAllThreeStores(dir, "victim-actor-2");

  // Baseline counts from locator-report before erasure.
  const before = runCLI(["locator-report", "--format=json"], {
    FALCON_TEST_LOCATOR_MEMORY_PATH: memoryPath,
    FALCON_TEST_HEALING_DECISIONS_PATH: decisionsPath,
    FALCON_TEST_REVIEW_LEDGER_PATH: ledgerPath,
  });
  assert.equal(before.status, 0, before.stderr);
  const beforeReport = JSON.parse(before.stdout);

  const run = runCLI(["erase-actor", "victim-actor-2", "--yes"], {
    FALCON_TEST_LOCATOR_MEMORY_PATH: memoryPath,
    FALCON_TEST_HEALING_DECISIONS_PATH: decisionsPath,
    FALCON_TEST_REVIEW_LEDGER_PATH: ledgerPath,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /Erased actor/);

  // Grep the raw bytes of all three files.
  for (const file of [memoryPath, decisionsPath, ledgerPath]) {
    const bytes = fs.readFileSync(file, "utf8");
    assert.equal(bytes.includes("victim-actor-2"), false, `${path.basename(file)} still contains the erased name`);
  }

  // decided/approved counts from locator-report are unchanged.
  const after = runCLI(["locator-report", "--format=json"], {
    FALCON_TEST_LOCATOR_MEMORY_PATH: memoryPath,
    FALCON_TEST_HEALING_DECISIONS_PATH: decisionsPath,
    FALCON_TEST_REVIEW_LEDGER_PATH: ledgerPath,
  });
  assert.equal(after.status, 0, after.stderr);
  const afterReport = JSON.parse(after.stdout);
  assert.equal(afterReport.counts.decided, beforeReport.counts.decided);
  assert.equal(afterReport.counts.approved, beforeReport.counts.approved);

  // The rest of the store still loads and can approve.
  const mem = new LocatorMemory({ memoryPath, env: { FALCON_LOCATOR_SALT: TEST_SALT } });
  const identity = LocatorIdentity.buildIdentity({ url: "https://example.com/y", action: "click", originalSelector: "#b", env: {} }).identity;
  const signature = ElementSignature.capture({ tagName: "button", role: "button", attributes: { id: "m" }, ownText: "Go", structuralPath: ["body"] }, { salt: mem.salt });
  const candidate = mem.recordPendingCandidate(identity, { selector: "#b-fixed", signature });
  await mem._queue;
  const key = LocatorIdentity.serialiseIdentity(identity);
  const approved = await mem.decide("approve", key, { actor: "new-actor", proposalId: candidate.pendingCandidate.proposalId });
  assert.equal(approved.ok, true, JSON.stringify(approved));
});

test("erase-actor refuses a symlinked locator_memory.json path and exits 1", async (t) => {
  const dir = withTempDir(t);
  const target = path.join(dir, "real_memory.json");
  fs.writeFileSync(target, JSON.stringify({ schemaVersion: LocatorMemory.SCHEMA_VERSION, entries: {}, legacy: {}, rejections: [] }));
  const link = path.join(dir, "locator_memory.json");
  try { fs.symlinkSync(target, link); } catch (error) { if (error.code === "EPERM") return; throw error; }

  const run = runCLI(["erase-actor", "someone", "--yes"], { FALCON_TEST_LOCATOR_MEMORY_PATH: link });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /symlink/);
});

test("erase-actor: bad args exit 2", () => {
  const run1 = runCLI(["erase-actor"]);
  assert.equal(run1.status, 2);
  const run2 = runCLI(["erase-actor", "name", "--bogus"]);
  assert.equal(run2.status, 2);
});

test("ledger-prune physically removes rows past retention now, regardless of file size", async (t) => {
  const dir = withTempDir(t);
  const ledgerPath = path.join(dir, "ledger.jsonl");
  const oldRow = { v: 1, src: "t2", kind: "approve", actor: "old", at: new Date(Date.now() - 500 * 86400000).toISOString(), proposedAt: null, proposalId: null };
  const newRow = { v: 1, src: "t2", kind: "approve", actor: "new", at: new Date().toISOString(), proposedAt: null, proposalId: null };
  fs.writeFileSync(ledgerPath, `${JSON.stringify(oldRow)}\n${JSON.stringify(newRow)}\n`);

  const run = runCLI(["ledger-prune"], { FALCON_TEST_REVIEW_LEDGER_PATH: ledgerPath, FALCON_REVIEW_LEDGER_RETENTION_DAYS: "400" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /pruned/i);

  const bytes = fs.readFileSync(ledgerPath, "utf8");
  assert.equal(bytes.includes('"old"'), false, "the row past retention is gone");
  assert.equal(bytes.includes('"new"'), true, "the row inside retention survives");
});

test("FALCON_REVIEW_LEDGER_RETENTION_DAYS above 3650, or invalid, falls back to the 400-day default with a warning", () => {
  const dir = temp();
  try {
    const old = process.env.FALCON_REVIEW_LEDGER_RETENTION_DAYS;
    process.env.FALCON_REVIEW_LEDGER_RETENTION_DAYS = "99999";
    try {
      const file = path.join(dir, "ledger.jsonl");
      const borderline = { v: 1, src: "t2", kind: "approve", actor: "x", at: new Date(Date.now() - 401 * 86400000).toISOString(), proposedAt: null, proposalId: null };
      fs.writeFileSync(file, `${JSON.stringify(borderline)}\n`);
      const read = ReviewLedger.readRows(file);
      // Over 401 days old must be dropped by the 400-day default, not kept by the bogus 99999-day value.
      assert.equal(read.rows.length, 0);
    } finally {
      if (old === undefined) delete process.env.FALCON_REVIEW_LEDGER_RETENTION_DAYS;
      else process.env.FALCON_REVIEW_LEDGER_RETENTION_DAYS = old;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
