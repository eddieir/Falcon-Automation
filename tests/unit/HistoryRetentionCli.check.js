"use strict";

/**
 * tests/unit/HistoryRetentionCli.check.js — CLI-level proof for
 * scripts/history-retention.js (#90/#93 remaining gap): plan/apply/export/
 * verify subcommands, strict arg parsing, documented exit codes, no key
 * material or raw --root/--policy path in stdout/stderr, and cross-project
 * isolation between two disposable project roots.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

let failures = 0;
function check(label, fn) {
  try {
    fn();
    process.stdout.write(`ok - ${label}\n`);
  } catch (e) {
    failures++;
    process.stdout.write(`FAIL - ${label}: ${e.stack}\n`);
  }
}

const CLI = path.join(__dirname, "..", "..", "scripts", "history-retention.js");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-hrcli-"));

function run(args, env = {}) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    return { code: 0, stdout, stderr: "" };
  } catch (e) {
    return { code: e.status, stdout: e.stdout ? e.stdout.toString() : "", stderr: e.stderr ? e.stderr.toString() : "" };
  }
}

function freshProjectRoot(name) {
  const root = path.join(tmpDir, name);
  fs.mkdirSync(path.join(root, "run_history"), { recursive: true });
  return root;
}

function writeRecord(root, cls, id, fields = {}) {
  const dir = path.join(root, cls);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ id, timestamp: new Date().toISOString(), ...fields }));
}

function writePolicy(name, policy) {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, JSON.stringify(policy));
  return file;
}

function hmacKeyFile(name) {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, crypto.randomBytes(32), { mode: 0o600 });
  return file;
}

// --- usage / strict parsing ---------------------------------------------

check("usage: missing subcommand exits 2", () => {
  const r = run([]);
  assert.strictEqual(r.code, 2);
  assert.match(r.stderr, /Missing subcommand/);
});

check("usage: unknown subcommand exits 2", () => {
  const r = run(["bogus"]);
  assert.strictEqual(r.code, 2);
});

check("usage: unrecognised flag for a subcommand exits 2", () => {
  const root = freshProjectRoot("usage1");
  const policy = writePolicy("usage1-policy.json", { project: "p", classes: { run_history: { maxAgeDays: 1 } } });
  const r = run(["plan", `--root=${root}`, `--policy=${policy}`, "--bogus=1"]);
  assert.strictEqual(r.code, 2);
});

check("usage: duplicate flag exits 2", () => {
  const root = freshProjectRoot("usage2");
  const policy = writePolicy("usage2-policy.json", { project: "p", classes: { run_history: { maxAgeDays: 1 } } });
  const r = run(["plan", `--root=${root}`, `--root=${root}`, `--policy=${policy}`]);
  assert.strictEqual(r.code, 2);
});

check("usage: apply without --apply is refused with exit 2", () => {
  const root = freshProjectRoot("usage3");
  const policy = writePolicy("usage3-policy.json", { project: "p", classes: { run_history: { maxAgeDays: 1 } } });
  const r = run(["apply", `--root=${root}`, `--policy=${policy}`]);
  assert.strictEqual(r.code, 2);
  assert.match(r.stderr, /--apply/);
});

check("usage: plan with missing policy file exits 2, path not echoed", () => {
  const root = freshProjectRoot("usage4");
  const r = run(["plan", `--root=${root}`, `--policy=${path.join(tmpDir, "no-such-file.json")}`]);
  assert.strictEqual(r.code, 2);
  assert.ok(!r.stderr.includes(tmpDir));
});

// --- plan: dry-run, zero writes -------------------------------------------

check("plan: zero filesystem writes, reports deletions as JSON", () => {
  const root = freshProjectRoot("plan1");
  writeRecord(root, "run_history", "old", { timestamp: new Date(Date.now() - 400 * 86400000).toISOString(), project: "p1" });
  const before = fs.readdirSync(path.join(root, "run_history"));
  const policy = writePolicy("plan1-policy.json", { project: "p1", classes: { run_history: { maxAgeDays: 30 } } });
  const r = run(["plan", `--root=${root}`, `--policy=${policy}`]);
  assert.strictEqual(r.code, 0);
  const parsed = JSON.parse(r.stdout);
  assert.strictEqual(parsed.deletions.length, 1);
  assert.deepStrictEqual(fs.readdirSync(path.join(root, "run_history")), before);
  assert.ok(!r.stdout.includes(tmpDir));
});

// --- apply: requires explicit --apply, then writes -------------------------

check("apply: with --apply removes the expired record", () => {
  const root = freshProjectRoot("apply1");
  writeRecord(root, "run_history", "old", { timestamp: new Date(Date.now() - 400 * 86400000).toISOString(), project: "p1" });
  const policy = writePolicy("apply1-policy.json", { project: "p1", classes: { run_history: { maxAgeDays: 30 } } });
  const r = run(["apply", `--root=${root}`, `--policy=${policy}`, "--apply"]);
  assert.strictEqual(r.code, 0);
  assert.ok(!fs.existsSync(path.join(root, "run_history", "old.json")));
});

// --- export: requires FALCON_AUDIT_KEY_FILE, mode 0600 ---------------------

check("export: without FALCON_AUDIT_KEY_FILE exits 2", () => {
  const root = freshProjectRoot("exp1");
  const r = run(["export", `--root=${root}`, "--project=p1", `--out=${path.join(tmpDir, "exp1-out.json")}`], {
    FALCON_AUDIT_KEY_FILE: "",
  });
  assert.strictEqual(r.code, 2);
});

check("export: loose key file mode rejected, exits 2, no key bytes leaked", () => {
  const root = freshProjectRoot("exp2");
  writeRecord(root, "run_history", "r1", { project: "p1" });
  const keyFile = path.join(tmpDir, "loose.key");
  const keyBytes = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, keyBytes, { mode: 0o644 });
  const r = run(["export", `--root=${root}`, "--project=p1", `--out=${path.join(tmpDir, "exp2-out.json")}`], {
    FALCON_AUDIT_KEY_FILE: keyFile,
  });
  assert.strictEqual(r.code, 2);
  assert.ok(!r.stdout.includes(keyBytes.toString("hex")));
  assert.ok(!r.stderr.includes(keyBytes.toString("hex")));
});

check("export: succeeds with a valid key, prints only a summary (no key material/paths)", () => {
  const root = freshProjectRoot("exp3");
  writeRecord(root, "run_history", "r1", { project: "p1" });
  writeRecord(root, "run_history", "r2", { project: "p1" });
  const keyFile = hmacKeyFile("exp3.key");
  const keyBytes = fs.readFileSync(keyFile);
  const outFile = path.join(tmpDir, "exp3-out.json");
  const r = run(["export", `--root=${root}`, "--project=p1", `--out=${outFile}`], { FALCON_AUDIT_KEY_FILE: keyFile });
  assert.strictEqual(r.code, 0);
  assert.ok(fs.existsSync(outFile));
  assert.ok(!r.stdout.includes(keyBytes.toString("hex")));
  assert.ok(!r.stdout.includes(tmpDir));
  assert.ok(!r.stdout.includes(keyFile));
  const written = JSON.parse(fs.readFileSync(outFile, "utf8"));
  assert.strictEqual(written.records.length, 2);
  assert.strictEqual(written.signature.alg, "hmac-sha256");
});

// --- verify: exit 0 only when authentic ------------------------------------

check("verify: authentic export exits 0", () => {
  const root = freshProjectRoot("ver1");
  writeRecord(root, "run_history", "r1", { project: "p1" });
  const keyFile = hmacKeyFile("ver1.key");
  const outFile = path.join(tmpDir, "ver1-out.json");
  run(["export", `--root=${root}`, "--project=p1", `--out=${outFile}`], { FALCON_AUDIT_KEY_FILE: keyFile });
  const r = run(["verify", `--export=${outFile}`], { FALCON_AUDIT_KEY_FILE: keyFile });
  assert.strictEqual(r.code, 0);
  assert.match(r.stdout, /authentic/);
});

check("verify: tampered export exits nonzero (1)", () => {
  const root = freshProjectRoot("ver2");
  writeRecord(root, "run_history", "r1", { project: "p1" });
  const keyFile = hmacKeyFile("ver2.key");
  const outFile = path.join(tmpDir, "ver2-out.json");
  run(["export", `--root=${root}`, "--project=p1", `--out=${outFile}`], { FALCON_AUDIT_KEY_FILE: keyFile });
  const exportObj = JSON.parse(fs.readFileSync(outFile, "utf8"));
  exportObj.records[0].id = "tampered";
  fs.writeFileSync(outFile, JSON.stringify(exportObj));
  const r = run(["verify", `--export=${outFile}`], { FALCON_AUDIT_KEY_FILE: keyFile });
  assert.strictEqual(r.code, 1);
});

check("verify: wrong key exits nonzero (1)", () => {
  const root = freshProjectRoot("ver3");
  writeRecord(root, "run_history", "r1", { project: "p1" });
  const keyFile = hmacKeyFile("ver3.key");
  const wrongKey = hmacKeyFile("ver3-wrong.key");
  const outFile = path.join(tmpDir, "ver3-out.json");
  run(["export", `--root=${root}`, "--project=p1", `--out=${outFile}`], { FALCON_AUDIT_KEY_FILE: keyFile });
  const r = run(["verify", `--export=${outFile}`], { FALCON_AUDIT_KEY_FILE: wrongKey });
  assert.strictEqual(r.code, 1);
});

check("verify: missing key for a signed export exits nonzero (1)", () => {
  const root = freshProjectRoot("ver4");
  writeRecord(root, "run_history", "r1", { project: "p1" });
  const keyFile = hmacKeyFile("ver4.key");
  const outFile = path.join(tmpDir, "ver4-out.json");
  run(["export", `--root=${root}`, "--project=p1", `--out=${outFile}`], { FALCON_AUDIT_KEY_FILE: keyFile });
  const r = run(["verify", `--export=${outFile}`], { FALCON_AUDIT_KEY_FILE: "" });
  assert.strictEqual(r.code, 1);
});

check("verify: malformed export JSON exits nonzero (1)", () => {
  const outFile = path.join(tmpDir, "ver5-out.json");
  fs.writeFileSync(outFile, JSON.stringify({ schema: "falcon.audit-export", version: 1 }));
  const r = run(["verify", `--export=${outFile}`]);
  assert.strictEqual(r.code, 1);
});

check("verify: legacy unsigned export exits nonzero (1), not treated as authentic", () => {
  const root = freshProjectRoot("ver6");
  writeRecord(root, "run_history", "r1", { project: "p1" });
  const outFile = path.join(tmpDir, "ver6-out.json");
  // export without FALCON_AUDIT_KEY_FILE fails (export requires a key), so
  // build the legacy-unsigned shape directly via the same export path with
  // a key, then strip the signature to simulate a pre-#93 ledger export.
  const keyFile = hmacKeyFile("ver6.key");
  run(["export", `--root=${root}`, "--project=p1", `--out=${outFile}`], { FALCON_AUDIT_KEY_FILE: keyFile });
  const exportObj = JSON.parse(fs.readFileSync(outFile, "utf8"));
  exportObj.signature = null;
  fs.writeFileSync(outFile, JSON.stringify(exportObj));
  const r = run(["verify", `--export=${outFile}`]);
  assert.strictEqual(r.code, 1);
  assert.match(r.stdout + r.stderr, /unauthenticated-legacy|not authentic/);
});

check("verify: nonexistent export file exits 2 (usage), path not echoed", () => {
  const r = run(["verify", `--export=${path.join(tmpDir, "does-not-exist.json")}`]);
  assert.strictEqual(r.code, 2);
  assert.ok(!r.stderr.includes(tmpDir));
});

// --- cross-project isolation: two disposable projects ----------------------

check("cross-project isolation: exporting projectA never includes projectB's records or root path", () => {
  const rootA = freshProjectRoot("projA");
  const rootB = freshProjectRoot("projB");
  writeRecord(rootA, "run_history", "a1", { project: "projectA", secretMarkerA: "canary-A-only" });
  writeRecord(rootB, "run_history", "b1", { project: "projectB", secretMarkerB: "canary-B-only" });
  const keyFile = hmacKeyFile("isolation.key");
  const outA = path.join(tmpDir, "isolation-A.json");
  const outB = path.join(tmpDir, "isolation-B.json");
  const rA = run(["export", `--root=${rootA}`, "--project=projectA", `--out=${outA}`], { FALCON_AUDIT_KEY_FILE: keyFile });
  const rB = run(["export", `--root=${rootB}`, "--project=projectB", `--out=${outB}`], { FALCON_AUDIT_KEY_FILE: keyFile });
  assert.strictEqual(rA.code, 0);
  assert.strictEqual(rB.code, 0);
  const exportA = JSON.parse(fs.readFileSync(outA, "utf8"));
  const exportB = JSON.parse(fs.readFileSync(outB, "utf8"));
  assert.ok(exportA.records.some((r) => r.id === "a1"));
  assert.ok(!exportA.records.some((r) => r.id === "b1"));
  assert.ok(exportB.records.some((r) => r.id === "b1"));
  assert.ok(!exportB.records.some((r) => r.id === "a1"));
  assert.ok(!JSON.stringify(exportA).includes(rootB));
  assert.ok(!JSON.stringify(exportB).includes(rootA));
  assert.ok(!rA.stdout.includes(rootA) && !rA.stdout.includes(rootB));
  assert.ok(!rB.stdout.includes(rootA) && !rB.stdout.includes(rootB));
});

if (failures > 0) {
  process.stdout.write(`\n${failures} check(s) failed\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("\nall HistoryRetentionCli checks passed\n");
  process.exitCode = 0;
}
