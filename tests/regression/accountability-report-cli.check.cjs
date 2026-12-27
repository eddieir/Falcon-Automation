"use strict";

/**
 * tests/regression/accountability-report-cli.check.cjs
 *
 * CLI coverage for `node scripts/healing/review.js locator-report`
 * (docs/plans/repair-accountability-report.md section 6, AC-7/AC-8/AC-9/
 * AC-10, plus the strict-flag-parsing and read-only rules from section 4).
 *
 * Run directly: node --test tests/regression/accountability-report-cli.check.cjs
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

const TEST_SALT = "accountability-report-cli-test-salt";
const SCRIPT = path.join(root, "scripts/healing/review.js");

function identityFor(selector) {
  const built = LocatorIdentity.buildIdentity({
    url: "https://example.com/checkout",
    action: "click",
    originalSelector: selector,
    env: {},
  });
  assert.equal(built.status, "built");
  return built.identity;
}

function candidateFor(selector, label) {
  return {
    selector,
    signature: ElementSignature.capture(
      { tagName: "button", role: "button", accessibleName: label, attributes: { id: label }, structuralPath: ["form", "div", "button"], ownText: label, boundingBoxBucket: "bottom-right:small" },
      { salt: TEST_SALT },
    ),
    contributions: { attribute: 0.4, accessibleName: 0.2, structural: 0.1, text: 0.05, boundingBox: 0.02, rawTotal: 0.77 },
    total: 0.77,
  };
}

async function seedApprovedEntry(memoryPath, selector, actor) {
  const mem = new LocatorMemory({ memoryPath, env: { FALCON_LOCATOR_SALT: TEST_SALT } });
  const identity = identityFor(selector);
  const key = LocatorIdentity.serialiseIdentity(identity);
  mem.recordPendingCandidate(identity, candidateFor(`[data-testid=${selector}]`, selector));
  await mem._queue;
  const entry = mem.getEntry(key);
  const result = await mem.decide("approve", key, { proposalId: entry.pendingCandidate.proposalId, actor });
  assert.equal(result.ok, true, JSON.stringify(result));
  return key;
}

function runCLI(args, memoryPath, extraEnv = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    env: {
      ...process.env,
      FALCON_TEST_MODE: "1",
      FALCON_TEST_LOCATOR_MEMORY_PATH: memoryPath,
      FALCON_LOCATOR_SALT: TEST_SALT,
      // Isolate from the real (shared, gitignored) data/review_ledger.jsonl
      // by default — a test that wants to exercise the ledger passes its
      // own FALCON_TEST_REVIEW_LEDGER_PATH via extraEnv.
      FALCON_TEST_REVIEW_LEDGER_PATH: path.join(path.dirname(memoryPath), "review_ledger.jsonl"),
      ...extraEnv,
    },
    encoding: "utf8",
    timeout: 10000,
  });
}

function withTempDir(t) {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("AC-10: locator-report against an empty store exits 0 with a valid zero report (json)", () => {
  const dir = withTempDir({ after: (fn) => test.after ? test.after(fn) : fn() });
  const memoryPath = path.join(dir, "locator_memory.json");
  const run = runCLI(["locator-report", "--format=json"], memoryPath);
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.counts.decided, 0);
  assert.equal(report.counts.approved, 0);
  assert.equal(report.counts.skipped, 0);
  assert.equal(report.complete, true);
  assert.deepEqual(report.actors, []);
});

test("locator-report default (markdown) output states counts and the history-bound limit", () => {
  const dir = withTempDir({ after: (fn) => fn() });
  const memoryPath = path.join(dir, "locator_memory.json");
  const run = runCLI(["locator-report"], memoryPath);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /# Repair accountability report/);
  assert.match(run.stdout, /decision history is bounded to 50 rows/);
});

test("AC-9: json and markdown report the same counts for identical input", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  await seedApprovedEntry(memoryPath, "cli-report-ac9", "alice");

  const jsonRun = runCLI(["locator-report", "--format=json"], memoryPath);
  assert.equal(jsonRun.status, 0, jsonRun.stderr);
  const report = JSON.parse(jsonRun.stdout);
  assert.equal(report.counts.approved, 1);

  const mdRun = runCLI(["locator-report", "--format=md"], memoryPath);
  assert.equal(mdRun.status, 0, mdRun.stderr);
  assert.match(mdRun.stdout, new RegExp(`decided: ${report.counts.decided} \\(approved: ${report.counts.approved}`));
});

test("AC-7: locator-report never mutates the store — bytes and mtime unchanged", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  await seedApprovedEntry(memoryPath, "cli-report-readonly", "alice");

  const before = fs.readFileSync(memoryPath);
  const statBefore = fs.statSync(memoryPath);

  const run = runCLI(["locator-report", "--format=json"], memoryPath);
  assert.equal(run.status, 0, run.stderr);

  const after = fs.readFileSync(memoryPath);
  const statAfter = fs.statSync(memoryPath);
  assert.ok(before.equals(after), "store bytes changed after a read-only report run");
  assert.equal(statAfter.mtimeMs, statBefore.mtimeMs, "store mtime changed after a read-only report run");
});

test("security: actor field carrying a bidi-override/pipe/backtick payload is sanitized in rendered output", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  const payloadActor = "alice‮|evil`cmd`";
  await seedApprovedEntry(memoryPath, "cli-report-sanitize", payloadActor);

  const run = runCLI(["locator-report", "--format=md"], memoryPath);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.includes("‮"), false, "bidi override character must never reach rendered output");
  const row = run.stdout.split("\n").find((l) => l.startsWith("| alice"));
  assert.ok(row, "the actor row is rendered");
  assert.match(row, /^\| alice\S*\\\|evil\\`cmd\\` \|/, "pipe and backticks are escaped so the cell cannot be split");
});

test("read-only: a missing store with no salt configured is not created", (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  const env = { ...process.env, FALCON_TEST_MODE: "1", FALCON_TEST_LOCATOR_MEMORY_PATH: memoryPath };
  delete env.FALCON_LOCATOR_SALT;
  const run = spawnSync(process.execPath, [SCRIPT, "locator-report", "--format=json"], { env, encoding: "utf8", timeout: 10000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(fs.existsSync(memoryPath), false, "the report must not create the store");
});

test("--since far outside the supported range exits 2 without a stack trace", (t) => {
  const dir = withTempDir(t);
  const run = runCLI(["locator-report", "--since=99999999999d"], path.join(dir, "locator_memory.json"));
  assert.equal(run.status, 2);
  assert.doesNotMatch(run.stderr, /RangeError|\bat .*\(/);
});

test("bad arguments exit 2 and never touch the store: --since, --format, unknown flag", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  await seedApprovedEntry(memoryPath, "cli-report-badargs", "alice");
  const before = fs.readFileSync(memoryPath);

  for (const badArgs of [
    ["locator-report", "--since=not-a-date"],
    ["locator-report", "--format=yaml"],
    ["locator-report", "--nope=1"],
    ["locator-report", "--bulk-n=0"],
    ["locator-report", "--bulk-n=abc"],
    ["locator-report", "bare-flag"],
  ]) {
    const run = runCLI(badArgs, memoryPath);
    assert.equal(run.status, 2, `expected exit 2 for ${JSON.stringify(badArgs)}, stderr=${run.stderr}`);
  }

  const after = fs.readFileSync(memoryPath);
  assert.ok(before.equals(after), "store must be untouched after rejected arguments");
});

test("--since accepts both <N>d and ISO forms", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  await seedApprovedEntry(memoryPath, "cli-report-since", "alice");

  const days = runCLI(["locator-report", "--since=30d", "--format=json"], memoryPath);
  assert.equal(days.status, 0, days.stderr);

  const iso = runCLI(["locator-report", "--since=2020-01-01T00:00:00.000Z", "--format=json"], memoryPath);
  assert.equal(iso.status, 0, iso.stderr);
});

test("AC-8: --out writes inside the confined reports directory", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  await seedApprovedEntry(memoryPath, "cli-report-out", "alice");

  const filename = `accountability-test-${process.pid}.md`;
  const expectedPath = path.join(root, "reports", "accountability", filename);
  t.after(() => fs.rmSync(expectedPath, { force: true }));

  const run = runCLI(["locator-report", `--out=${filename}`], memoryPath);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(fs.existsSync(expectedPath), "expected report file was not written to the confined directory");
  assert.match(fs.readFileSync(expectedPath, "utf8"), /# Repair accountability report/);
});

test("AC-8: --out rejects path traversal", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  await seedApprovedEntry(memoryPath, "cli-report-traversal", "alice");

  const run = runCLI(["locator-report", "--out=../escape.md"], memoryPath);
  assert.equal(run.status, 2, run.stderr);
  assert.ok(!fs.existsSync(path.join(root, "reports", "escape.md")));
  assert.ok(!fs.existsSync(path.join(root, "..", "escape.md")));
});

test("AC-8: --out refuses an existing file", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  await seedApprovedEntry(memoryPath, "cli-report-exists", "alice");

  const reportsDir = path.join(root, "reports", "accountability");
  fs.mkdirSync(reportsDir, { recursive: true });
  const filename = `accountability-exists-${process.pid}.md`;
  const target = path.join(reportsDir, filename);
  fs.writeFileSync(target, "pre-existing content");
  t.after(() => fs.rmSync(target, { force: true }));

  const run = runCLI(["locator-report", `--out=${filename}`], memoryPath);
  assert.equal(run.status, 2, run.stderr);
  assert.equal(fs.readFileSync(target, "utf8"), "pre-existing content", "existing file must never be overwritten");
});

test("AC-8: --out refuses a symlink target", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  await seedApprovedEntry(memoryPath, "cli-report-symlink", "alice");

  const reportsDir = path.join(root, "reports", "accountability");
  fs.mkdirSync(reportsDir, { recursive: true });
  const outsideTarget = path.join(dir, "symlink-target.md");
  fs.writeFileSync(outsideTarget, "do not overwrite me");
  const filename = `accountability-symlink-${process.pid}.md`;
  const linkPath = path.join(reportsDir, filename);
  try {
    fs.symlinkSync(outsideTarget, linkPath);
  } catch (error) {
    if (error.code === "EPERM") return; // symlink creation unavailable in this sandbox; nothing to assert
    throw error;
  }
  t.after(() => fs.rmSync(linkPath, { force: true }));

  const run = runCLI(["locator-report", `--out=${filename}`], memoryPath);
  assert.equal(run.status, 2, run.stderr);
  assert.equal(fs.readFileSync(outsideTarget, "utf8"), "do not overwrite me", "symlink target must never be written through");
});

test("locator-report is listed in the no-argument usage text", () => {
  const run = spawnSync(process.execPath, [SCRIPT, "bogus-command"], { encoding: "utf8", timeout: 10000 });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /locator-report/);
});

test("require()-ing review.js does not run main()", () => {
  const exported = require(SCRIPT);
  assert.equal(typeof exported.parseReportArgs, "function");
  assert.equal(typeof exported.renderMarkdown, "function");
});

test("AC-1: tier-3 decisions are counted from the legacy decisions file, with time to decision n/a", (t) => {
  const dir = withTempDir(t);
  const decisionsPath = path.join(dir, "healing_decisions.json");
  const at = new Date(Date.now() - 3600000).toISOString();
  fs.writeFileSync(decisionsPath, JSON.stringify([
    { decision: "approved", decidedBy: "dana", decidedAt: at },
    { decision: "rejected", decidedBy: "dana", decidedAt: at },
  ]));
  const run = runCLI(["locator-report", "--format=json"], path.join(dir, "locator_memory.json"), { FALCON_TEST_HEALING_DECISIONS_PATH: decisionsPath });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  const dana = report.actors.find((a) => a.actor === "dana");
  assert.ok(dana, "the tier-3 approver is listed");
  assert.equal(dana.approved, 1);
  assert.equal(dana.rejected, 1);
  assert.equal(dana.medianMs, "n/a");
});

test("a corrupt store exits 1 instead of reporting an empty period", (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  fs.writeFileSync(memoryPath, "{not json");
  const run = runCLI(["locator-report", "--format=json"], memoryPath);
  assert.equal(run.status, 1);
  assert.doesNotMatch(run.stdout, /"complete"/);
});

test("--anonymize-actors replaces names everywhere (json and md) with HMAC pseudonyms, never a sequential/alphabetical rank; default shows names", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  await seedApprovedEntry(memoryPath, "cli-anon-1", "zeta");
  await seedApprovedEntry(memoryPath, "cli-anon-2", "alice");

  const namesRun = runCLI(["locator-report", "--format=json"], memoryPath);
  assert.equal(namesRun.status, 0, namesRun.stderr);
  const namesReport = JSON.parse(namesRun.stdout);
  assert.deepEqual(namesReport.actors.map((a) => a.actor), ["alice", "zeta"]);

  const jsonRun = runCLI(["locator-report", "--format=json", "--anonymize-actors"], memoryPath, { FALCON_ANONYMIZE_KEY: "fixed-test-key-1234" });
  assert.equal(jsonRun.status, 0, jsonRun.stderr);
  const report = JSON.parse(jsonRun.stdout);
  assert.equal(report.actors.length, 2);
  for (const a of report.actors) {
    assert.match(a.actor, /^approver-[0-9a-f]{12}$/);
    // never the old leak: a plain sequential/alphabetical index.
    assert.doesNotMatch(a.actor, /^approver-[12]$/);
  }
  assert.equal(JSON.stringify(report).includes("alice"), false);
  assert.equal(JSON.stringify(report).includes("zeta"), false);

  const mdRun = runCLI(["locator-report", "--format=md", "--anonymize-actors"], memoryPath, { FALCON_ANONYMIZE_KEY: "fixed-test-key-1234" });
  assert.equal(mdRun.status, 0, mdRun.stderr);
  for (const a of report.actors) assert.ok(mdRun.stdout.includes(`| ${a.actor} |`), `markdown contains ${a.actor}`);
  assert.equal(mdRun.stdout.includes("alice"), false);
  assert.equal(mdRun.stdout.includes("zeta"), false);
});

test("--anonymize-actors with FALCON_ANONYMIZE_KEY is stable across two report runs; without a key it differs between runs", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  await seedApprovedEntry(memoryPath, "cli-anon-stable", "mallory");

  const run1 = runCLI(["locator-report", "--format=json", "--anonymize-actors"], memoryPath, { FALCON_ANONYMIZE_KEY: "same-key-1234567" });
  const run2 = runCLI(["locator-report", "--format=json", "--anonymize-actors"], memoryPath, { FALCON_ANONYMIZE_KEY: "same-key-1234567" });
  assert.equal(run1.status, 0, run1.stderr);
  assert.equal(run2.status, 0, run2.stderr);
  const pseudo1 = JSON.parse(run1.stdout).actors[0].actor;
  const pseudo2 = JSON.parse(run2.stdout).actors[0].actor;
  assert.equal(pseudo1, pseudo2, "same key gives the same pseudonym across report runs");

  const runA = runCLI(["locator-report", "--format=json", "--anonymize-actors"], memoryPath, {});
  const runB = runCLI(["locator-report", "--format=json", "--anonymize-actors"], memoryPath, {});
  assert.equal(runA.status, 0, runA.stderr);
  assert.equal(runB.status, 0, runB.stderr);
  const pseudoA = JSON.parse(runA.stdout).actors[0].actor;
  const pseudoB = JSON.parse(runB.stdout).actors[0].actor;
  assert.notEqual(pseudoA, pseudoB, "no key: a fresh random key per run makes pseudonyms unlinkable across runs");
});

test("--anonymize-actors replaces truncatedEntries store keys with entry-N, never the raw key, in json and markdown", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  const selector = "cli-anon-truncated";
  // 55 approvals by one actor is past the default approval limit.
  const limit = process.env.FALCON_REVIEW_BULK_LIMIT;
  process.env.FALCON_REVIEW_BULK_LIMIT = "0";
  t.after(() => { if (limit === undefined) delete process.env.FALCON_REVIEW_BULK_LIMIT; else process.env.FALCON_REVIEW_BULK_LIMIT = limit; });
  // Force a truncated entry: HISTORY_MAX (50) decisions on the same identity.
  const mem0 = new LocatorMemory({ memoryPath, env: { FALCON_LOCATOR_SALT: TEST_SALT } });
  const identity = identityFor(selector);
  const key = LocatorIdentity.serialiseIdentity(identity);
  for (let i = 0; i < 55; i++) {
    mem0.recordPendingCandidate(identity, candidateFor(`[data-testid=${selector}${i}]`, `${selector}${i}`));
    await mem0._queue;
    const entry = mem0.getEntry(key);
    const result = await mem0.decide("approve", key, { proposalId: entry.pendingCandidate.proposalId, actor: "pat" });
    assert.equal(result.ok, true, JSON.stringify(result));
  }

  const plainRun = runCLI(["locator-report", "--format=json"], memoryPath);
  assert.equal(plainRun.status, 0, plainRun.stderr);
  const plainReport = JSON.parse(plainRun.stdout);
  assert.ok(plainReport.truncatedEntries.length >= 1, "setup produced a truncated entry");
  assert.deepEqual(plainReport.truncatedEntries, [key]);

  const jsonRun = runCLI(["locator-report", "--format=json", "--anonymize-actors"], memoryPath);
  assert.equal(jsonRun.status, 0, jsonRun.stderr);
  const report = JSON.parse(jsonRun.stdout);
  assert.deepEqual(report.truncatedEntries, ["entry-1"]);
  assert.equal(JSON.stringify(report).includes(key), false, "the raw store key never reaches the anonymised report");

  const mdRun = runCLI(["locator-report", "--format=md", "--anonymize-actors"], memoryPath);
  assert.equal(mdRun.status, 0, mdRun.stderr);
  assert.equal(mdRun.stdout.includes(key), false, "markdown never carries the raw store key either");
});

test("schemaVersion mismatch exits 1 with a sanitized message and never reports entries", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  await seedApprovedEntry(memoryPath, "cli-schema", "alice");
  const raw = JSON.parse(fs.readFileSync(memoryPath, "utf8"));
  raw.schemaVersion = 999;
  fs.writeFileSync(memoryPath, JSON.stringify(raw));

  const run = runCLI(["locator-report", "--format=json"], memoryPath);
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /schemaVersion/);
  assert.doesNotMatch(run.stdout, /"complete"/);
});

test("an oversized store (>8 MiB) exits 1 instead of loading it", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  const padding = "a".repeat(9 * 1024 * 1024);
  fs.writeFileSync(memoryPath, JSON.stringify({ schemaVersion: 1, entries: {}, _padding: padding }));

  const run = runCLI(["locator-report", "--format=json"], memoryPath);
  assert.equal(run.status, 1, run.stdout);
  assert.match(run.stderr, /size bound|exceeds/i);
});

test("ledger: a hand-written ledger file merges without double-counting history rows", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  const ledgerPath = path.join(dir, "review_ledger.jsonl");
  const key = await seedApprovedEntry(memoryPath, "cli-ledger-merge", "alice");
  const mem = new LocatorMemory({ memoryPath, env: { FALCON_LOCATOR_SALT: TEST_SALT } });
  const entry = mem.getEntry(key);
  const approveRow = entry.decisionHistory[entry.decisionHistory.length - 1];

  const lines = [
    // Same decision already in LocatorMemory history — must not double-count.
    JSON.stringify({ v: 1, src: "t2", kind: "approve", actor: "alice", at: approveRow.at, proposedAt: null, proposalId: approveRow.proposal.proposalId }),
    // A genuinely new decision, only in the ledger.
    JSON.stringify({ v: 1, src: "t3", kind: "reject", actor: "carol", at: new Date(Date.now() - 3600000).toISOString(), proposedAt: new Date(Date.now() - 7200000).toISOString(), proposalId: null }),
  ];
  fs.writeFileSync(ledgerPath, `${lines.join("\n")}\n`);

  const run = runCLI(["locator-report", "--format=json"], memoryPath, { FALCON_TEST_REVIEW_LEDGER_PATH: ledgerPath });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.counts.approved, 1, "the ledger row for the same decision must not double-count");
  assert.equal(report.counts.rejected, 1);
  assert.equal(report.ledger.present, true);
  const carol = report.actors.find((a) => a.actor === "carol");
  assert.ok(carol, "the ledger-only actor is listed");
  assert.equal(carol.medianMs, 3600000);
});

test("ledger: complete is true when --since is on/after the ledger's firstAt, false otherwise", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  const ledgerPath = path.join(dir, "review_ledger.jsonl");
  const oldAt = new Date(Date.now() - 60 * 86400000).toISOString();
  fs.writeFileSync(ledgerPath, `${JSON.stringify({ v: 1, src: "t3", kind: "approve", actor: "dana", at: oldAt, proposedAt: null, proposalId: null })}\n`);

  // Ledger's firstAt is 60d ago: a window starting only 30d ago (i.e. after
  // the ledger already existed) is fully covered by it.
  const covered = runCLI(["locator-report", "--since=30d", "--format=json"], memoryPath, { FALCON_TEST_REVIEW_LEDGER_PATH: ledgerPath });
  assert.equal(covered.status, 0, covered.stderr);
  const coveredReport = JSON.parse(covered.stdout);
  assert.equal(coveredReport.ledger.coversPeriod, true);
  assert.equal(coveredReport.complete, true);

  // A window starting 90d ago reaches further back than the ledger's firstAt.
  const notCovered = runCLI(["locator-report", "--since=90d", "--format=json"], memoryPath, { FALCON_TEST_REVIEW_LEDGER_PATH: ledgerPath });
  assert.equal(notCovered.status, 0, notCovered.stderr);
  const notCoveredReport = JSON.parse(notCovered.stdout);
  assert.equal(notCoveredReport.ledger.coversPeriod, false);
});

test("ledger: a t3 row with proposedAt gives a real time-to-decision, not n/a", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  const ledgerPath = path.join(dir, "review_ledger.jsonl");
  const now = Date.now(); // one clock read, so the two times are exactly 5000 ms apart
  const at = new Date(now - 1000).toISOString();
  const proposedAt = new Date(now - 6000).toISOString();
  fs.writeFileSync(ledgerPath, `${JSON.stringify({ v: 1, src: "t3", kind: "approve", actor: "erin", at, proposedAt, proposalId: null })}\n`);

  const run = runCLI(["locator-report", "--format=json"], memoryPath, { FALCON_TEST_REVIEW_LEDGER_PATH: ledgerPath });
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  const erin = report.actors.find((a) => a.actor === "erin");
  assert.equal(erin.medianMs, 5000);
});

test("AC-8 race: --out detects the reports directory being swapped for a symlink mid-write and deletes the file", async (t) => {
  const dir = withTempDir(t);
  const memoryPath = path.join(dir, "locator_memory.json");
  await seedApprovedEntry(memoryPath, "cli-race", "alice");

  const reportsDir = path.join(root, "reports", "accountability");
  fs.mkdirSync(reportsDir, { recursive: true });
  const parked = `${reportsDir}.race-parked-${process.pid}`;
  const outsideTarget = path.join(dir, "race-target");
  fs.mkdirSync(outsideTarget);
  const filename = `accountability-race-${process.pid}.md`;

  const { spawn } = require("node:child_process");
  const child = spawn(process.execPath, [SCRIPT, "locator-report", `--out=${filename}`], {
    env: { ...process.env, FALCON_TEST_MODE: "1", FALCON_TEST_LOCATOR_MEMORY_PATH: memoryPath, FALCON_LOCATOR_SALT: TEST_SALT, FALCON_TEST_REVIEW_LEDGER_PATH: path.join(dir, "review_ledger.jsonl"), FALCON_TEST_RACE_DELAY_MS: "300" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });

  await new Promise((resolve) => setTimeout(resolve, 100));
  fs.renameSync(reportsDir, parked);
  fs.symlinkSync(outsideTarget, reportsDir);

  const exitCode = await new Promise((resolve) => child.on("exit", resolve));
  t.after(() => {
    fs.rmSync(reportsDir, { force: true });
    fs.renameSync(parked, reportsDir);
    // Belt and suspenders: this test's own write targets the real repo's
    // reports/accountability (parked aside and restored above), so if the
    // production unlink-on-mismatch step didn't win the race this run, don't
    // leave this run's artifact behind in the real, shared directory either.
    fs.rmSync(path.join(reportsDir, filename), { force: true });
  });

  assert.equal(exitCode, 1, stderr);
  assert.deepEqual(fs.readdirSync(outsideTarget), [], "the file must not survive through the swapped-in symlink");
  assert.equal(fs.existsSync(path.join(reportsDir, filename)), false, "the file must not survive in the real reports directory either");
});

test("AC-8: --out refuses a symlinked reports directory", (t) => {
  const dir = withTempDir(t);
  const reportsDir = path.join(root, "reports", "accountability");
  const parked = `${reportsDir}.parked-${process.pid}`;
  const target = path.join(dir, "real-dir");
  fs.mkdirSync(target);
  fs.mkdirSync(path.dirname(reportsDir), { recursive: true });
  const existed = fs.existsSync(reportsDir);
  if (existed) fs.renameSync(reportsDir, parked);
  t.after(() => {
    fs.rmSync(reportsDir, { force: true, recursive: true });
    if (existed) fs.renameSync(parked, reportsDir);
  });
  try {
    fs.symlinkSync(target, reportsDir);
  } catch (error) {
    if (error.code === "EPERM") return;
    throw error;
  }
  const run = runCLI(["locator-report", "--out=r.md"], path.join(dir, "locator_memory.json"));
  assert.equal(run.status, 2, run.stderr);
  assert.deepEqual(fs.readdirSync(target), [], "nothing is written through the symlink");
});

test("--group-by: unknown value exits 2, quarter adds periods", () => {
  const run = (value) => spawnSync(process.execPath, [SCRIPT, "locator-report", "--since=90d", "--format=json", `--group-by=${value}`], {
    encoding: "utf8",
    env: { ...process.env, FALCON_TEST_LOCATOR_MEMORY_PATH: path.join(temp(), "absent.json") },
  });
  assert.equal(run("week").status, 2);
  const ok = run("quarter");
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(JSON.parse(ok.stdout).periods.length >= 1);
});
