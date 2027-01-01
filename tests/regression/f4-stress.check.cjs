"use strict";

// F4 stress: proves the batch runner itself fails closed on a non-zero
// exit, a disagreement between the 4 processes, and leftover residue, and
// only reports success when none of those happened. Uses small stub
// scripts standing in for the installed `preflight` bin so this runs fast
// and deterministically, without a real npm install.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { freshProjectDir, runBatch, residue, parseArgs } = require("../../scripts/release/f4-stress");

test("CLI: --batches over 1000 is rejected, never silently clamped or accepted", () => {
  const script = path.join(__dirname, "..", "..", "scripts", "release", "f4-stress.js");
  let threw = false;
  try {
    execFileSync("node", [script, "--batches=1001"], { encoding: "utf8" });
  } catch (err) {
    threw = true;
    assert.equal(err.status, 2);
    assert.match(err.stderr, /--batches must be an integer between 1 and 1000/);
  }
  assert.ok(threw, "batches=1001 must exit non-zero, never run");
});

function writeStub(dir, body) {
  const file = path.join(dir, "stub.js");
  fs.writeFileSync(file, body);
  return file;
}

test("parseArgs: default batches is 100, and --tarball/--sha512 must be paired", () => {
  assert.equal(parseArgs([]).batches, 100);
  assert.equal(parseArgs(["--batches=7"]).batches, 7);
  assert.throws(() => parseArgs(["--tarball=x"]), /must both be supplied/);
  assert.deepEqual(parseArgs(["--tarball=x", "--sha512=y"]).override, { tarball: "x", sha512: "y" });
});

test("residue: flags data/ and .preflight-*/.falcon-preflight-* leftovers, ignores everything else", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-f4-residue-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(residue(dir), []);
  fs.mkdirSync(path.join(dir, "data"));
  fs.mkdirSync(path.join(dir, ".preflight-abc"));
  fs.mkdirSync(path.join(dir, ".falcon-preflight-xyz"));
  fs.mkdirSync(path.join(dir, "node_modules"));
  assert.deepEqual(residue(dir).sort(), ["data", ".falcon-preflight-xyz", ".preflight-abc"].sort());
});

test("runBatch: PASS when all 4 processes exit 0, agree, and leave no residue", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-f4-batch-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const bin = writeStub(scratch, "process.stdout.write('ok\\n'); process.exit(0);");
  const dir = await freshProjectDir(scratch, "batch", scratch);
  const result = await runBatch(bin, dir);
  assert.equal(result.ok, true);
});

test("runBatch: FAIL when any of the 4 processes exits non-zero, and kills the rest", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-f4-batch-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const bin = writeStub(
    scratch,
    // Deterministic but still mixed: exactly one of the 4 processes wins an
    // exclusive mkdir in the shared cwd and exits 1, the rest lose it and
    // exit 0 — never the flaky Math.random() coin flip this replaced.
    "const fs=require('fs'); try { fs.mkdirSync('.race-marker'); process.exitCode = 1; } catch { process.exitCode = 0; }",
  );
  const dir = await freshProjectDir(scratch, "batch", scratch);
  const result = await runBatch(bin, dir);
  assert.equal(result.ok, false);
  assert.match(result.detail, /exit codes:/);
});

test("runBatch: FAIL when the 4 processes disagree on stdout", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-f4-batch-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const bin = writeStub(scratch, "process.stdout.write(String(process.pid)); process.exit(0);");
  const dir = await freshProjectDir(scratch, "batch", scratch);
  const result = await runBatch(bin, dir);
  assert.equal(result.ok, false);
  assert.match(result.detail, /disagreed/);
});

test("runBatch: FAIL when the processes leave data/ residue behind", async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-f4-batch-"));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  const bin = writeStub(
    scratch,
    "const fs=require('fs'); try{fs.mkdirSync('data');}catch{} process.stdout.write('ok\\n'); process.exit(0);",
  );
  const dir = await freshProjectDir(scratch, "batch", scratch);
  const result = await runBatch(bin, dir);
  assert.equal(result.ok, false);
  assert.match(result.detail, /residue/);
});
