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
    assert.match(r.stderr, /IMP001 (call that is not awaited|ExpressionStatement)/);
  }
});

const cli = (args) => spawnSync(process.execPath, [IMPORT_CLI, ...args], { encoding: "utf8" });
const GOOD = 'import { test } from "@playwright/test";\ntest("a", async ({ page }) => { await page.goto("/"); });\n';

test("CLI: --out can never overwrite an input, directly, through a symlink or through a hard link", async (t) => {
  const dir = fs.realpathSync(temp());
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spec = path.join(dir, "a.spec.ts");
  fs.writeFileSync(spec, GOOD);
  fs.symlinkSync(spec, path.join(dir, "link.json"));
  fs.linkSync(spec, path.join(dir, "hard.json"));
  for (const out of ["a.spec.ts", "link.json", "hard.json", "plan.txt"]) {
    const r = cli([spec, "--root", dir, "--out", path.join(dir, out)]);
    assert.notEqual(r.status, 0, `${out} must be refused`);
    assert.equal(fs.readFileSync(spec, "utf8"), GOOD, `${out}: the input must be untouched`);
  }
  assert.equal(cli([spec, "--root", dir, "--out", path.join(dir, "plan.json")]).status, 0);
});

test("CLI: inputs outside the root and symlinked entries are refused or reported before anything is parsed", async (t) => {
  const dir = fs.realpathSync(temp());
  const outside = fs.realpathSync(temp());
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(outside, "x.spec.ts"), GOOD);
  fs.mkdirSync(path.join(dir, "specs"));
  fs.writeFileSync(path.join(dir, "specs", "ok.spec.ts"), GOOD);
  fs.symlinkSync(path.join(outside, "x.spec.ts"), path.join(dir, "specs", "linked.spec.ts"));
  fs.symlinkSync(outside, path.join(dir, "specs", "linkdir"));
  const escape = cli([path.join(outside, "x.spec.ts"), "--root", dir, "--out", path.join(dir, "p.json")]);
  assert.equal(escape.status, 2);
  assert.match(escape.stderr, /IMP030/);
  const listed = cli([path.join(dir, "specs"), "--root", dir, "--out", path.join(dir, "p.json")]);
  assert.equal(listed.status, 0);
  assert.match(listed.stderr, /skipped symlink: specs\/linked\.spec\.ts/);
  assert.match(listed.stderr, /skipped symlink: specs\/linkdir/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "p.json"), "utf8")).plan.length, 1, "only the real file is imported");
});

test("CLI: file-count and depth bounds stop the listing before any file is read", async (t) => {
  const many = fs.realpathSync(temp());
  const deep = fs.realpathSync(temp());
  t.after(() => { fs.rmSync(many, { recursive: true, force: true }); fs.rmSync(deep, { recursive: true, force: true }); });
  for (let i = 0; i < 501; i++) fs.writeFileSync(path.join(many, `f${i}.ts`), "x");
  const tooMany = cli([many, "--root", many, "--out", path.join(many, "p.json")]);
  assert.equal(tooMany.status, 2);
  assert.match(tooMany.stderr, /too many files/);
  let d = deep;
  for (let i = 0; i < 40; i++) { d = path.join(d, "d"); fs.mkdirSync(d); }
  const tooDeep = cli([deep, "--root", deep, "--out", path.join(deep, "p.json")]);
  assert.equal(tooDeep.status, 2);
  assert.match(tooDeep.stderr, /too deep/);
});

test("CLI tests mode: keeps what is supported, lists the rest, and exits 3 when nothing imports", async (t) => {
  const dir = fs.realpathSync(temp());
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "mixed.spec.ts"), GOOD + 'test("b", async ({ page }) => { page.goto("/"); });\n');
  fs.writeFileSync(path.join(dir, "none.spec.ts"), 'import { test } from "@playwright/test";\ntest("c", async ({ page }) => { page.goto("/"); });\n');
  const mixed = cli([path.join(dir, "mixed.spec.ts"), "--root", dir, "--out", path.join(dir, "m.json"), "--mode", "tests"]);
  assert.equal(mixed.status, 0);
  assert.match(mixed.stderr, /not migrated: mixed\.spec\.ts:3 "b"/);
  assert.match(mixed.stdout, /1 imported, 1 not migrated/);
  const none = cli([path.join(dir, "none.spec.ts"), "--root", dir, "--out", path.join(dir, "n.json"), "--mode", "tests"]);
  assert.equal(none.status, 3);
  assert.ok(!fs.existsSync(path.join(dir, "n.json")));
});

test("--help on the migration commands prints usage, exits 0 and touches nothing; real failures keep exit 2", async (t) => {
  const dir = fs.realpathSync(temp());
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const script of ["import.js", "export.js", "compat-run.js"]) {
    const r = spawnSync(process.execPath, [path.join(root, "scripts/migrate", script), "--help"], { encoding: "utf8", cwd: dir });
    assert.equal(r.status, 0, script);
    assert.match(r.stdout, new RegExp(`^usage: ${script.replace(".", "\\.")}`), script);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(cli(["--bogus"]).status, 2);
});
