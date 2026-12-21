"use strict";
/**
 * tests/regression/cli-actor.check.cjs
 *
 * T6 (F6): the CLI's real actor is `FALCON_ACTOR` (validated) or
 * `cli:<os-username>` — never a shared, unattributed `"cli"` token.
 *
 * Run directly: node --test tests/regression/cli-actor.check.cjs
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { root, temp } = require("./helpers.cjs");

const LocatorMemory = require(path.join(root, "src/core/locator/LocatorMemory.js"));
const LocatorIdentity = require(path.join(root, "src/core/locator/LocatorIdentity.js"));
const ElementSignature = require(path.join(root, "src/core/locator/ElementSignature.js"));
process.env.FALCON_TEST_MODE = "1";

const TEST_SALT = "cli-actor-test-salt";
const SCRIPT = path.join(root, "scripts/healing/review.js");

function runCLI(args, env) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, FALCON_TEST_MODE: "1", FALCON_LOCATOR_SALT: TEST_SALT, ...env }, encoding: "utf8", timeout: 10000 });
}

async function seed(dir, selector) {
  const memoryPath = path.join(dir, "locator_memory.json");
  const mem = new LocatorMemory({ memoryPath, env: { FALCON_LOCATOR_SALT: TEST_SALT } });
  const identity = LocatorIdentity.buildIdentity({ url: "https://example.com/x", action: "click", originalSelector: selector, env: {} }).identity;
  const signature = ElementSignature.capture({ tagName: "button", role: "button", attributes: { id: "n" }, ownText: "Save", structuralPath: ["body"] }, { salt: mem.salt });
  const candidate = mem.recordPendingCandidate(identity, { selector: `${selector}-fixed`, signature });
  await mem._queue;
  const key = LocatorIdentity.serialiseIdentity(identity);
  return { memoryPath, key, proposalId: candidate.pendingCandidate.proposalId };
}

// AC-6.3: an invalid FALCON_ACTOR exits 2 and writes nothing.
for (const [label, value] of [["too long", "x".repeat(129)], ["control chars", "a\u0001b"], ["reserved", "dashboard"], ["reserved, different case", " Dashboard "], ["cli: prefix", "cli:someone"]]) {
  test(`an invalid FALCON_ACTOR (${label}) exits 2 without acting`, async (t) => {
    const dir = temp();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { memoryPath, key, proposalId } = await seed(dir, "#inv1");
    const ledgerPath = path.join(dir, "review_ledger.jsonl");
    const result = runCLI(["locator-approve", key, proposalId], {
      FALCON_ACTOR: value,
      FALCON_TEST_LOCATOR_MEMORY_PATH: memoryPath,
      FALCON_TEST_REVIEW_LEDGER_PATH: ledgerPath,
    });
    assert.equal(result.status, 2, JSON.stringify(result));
    assert.ok(!fs.existsSync(ledgerPath), "no ledger row was written");
    const after = new LocatorMemory({ memoryPath, env: { FALCON_LOCATOR_SALT: TEST_SALT } });
    assert.ok(after.getEntry(key).pendingCandidate, "the candidate is still pending");
  });
}

// AC-6.1 / AC-6.2: two different FALCON_ACTORs are tracked (and capped)
// separately — neither writes the old shared "cli" actor.
test("two different FALCON_ACTOR values are recorded as distinct actors, never as \"cli\"", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = path.join(dir, "review_ledger.jsonl");

  const seed1 = await seed(dir, "#u1");
  const r1 = runCLI(["locator-approve", seed1.key, seed1.proposalId], {
    FALCON_ACTOR: "alice",
    FALCON_TEST_LOCATOR_MEMORY_PATH: seed1.memoryPath,
    FALCON_TEST_REVIEW_LEDGER_PATH: ledgerPath,
  });
  assert.equal(r1.status, 0, JSON.stringify(r1));

  const seed2 = await seed(dir, "#u2");
  const r2 = runCLI(["locator-approve", seed2.key, seed2.proposalId], {
    FALCON_ACTOR: "bob",
    FALCON_TEST_LOCATOR_MEMORY_PATH: seed2.memoryPath,
    FALCON_TEST_REVIEW_LEDGER_PATH: ledgerPath,
  });
  assert.equal(r2.status, 0, JSON.stringify(r2));

  const rows = fs.readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const actors = rows.map((r) => r.actor);
  assert.ok(actors.includes("alice") && actors.includes("bob"));
  assert.ok(!actors.includes("cli"), "no row is attributed to the old shared cli actor");

  const after1 = new LocatorMemory({ memoryPath: seed1.memoryPath, env: { FALCON_LOCATOR_SALT: TEST_SALT } });
  assert.equal(after1.getEntry(seed1.key).decisionHistory.at(-1).actor, "alice");
  const after2 = new LocatorMemory({ memoryPath: seed2.memoryPath, env: { FALCON_LOCATOR_SALT: TEST_SALT } });
  assert.equal(after2.getEntry(seed2.key).decisionHistory.at(-1).actor, "bob");
});

// A blank/unset FALCON_ACTOR falls back to "cli:<username>" — still
// per-operator, never the bare shared "cli" token.
test("an unset FALCON_ACTOR falls back to cli:<username>", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { memoryPath, key, proposalId } = await seed(dir, "#u3");
  const ledgerPath = path.join(dir, "review_ledger.jsonl");
  const env = { FALCON_TEST_LOCATOR_MEMORY_PATH: memoryPath, FALCON_TEST_REVIEW_LEDGER_PATH: ledgerPath, FALCON_ACTOR: "" };
  const result = runCLI(["locator-approve", key, proposalId], env);
  assert.equal(result.status, 0, JSON.stringify(result));
  const after = new LocatorMemory({ memoryPath, env: { FALCON_LOCATOR_SALT: TEST_SALT } });
  const actor = after.getEntry(key).decisionHistory.at(-1).actor;
  assert.equal(actor, `cli:${os.userInfo().username}`);
  assert.notEqual(actor, "cli");
});

// AC-6.1: the bulk-approval cap is per resolved actor, so two operators
// each get their own allowance instead of sharing one "cli" bucket.
test("AC-6.1: with a 1/60 cap, alice is limited after one approval but bob still gets his own", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = path.join(dir, "review_ledger.jsonl");
  const s1 = await seed(dir, "#c1");
  const s2 = await seed(dir, "#c2");
  const s3 = await seed(dir, "#c3");
  const base = { FALCON_TEST_LOCATOR_MEMORY_PATH: s1.memoryPath, FALCON_TEST_REVIEW_LEDGER_PATH: ledgerPath, FALCON_REVIEW_BULK_LIMIT: "1/60" };
  assert.equal(runCLI(["locator-approve", s1.key, s1.proposalId], { ...base, FALCON_ACTOR: "alice" }).status, 0);
  const second = runCLI(["locator-approve", s2.key, s2.proposalId], { ...base, FALCON_ACTOR: "alice" });
  assert.notEqual(second.status, 0, "alice's second approval inside the window is refused");
  const mem = new LocatorMemory({ memoryPath: s1.memoryPath, env: { FALCON_LOCATOR_SALT: TEST_SALT } });
  assert.equal(mem.getEntry(s2.key).trusted?.selector ?? null, null, "the refused approval wrote nothing");
  assert.equal(runCLI(["locator-approve", s3.key, s3.proposalId], { ...base, FALCON_ACTOR: "bob" }).status, 0, "bob has his own allowance");
});

// AC-6.2: the accountability report shows one row per real actor and no
// row for the retired shared "cli" actor.
test("AC-6.2: locator-report lists alice and bob separately and no bare cli actor", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = path.join(dir, "review_ledger.jsonl");
  const s1 = await seed(dir, "#r1");
  const base = { FALCON_TEST_LOCATOR_MEMORY_PATH: s1.memoryPath, FALCON_TEST_REVIEW_LEDGER_PATH: ledgerPath };
  assert.equal(runCLI(["locator-approve", s1.key, s1.proposalId], { ...base, FALCON_ACTOR: "alice" }).status, 0);
  const s2 = await seed(dir, "#r2");
  assert.equal(runCLI(["locator-approve", s2.key, s2.proposalId], { ...base, FALCON_ACTOR: "bob" }).status, 0);
  const report = runCLI(["locator-report", "--format=json"], base);
  assert.equal(report.status, 0, JSON.stringify(report));
  const text = report.stdout;
  assert.match(text, /"alice"/);
  assert.match(text, /"bob"/);
  assert.doesNotMatch(text, /"(actor|approver)"\s*:\s*"cli"/);
});
