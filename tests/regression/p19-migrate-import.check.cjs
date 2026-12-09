"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { root, temp } = require("./helpers.cjs");

const { importSpecs, readInventory, ImportError } = require(
  path.join(root, "src/core/migrate/PlaywrightImport")
);

const FIXDIR = path.join(root, "tests/fixtures/migrate");
const IMPORT_CLI = path.join(root, "scripts/migrate/import.js");

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

test("M86-1: a sentinel fixture with a module-scope side effect leaves no sentinel file and its sha256 is unchanged", async (t) => {
  const sentinelFile = path.join(FIXDIR, "SENTINEL_EXECUTED");
  t.after(() => fs.rmSync(sentinelFile, { force: true }));
  assert.equal(fs.existsSync(sentinelFile), false, "precondition: sentinel must not already exist");
  const before = sha256(fs.readFileSync(path.join(FIXDIR, "sentinel.spec.ts")));

  const result = await importSpecs(["sentinel.spec.ts"], { root: FIXDIR });

  assert.equal(fs.existsSync(sentinelFile), false, "import must never execute the fixture's module-scope code");
  assert.equal(result.sources[0].sha256Before, before);
  assert.equal(result.sources[0].sha256After, before);
  assert.ok(result.warningCount > 0, "require()/writeFileSync must be classified unsupported, not silently dropped");
});

test("full-constructs fixture: every visited node is classified (none left unclassified)", async () => {
  const result = await importSpecs(["full-constructs.spec.ts"], { root: FIXDIR });
  assert.equal(result.warningCount, 0);
  const bad = result.inventory.filter((e) => !["supported", "mapped", "unsupported"].includes(e.class));
  assert.deepEqual(bad, []);
  assert.equal(result.plan.length, 1);
  const steps = result.plan[0].steps;
  assert.deepEqual(steps.map((s) => s.kind), ["goto", "action", "action", "action", "action", "expect", "expect", "expect", "expect"]);
});

test("warningCount equals the count of unsupported inventory entries", async () => {
  const result = await importSpecs(["unsupported.spec.ts"], { root: FIXDIR });
  const unsupported = result.inventory.filter((e) => e.class === "unsupported");
  assert.equal(result.warningCount, unsupported.length);
  assert.ok(result.warningCount > 0);
});

test("M86-2: strict mode exits 3 and writes no plan file when a construct is unsupported", (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, "plan.json");
  const r = spawnSync(process.execPath, [IMPORT_CLI, "unsupported.spec.ts", "--root", FIXDIR, "--out", out, "--mode", "strict"], {
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(r.status, 3);
  assert.equal(fs.existsSync(out), false);
});

test("warn mode (opt-in) exits 0 and still writes the plan with unsupported entries listed", (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, "plan.json");
  const r = spawnSync(process.execPath, [IMPORT_CLI, "unsupported.spec.ts", "--root", FIXDIR, "--out", out, "--mode", "warn"], {
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(r.status, 0);
  assert.ok(fs.existsSync(out));
  const doc = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.ok(doc.warningCount > 0);
});

test("IMP010: a syntax error exits 2 with file:line:col and writes nothing", (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, "plan.json");
  const r = spawnSync(process.execPath, [IMPORT_CLI, "syntax-error.spec.ts", "--root", FIXDIR, "--out", out], {
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /IMP010/);
  assert.match(r.stderr, /syntax-error\.spec\.ts:\d+:\d+/);
  assert.equal(fs.existsSync(out), false);
});

test("M86-3: a path escaping the root is rejected with IMP030", async () => {
  await assert.rejects(
    importSpecs(["../../etc/passwd"], { root: FIXDIR }),
    (e) => e instanceof ImportError && e.code === "IMP030"
  );
});

test("M86-3: an absolute path outside the root is rejected with IMP030", async () => {
  await assert.rejects(
    importSpecs(["/etc/passwd"], { root: FIXDIR }),
    (e) => e instanceof ImportError && e.code === "IMP030"
  );
});

test("M86-3: a symlinked file is rejected", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const link = path.join(dir, "evil.spec.ts");
  fs.symlinkSync(path.join(FIXDIR, "basic.spec.ts"), link);
  await assert.rejects(
    importSpecs(["evil.spec.ts"], { root: dir }),
    (e) => e instanceof ImportError && e.code === "IMP030"
  );
});

test("M86-3: a symlinked directory is rejected", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const linkDir = path.join(dir, "sub");
  fs.symlinkSync(FIXDIR, linkDir);
  await assert.rejects(
    importSpecs(["sub/basic.spec.ts"], { root: dir }),
    (e) => e instanceof ImportError && e.code === "IMP030"
  );
});

test("M86-3: a file over the size cap is rejected", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const big = path.join(dir, "big.spec.ts");
  fs.writeFileSync(big, "// ".repeat(8 * 1024 * 1024)); // ~24 MiB of comment text
  await assert.rejects(
    importSpecs(["big.spec.ts"], { root: dir }),
    (e) => e instanceof ImportError && e.code === "IMP030"
  );
});

test("M86-4: a planted fake secret in a literal never appears on stdout or stderr, and diagnostics use relative paths", (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, "plan.json");
  const r = spawnSync(process.execPath, [IMPORT_CLI, "secret.spec.ts", "--root", FIXDIR, "--out", out], {
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(r.status, 0);
  const secretNeedle = "canary-value-must-not-be-echoed";
  assert.doesNotMatch(r.stdout, new RegExp(secretNeedle));
  assert.doesNotMatch(r.stderr, new RegExp(secretNeedle));
  // The plan file itself legitimately carries the plan value (it is the
  // source of truth used by export); only the process's own stdio streams
  // must stay clean of raw source text.
  const doc = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.ok(JSON.stringify(doc).includes(secretNeedle));
  for (const entry of doc.inventory) assert.ok(!path.isAbsolute(entry.file), `inventory file path must be relative: ${entry.file}`);
});

test("IMP020: readInventory rejects an unknown schema version", (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "old.json");
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 999, plan: [] }));
  assert.throws(() => readInventory(file), (e) => e instanceof ImportError && e.code === "IMP020");
});

test("deterministic order: importing the same files twice in different argument order yields the same plan ids", async () => {
  const a = await importSpecs(["basic.spec.ts", "full-constructs.spec.ts"], { root: FIXDIR });
  const b = await importSpecs(["full-constructs.spec.ts", "basic.spec.ts"], { root: FIXDIR });
  assert.deepEqual(a.plan.map((t) => [t.id, t.name]), b.plan.map((t) => [t.id, t.name]));
});

test("too many files is rejected before any parsing happens", async () => {
  const many = Array.from({ length: 501 }, () => "basic.spec.ts");
  await assert.rejects(importSpecs(many, { root: FIXDIR }), (e) => e instanceof ImportError);
});

test("diagnostics never echo source text", (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const canary = "canary-value-must-not-be-echoed";
  fs.writeFileSync(path.join(dir, "leak.spec.ts"), [
    `import x from "${canary}";`,
    `const apiKey = "${canary}";`,
    'import { test } from "@playwright/test";',
    `test("t", async ({ page }) => { const k = "${canary}"; login("${canary}"); });`,
    `fn("${canary}");`,
  ].join("\n"));
  for (const mode of ["strict", "warn"]) {
    const out = path.join(dir, `${mode}.json`);
    const r = spawnSync(process.execPath, [IMPORT_CLI, "leak.spec.ts", "--root", dir, "--out", out, "--mode", mode], { encoding: "utf8" });
    const written = fs.existsSync(out) ? fs.readFileSync(out, "utf8") : "";
    assert.ok(!(r.stdout + r.stderr + written).includes(canary), mode);
    assert.match(r.stderr, /IMP001 (FirstStatement|VariableStatement)/);
  }
});
