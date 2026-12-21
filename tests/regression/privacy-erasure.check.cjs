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
// This file's whole purpose is exercising the FALCON_TEST_* path-override
// seams in-process (not only via spawned child processes) — those seams are
// honoured only under an explicit test mode (see ReviewLedger.js/review.js's
// testSeamsEnabled()), so declare it once for this entire process.
process.env.FALCON_TEST_MODE = "1";
const ReviewLedger = require(path.join(root, "src/core/locator/ReviewLedger.js"));

const TEST_SALT = "privacy-erasure-test-salt";
const SCRIPT = path.join(root, "scripts/healing/review.js");

function withTempDir(t) {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runCLI(args, env) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, FALCON_TEST_MODE: "1", FALCON_LOCATOR_SALT: TEST_SALT, ...env }, encoding: "utf8", timeout: 10000 });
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
  const decided = HealingTrust.approve("#t3", { reason: "test", approvedBy: actor });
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

// ---------------------------------------------------------------------------
// Security-fix follow-ups (P2-1..P2-3, P3)
// ---------------------------------------------------------------------------
function seamEnv(p) {
  return {
    FALCON_TEST_LOCATOR_MEMORY_PATH: p.memoryPath,
    FALCON_TEST_HEALING_DECISIONS_PATH: p.decisionsPath,
    FALCON_TEST_REVIEW_LEDGER_PATH: p.ledgerPath,
  };
}

test("P2-1: erase-actor --yes exits 1, prints no 'Erased' and names no actor when a store write fails", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) return t.skip("root ignores directory permissions");
  const dir = withTempDir(t);
  const actor = "write-fail-victim";
  const seeded = await seedAllThreeStores(dir, actor);
  // Only locator_memory.json lives in the read-only dir; the other two stores stay writable.
  const memDir = path.join(dir, "ro");
  fs.mkdirSync(memDir);
  const memoryPath = path.join(memDir, "locator_memory.json");
  fs.renameSync(seeded.memoryPath, memoryPath);
  fs.chmodSync(memDir, 0o555);
  let run;
  try {
    run = runCLI(["erase-actor", actor, "--yes"], seamEnv({ ...seeded, memoryPath }));
  } finally {
    fs.chmodSync(memDir, 0o755); // before the temp dir is removed
  }
  assert.equal(run.status, 1, `stdout=${run.stdout} stderr=${run.stderr}`);
  assert.doesNotMatch(run.stdout, /Erased/);
  assert.equal((run.stdout + run.stderr).includes(actor), false, "output must not name the actor");
  assert.match(fs.readFileSync(memoryPath, "utf8"), new RegExp(actor), "the unwritable store is untouched");
});

test("P2-2: HealingTrust.eraseActor re-reads inside the write queue, so a decision added between load and write survives", async (t) => {
  const dir = withTempDir(t);
  const decisionsPath = path.join(dir, "d.json");
  const row = (by, sel) => ({ original: sel, suggested: `${sel}-x`, decision: "approved", decidedBy: by, decidedAt: new Date().toISOString() });
  fs.writeFileSync(decisionsPath, JSON.stringify([row("victim", "#a")]));
  const oldPaths = [HealingTrust.pendingPath, HealingTrust.decisionsPath];
  t.after(() => { HealingTrust.pendingPath = oldPaths[0]; HealingTrust.decisionsPath = oldPaths[1]; HealingTrust._reload(); });
  HealingTrust.pendingPath = path.join(dir, "p.json");
  HealingTrust.decisionsPath = decisionsPath;
  HealingTrust._reload();

  assert.equal(HealingTrust.eraseActor("victim"), 1);
  // Another writer appends before the queued write runs (the queue starts on a microtask).
  fs.writeFileSync(decisionsPath, JSON.stringify([row("victim", "#a"), row("late-actor", "#late")]));
  await HealingTrust._queue;

  const after = JSON.parse(fs.readFileSync(decisionsPath, "utf8"));
  assert.equal(after.length, 2, "the concurrently added decision was not reverted");
  assert.ok(after.some((r) => r.decidedBy === "late-actor"));
  assert.equal(after.some((r) => r.decidedBy === "victim"), false);
});

test("P2-3: erase-actor --yes and ledger-prune append an audit row (count, no name)", async (t) => {
  const dir = withTempDir(t);
  const actor = "audit-victim";
  const seeded = await seedAllThreeStores(dir, actor);
  const dry = runCLI(["erase-actor", actor], seamEnv(seeded));
  const nums = (s) => Object.fromEntries([...s.matchAll(/(\w+)=(\d+)/g)].map((m) => [m[1], Number(m[2])]));
  const dryCounts = nums(dry.stdout);
  const total = dryCounts.ledger + dryCounts.healing_decisions + dryCounts.locator_memory;

  const real = runCLI(["erase-actor", actor, "--yes"], seamEnv(seeded));
  assert.equal(real.status, 0, real.stderr);
  assert.deepEqual(nums(real.stdout), dryCounts, "P3: dry-run count equals the real erase count");

  const rows = fs.readFileSync(seeded.ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const erase = rows.filter((r) => r.kind === "erase");
  assert.equal(erase.length, 1);
  assert.equal(erase[0].count, total);
  assert.equal(JSON.stringify(erase[0]).includes(actor), false);

  // prune: an old row plus a retention window shorter than 30 days
  const old = { v: 1, src: "t2", kind: "approve", actor: "x", at: new Date(Date.now() - 20 * 86400000).toISOString(), proposedAt: null, proposalId: null };
  fs.appendFileSync(seeded.ledgerPath, `${JSON.stringify(old)}\n`);
  const before = fs.readFileSync(seeded.ledgerPath, "utf8");
  const refused = runCLI(["ledger-prune"], { ...seamEnv(seeded), FALCON_REVIEW_LEDGER_RETENTION_DAYS: "7" });
  assert.equal(refused.status, 2, refused.stderr);
  assert.equal(fs.readFileSync(seeded.ledgerPath, "utf8"), before, "refused prune writes nothing");

  const pruned = runCLI(["ledger-prune", "--yes"], { ...seamEnv(seeded), FALCON_REVIEW_LEDGER_RETENTION_DAYS: "7" });
  assert.equal(pruned.status, 0, pruned.stderr);
  const after = fs.readFileSync(seeded.ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(after.filter((r) => r.kind === "prune").length, 1);
  assert.equal(after.some((r) => r.actor === "x"), false, "the old row was pruned");
});

test("P2-3: erase-actor refuses 'erased', empty and whitespace names with exit 2", () => {
  for (const name of ["erased", "", "   "]) {
    const run = runCLI(["erase-actor", name, "--yes"]);
    assert.equal(run.status, 2, `name=${JSON.stringify(name)} stderr=${run.stderr}`);
    assert.doesNotMatch(run.stdout, /Erased/);
  }
});

test("P3: a name over 128 characters exits 2; exactly 128 is accepted (dry run)", async (t) => {
  const dir = withTempDir(t);
  const seeded = await seedAllThreeStores(dir, "someone");
  assert.equal(runCLI(["erase-actor", "a".repeat(129)], seamEnv(seeded)).status, 2);
  assert.equal(runCLI(["erase-actor", "a".repeat(128)], seamEnv(seeded)).status, 0);
});

test("P3: FALCON_ANONYMIZE_KEY under 16 chars exits 2; a valid key gives approver- plus 12 hex", async (t) => {
  const dir = withTempDir(t);
  const seeded = await seedAllThreeStores(dir, "report-actor");
  const short = runCLI(["locator-report", "--format=json", "--anonymize-actors"], { ...seamEnv(seeded), FALCON_ANONYMIZE_KEY: "short-key-15char" .slice(0, 15) });
  assert.equal(short.status, 2, short.stderr);
  assert.equal(short.stdout.includes("report-actor"), false);
  const ok = runCLI(["locator-report", "--format=json", "--anonymize-actors"], { ...seamEnv(seeded), FALCON_ANONYMIZE_KEY: "k".repeat(16) });
  assert.equal(ok.status, 0, ok.stderr);
  const names = [...ok.stdout.matchAll(/approver-([0-9a-f]+)/g)].map((m) => m[1]);
  assert.ok(names.length > 0, "an anonymised actor appears");
  for (const hex of names) assert.equal(hex.length, 12);
  assert.equal(ok.stdout.includes("report-actor"), false);
});

test("P3: erase-actor 'dashboard'/'cli' without --yes writes nothing and refuses; with --yes it warns", async (t) => {
  const dir = withTempDir(t);
  const seeded = await seedAllThreeStores(dir, "dashboard");
  const snap = () => [seeded.memoryPath, seeded.decisionsPath, seeded.ledgerPath].map((f) => fs.readFileSync(f, "utf8"));
  const before = snap();
  for (const name of ["dashboard", "cli"]) {
    const run = runCLI(["erase-actor", name], seamEnv(seeded));
    assert.equal(run.status, 2, run.stderr);
    assert.match(run.stderr, /shared default actor/);
    assert.deepEqual(snap(), before, "nothing written");
  }
  const yes = runCLI(["erase-actor", "dashboard", "--yes"], seamEnv(seeded));
  assert.equal(yes.status, 0, yes.stderr);
  assert.match(yes.stderr, /Warning.*shared default actor/);
});

test("P3: FALCON_TEST_* path seams are ignored without test mode", async (t) => {
  const dir = withTempDir(t);
  const actor = "seam-victim";
  const seeded = await seedAllThreeStores(dir, actor);
  const before = [seeded.memoryPath, seeded.decisionsPath, seeded.ledgerPath].map((f) => fs.readFileSync(f, "utf8"));
  // Dry run only: with the seams ignored this would read the real data/ stores, never write.
  const { FALCON_TEST_LOCATOR_MEMORY_PATH: _legacySeam, ...gatedSeams } = seamEnv(seeded); // the memory-path seam predates test mode
  const run = runCLI(["erase-actor", actor], { ...gatedSeams, FALCON_TEST_MODE: "", NODE_ENV: "" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /ledger=0, healing_decisions=0, locator_memory=0/, "seam stores were not consulted");
  assert.deepEqual([seeded.memoryPath, seeded.decisionsPath, seeded.ledgerPath].map((f) => fs.readFileSync(f, "utf8")), before);
  // control: same run in test mode does see the seeded rows
  assert.match(runCLI(["erase-actor", actor], seamEnv(seeded)).stdout, /ledger=[1-9]/);
});

test("follow-up: erase-actor exits 1 and warns (no name) when the audit ledger row itself can't be written", async (t) => {
  const dir = withTempDir(t);
  const actor = "audit-write-fail-victim";
  const seeded = await seedAllThreeStores(dir, actor);
  // Point the ledger at a directory: ReviewLedger.append() will fail (ENOENT/EISDIR
  // on open for append) and return false — the erasure itself still succeeds.
  const brokenLedgerPath = path.join(dir, "ledger-is-a-dir");
  fs.mkdirSync(brokenLedgerPath);
  const run = runCLI(["erase-actor", actor, "--yes"], { ...seamEnv(seeded), FALCON_TEST_REVIEW_LEDGER_PATH: brokenLedgerPath });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /audit ledger row.*could not be written/i);
  assert.equal(run.stderr.includes(actor), false, "no actor name in the warning");
});

test("follow-up: ReviewLedger.eraseActor/countActor refuse a symlinked ledger path", (t) => {
  const dir = withTempDir(t);
  const real = path.join(dir, "real.jsonl");
  const link = path.join(dir, "ledger.jsonl");
  fs.writeFileSync(real, `${JSON.stringify({ v: 1, src: "t2", kind: "approve", actor: "x", at: new Date().toISOString(), proposedAt: null, proposalId: null })}\n`);
  fs.symlinkSync(real, link);
  const old = process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
  process.env.FALCON_TEST_REVIEW_LEDGER_PATH = link;
  try {
    assert.throws(() => ReviewLedger.eraseActor("x", dir), /symlink/i);
    assert.throws(() => ReviewLedger.countActor("x", dir), /symlink/i);
  } finally {
    if (old === undefined) delete process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
    else process.env.FALCON_TEST_REVIEW_LEDGER_PATH = old;
  }
});

test("follow-up: HealingTrust.eraseActor fails loudly (not silently, queue stays usable) when healing_decisions.json is valid JSON but not an array", async (t) => {
  const dir = withTempDir(t);
  const decisionsPath = path.join(dir, "d.json");
  const row = (by, sel) => ({ original: sel, suggested: `${sel}-x`, decision: "approved", decidedBy: by, decidedAt: new Date().toISOString() });
  fs.writeFileSync(decisionsPath, JSON.stringify([row("bad-shape-victim", "#a")]));
  const oldPaths = [HealingTrust.pendingPath, HealingTrust.decisionsPath];
  t.after(() => { HealingTrust.pendingPath = oldPaths[0]; HealingTrust.decisionsPath = oldPaths[1]; HealingTrust._reload(); });
  HealingTrust.pendingPath = path.join(dir, "p.json");
  HealingTrust.decisionsPath = decisionsPath;
  HealingTrust._reload();

  assert.equal(HealingTrust.eraseActor("bad-shape-victim"), 1, "in-memory scrub still finds the match");
  // Corrupt the file to a valid-JSON, wrong-shape payload before the queued
  // write (started on a microtask) re-reads it.
  fs.writeFileSync(decisionsPath, JSON.stringify({ not: "an array" }));
  await HealingTrust._queue;

  assert.equal(HealingTrust.hasUnpersistedWriteFailure(), true, "a non-array shape must be a real, visible failure");
  assert.match(HealingTrust.lastWriteError().error, /does not hold a JSON array/);
  assert.deepEqual(JSON.parse(fs.readFileSync(decisionsPath, "utf8")), { not: "an array" }, "the bad file is left untouched, never overwritten with a guess");

  // The queue itself must not be poisoned: a later, unrelated write still works.
  fs.writeFileSync(decisionsPath, JSON.stringify([row("someone-else", "#b")]));
  HealingTrust._reload();
  assert.equal(HealingTrust.eraseActor("someone-else"), 1);
  await HealingTrust._queue;
  assert.equal(HealingTrust.hasUnpersistedWriteFailure(), false);
});

test("follow-up: blank FALCON_ANONYMIZE_KEY/FALCON_REVIEW_LEDGER_RETENTION_DAYS/FALCON_REVIEW_BULK_LIMIT are treated as unset, never rejected or warned about", async (t) => {
  const dir = withTempDir(t);
  const actor = "blank-env-actor";
  const seeded = await seedAllThreeStores(dir, actor);

  // Blank key: no exit 2, still anonymises with a random per-run key.
  for (const blank of ["", "   "]) {
    const run = runCLI(["locator-report", "--format=json", "--anonymize-actors"], { ...seamEnv(seeded), FALCON_ANONYMIZE_KEY: blank });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /approver-[0-9a-f]{12}/);
  }

  // Blank retention: ledger-prune never refuses (no "below the 30-day minimum").
  for (const blank of ["", "  "]) {
    const run = runCLI(["ledger-prune"], { ...seamEnv(seeded), FALCON_REVIEW_LEDGER_RETENTION_DAYS: blank });
    assert.notEqual(run.status, 2, run.stdout + run.stderr);
    assert.equal(run.stderr.includes("below the"), false);
  }

  // Blank bulk limit: never refused, and never logs the "invalid" warning.
  const Logger = require(path.join(root, "utils/Logger.js"));
  for (const blank of ["", " "]) {
    const old = process.env.FALCON_REVIEW_BULK_LIMIT;
    process.env.FALCON_REVIEW_BULK_LIMIT = blank;
    let warned = false;
    const origWarn = Logger.warning;
    Logger.warning = (...args) => { warned = true; return origWarn.apply(Logger, args); };
    try {
      assert.equal(ReviewLedger.bulkLimitExceeded(actor, dir), false);
      assert.equal(warned, false, "a blank value must never warn as invalid");
    } finally {
      Logger.warning = origWarn;
      if (old === undefined) delete process.env.FALCON_REVIEW_BULK_LIMIT;
      else process.env.FALCON_REVIEW_BULK_LIMIT = old;
    }
  }
});

test("locator-report ignores FALCON_TEST_HEALING_DECISIONS_PATH without test mode", (t) => {
  const dir = withTempDir(t);
  const bad = path.join(dir, "healing_decisions.json");
  fs.writeFileSync(bad, "{ not json");
  const off = runCLI(["locator-report"], { FALCON_TEST_HEALING_DECISIONS_PATH: bad, FALCON_TEST_MODE: "", NODE_ENV: "" });
  assert.equal(off.status, 0, off.stderr);
  // control: in test mode the override is honoured and the corrupt file is rejected
  const on = runCLI(["locator-report"], { FALCON_TEST_HEALING_DECISIONS_PATH: bad });
  assert.equal(on.status, 1);
});
