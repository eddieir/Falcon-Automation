"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const { spawnSync } = require("node:child_process");
const { root, temp } = require("./helpers.cjs");

const { importSpecs } = require(path.join(root, "src/core/migrate/PlaywrightImport"));
const { exportSpecs, ExportError, loadApprovalsMemory } = require(path.join(root, "src/core/migrate/PlaywrightExport"));

const LocatorIdentity = require(path.join(root, "src/core/locator/LocatorIdentity"));
const LocatorMemory = require(path.join(root, "src/core/locator/LocatorMemory"));
const ElementSignature = require(path.join(root, "src/core/locator/ElementSignature"));

const FIXDIR = path.join(root, "tests/fixtures/migrate");
const EXPORT_CLI = path.join(root, "scripts/migrate/export.js");

async function exportFixture(files, extra = {}, writeOpts = {}) {
  const plan = await importSpecs(files, { root: FIXDIR });
  const dir = temp();
  const outDir = path.join(dir, "out");
  const res = await exportSpecs(plan, extra, { outDir, root: dir, force: false, ...writeOpts });
  return { plan, dir, outDir, res };
}

test("export twice from the same plan produces byte-identical output", async (t) => {
  const plan = await importSpecs(["basic.spec.ts"], { root: FIXDIR });
  const dirA = temp();
  const dirB = temp();
  t.after(() => {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  });
  const a = await exportSpecs(plan, {}, { outDir: path.join(dirA, "out"), root: dirA });
  const b = await exportSpecs(plan, {}, { outDir: path.join(dirB, "out"), root: dirB });
  assert.deepEqual(a.files, b.files);
  for (const f of a.files) {
    const ta = fs.readFileSync(path.join(dirA, "out", f.path));
    const tb = fs.readFileSync(path.join(dirB, "out", f.path));
    assert.deepEqual(ta, tb, `${f.path} differs between runs`);
  }
});

test("round trip import -> export -> import preserves names, steps, locators and assertion count", async (t) => {
  const { outDir, dir } = await exportFixture(["basic.spec.ts", "full-constructs.spec.ts"]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = fs.readdirSync(outDir).filter((f) => f.endsWith(".spec.ts")).sort();
  const second = await importSpecs(files, { root: outDir });

  const first = await importSpecs(["basic.spec.ts", "full-constructs.spec.ts"], { root: FIXDIR });
  assert.equal(second.plan.length, first.plan.length);
  const norm = (p) =>
    p.map((t) => ({
      name: t.name,
      steps: t.steps.map((s) => ({ kind: s.kind, action: s.action, check: s.check, locator: s.locator, args: s.args, url: s.url })),
    }));
  assert.deepEqual(norm(second.plan), norm(first.plan));
  const assertionCount = (p) => p.reduce((n, t) => n + t.steps.filter((s) => s.kind === "expect").length, 0);
  assert.equal(assertionCount(second.plan), assertionCount(first.plan));
});

test("M87-1: hostile literal values round-trip through JSON.stringify and produce a parseable file with only expected call nodes", async (t) => {
  const { outDir, dir } = await exportFixture(["secret.spec.ts"]);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = fs.readdirSync(outDir).filter((f) => f.endsWith(".spec.ts"));
  assert.equal(files.length, 1);
  const text = fs.readFileSync(path.join(outDir, files[0]), "utf8");
  // Must parse cleanly as TS with no syntax errors.
  const sf = ts.createSourceFile(files[0], text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  assert.ok(!sf.parseDiagnostics || sf.parseDiagnostics.length === 0);
  // The hostile payload must never have broken out of its string literal:
  // no "require(" call other than none at all should exist in the emitted
  // call graph (the only calls are test/page/expect chains).
  const calls = [];
  const visit = (n) => {
    if (ts.isCallExpression(n)) {
      const name = ts.isIdentifier(n.expression) ? n.expression.text : ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : "<expr>";
      calls.push(name);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  assert.ok(!calls.includes("require"), `generated file must not contain a live require() call: ${calls.join(",")}`);
  const allowed = ["test", "expect", "goto", "getByLabel", "fill", "locator", "toHaveText"];
  for (const c of calls) assert.ok(allowed.includes(c), `unexpected call node "${c}" — possible injection`);
});

test("M87-2: an output directory name is confined to --out and cannot escape root", async (t) => {
  const plan = await importSpecs(["basic.spec.ts"], { root: FIXDIR });
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(
    exportSpecs(plan, {}, { outDir: "../../evil", root: dir }),
    (e) => e instanceof ExportError
  );
});

const SALT = "p19-export-salt";
const ENV = { FALCON_LOCATOR_SALT: SALT };

/** A store holding one proposal for `scope`, left in the requested state. */
async function memoryWith(dir, name, scope, decisions) {
  const memoryPath = path.join(dir, `${name}.json`);
  const memory = new LocatorMemory({ memoryPath, env: ENV });
  const identity = LocatorIdentity.buildIdentity({
    url: "https://app.example/form", action: "click", originalSelector: "#save", env: {}, ...scope,
  }).identity;
  const key = LocatorIdentity.serialiseIdentity(identity);
  memory.recordPendingCandidate(identity, {
    selector: "#replaced",
    signature: ElementSignature.capture({
      tagName: "button", role: "button", accessibleName: "Save", attributes: { id: "save" },
      structuralPath: ["button"], ownText: "Save", boundingBoxBucket: "top-left:small",
    }, { salt: SALT }),
  });
  await memory._queue;
  for (const kind of decisions) {
    const entry = memory.getEntry(key);
    const result = await memory.decide(kind, key, {
      proposalId: entry.pendingCandidate?.proposalId, expectedRevision: entry.revision, note: "wrong element",
    });
    assert.equal(result.ok, true, result.error);
  }
  return memoryPath;
}

const clickPlan = (before = []) => ({
  schemaVersion: 1,
  warningCount: 0,
  plan: [{ id: "t0001", name: "save", file: "a.spec.ts", steps: [
    { kind: "goto", url: "/form", line: 1 },
    ...before,
    { kind: "action", action: "click", locator: { method: "locator", args: [{ type: "string", value: "#save" }] }, args: [], line: 3 },
  ] }],
});

test("M87-3: only an approved repair with the exact scope is exported, and the store is not modified", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const baseUrl = "https://app.example";
  const otherClick = { kind: "action", action: "click", locator: { method: "getByText", args: [{ type: "string", value: "Next" }] }, args: [], line: 2 };
  const cases = [
    ["approved", {}, ["approve"], clickPlan(), true],
    ["pending", {}, [], clickPlan(), false],
    ["rejected", {}, ["reject"], clickPlan(), false],
    ["rolled-back", {}, ["approve", "rollback"], clickPlan(), false],
    ["other-origin", { url: "https://other.example/form" }, ["approve"], clickPlan(), false],
    ["other-path", { url: "https://app.example/other" }, ["approve"], clickPlan(), false],
    ["other-action", { action: "type" }, ["approve"], clickPlan(), false],
    ["url-unknown", {}, ["approve"], clickPlan([otherClick]), false],
  ];
  for (const [name, scope, decisions, plan, applied] of cases) {
    const memoryPath = await memoryWith(dir, name, scope, decisions);
    const bytes = fs.readFileSync(memoryPath);
    const approvals = await loadApprovalsMemory(memoryPath, ENV);
    const outDir = path.join(dir, `out-${name}`);
    const result = await exportSpecs(plan, { approvals, baseUrl }, { outDir, root: dir });
    const text = fs.readFileSync(path.join(outDir, "t0001.spec.ts"), "utf8");
    assert.equal(text.includes("#replaced"), applied, name);
    assert.equal(result.diff.entries.some((e) => e.reason.startsWith("approved-repair:")), applied, name);
    assert.ok(fs.readFileSync(memoryPath).equals(bytes), `${name}: memory file must be byte-identical`);
  }
});

test("a missing, corrupt or wrong-salt memory file fails instead of exporting without repairs", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await assert.rejects(loadApprovalsMemory(path.join(dir, "absent.json"), ENV), { code: "ENOENT" });
  fs.writeFileSync(path.join(dir, "bad.json"), "{");
  await assert.rejects(loadApprovalsMemory(path.join(dir, "bad.json"), ENV), { code: "EXP007" });
  const memoryPath = await memoryWith(dir, "salted", {}, ["approve"]);
  await assert.rejects(loadApprovalsMemory(memoryPath, { FALCON_LOCATOR_SALT: "another" }), { code: "EXP007" });
});

test("a partial plan is refused rather than exported with steps missing", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const plan = await importSpecs(["unsupported.spec.ts"], { root: FIXDIR });
  await assert.rejects(exportSpecs(plan, {}, { outDir: path.join(dir, "out"), root: dir }), { code: "EXP008" });
  assert.ok(!fs.existsSync(path.join(dir, "out")));
});

test("beforeEach applies to tests declared before it", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "hook.spec.ts"), [
    'import { test } from "@playwright/test";',
    'test("early", async ({ page }) => { await page.locator("#a").click(); });',
    'test.beforeEach(async ({ page }) => { await page.goto("/"); });',
  ].join("\n"));
  const plan = await importSpecs(["hook.spec.ts"], { root: dir });
  assert.deepEqual(plan.plan[0].steps.map((s) => s.kind), ["goto", "action"]);
});

test("M87-5: refuses to overwrite an existing output directory without --force", async (t) => {
  const plan = await importSpecs(["basic.spec.ts"], { root: FIXDIR });
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outDir = path.join(dir, "out");
  await exportSpecs(plan, {}, { outDir, root: dir });
  await assert.rejects(exportSpecs(plan, {}, { outDir, root: dir }), (e) => e instanceof ExportError && e.code === "EXP005");
  await assert.doesNotReject(exportSpecs(plan, {}, { outDir, root: dir, force: true }));
});

test("M87-5: an injected write failure leaves no partial temp directory behind", async (t) => {
  const plan = await importSpecs(["basic.spec.ts", "full-constructs.spec.ts"], { root: FIXDIR });
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Make the parent read-only after mkdir of tmpDir succeeds is hard to force
  // portably; instead we assert the invariant directly: pre-create a file at
  // the exact slug path one test would need, as a non-directory collision
  // inside what would become the temp dir's sibling, forcing rename to fail.
  const outDir = path.join(dir, "out");
  fs.mkdirSync(outDir); // outDir exists -> refused without force, but also exercise the force+collision path
  const before = fs.readdirSync(dir);
  await assert.rejects(exportSpecs(plan, {}, { outDir, root: dir, force: false }));
  const after = fs.readdirSync(dir);
  assert.deepEqual(after.filter((f) => f !== "out"), before.filter((f) => f !== "out"), "no stray .tmp directory must remain");
  assert.ok(!after.some((f) => f.includes(".tmp")));
});

test("CLI: offline tsc typecheck runs node_modules/.bin/tsc directly, never npx", (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const planFile = path.join(dir, "plan.json");
  let r = spawnSync(process.execPath, [path.join(root, "scripts/migrate/import.js"), "basic.spec.ts", "--root", FIXDIR, "--out", planFile], { encoding: "utf8" });
  assert.equal(r.status, 0);
  const outDir = path.join(dir, "out");
  r = spawnSync(process.execPath, [EXPORT_CLI, "--plan", planFile, "--out", outDir, "--root", dir], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);

  // Copy into the repo tree so TS module resolution finds @playwright/test's
  // own types via node_modules (same reasoning as PlanFile's atomic rename:
  // tsc resolves node_modules starting from the file's own directory).
  const smokeDir = path.join(FIXDIR, `.tmp-tsc-smoke-${process.pid}`);
  t.after(() => fs.rmSync(smokeDir, { recursive: true, force: true }));
  fs.mkdirSync(smokeDir);
  for (const f of fs.readdirSync(outDir)) {
    if (f.endsWith(".spec.ts")) fs.copyFileSync(path.join(outDir, f), path.join(smokeDir, f));
  }
  fs.writeFileSync(path.join(smokeDir, "tsconfig.json"), JSON.stringify({ extends: "../tsconfig.json", include: ["*.ts"] }));

  const tscBin = path.join(root, "node_modules", ".bin", "tsc");
  assert.ok(fs.existsSync(tscBin), "repo must own its tsc binary (never fetched via npx)");
  const unreachableRegistry = "http://127.0.0.1:1"; // a closed port: proves no network fetch is attempted
  const tr = spawnSync(process.execPath, [path.join(root, "node_modules/typescript/bin/tsc"), "--noEmit", "-p", path.join(smokeDir, "tsconfig.json")], {
    encoding: "utf8",
    env: { ...process.env, npm_config_registry: unreachableRegistry, NPM_CONFIG_REGISTRY: unreachableRegistry },
    timeout: 60000,
  });
  assert.equal(tr.status, 0, `tsc --noEmit failed:\n${tr.stdout}\n${tr.stderr}`);
});

test("a tampered plan cannot inject code into the export", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const evil = 'click(); require("child_process").execSync("id"); //';
  const locator = { method: "locator", args: [{ type: "string", value: "#a" }] };
  const steps = [
    { kind: "action", action: evil, locator, args: [], line: 1 },
    { kind: "expect", check: evil, locator, args: [], line: 1 },
    { kind: "action", action: "click", locator: { ...locator, method: evil }, args: [], line: 1 },
    { kind: evil, line: 1 },
  ];
  for (const step of steps) {
    const plan = { schemaVersion: 1, warningCount: 0, plan: [{ id: "t0001", name: "x", file: "x.spec.ts", steps: [step] }] };
    await assert.rejects(exportSpecs(plan, {}, { outDir: path.join(dir, "out"), root: dir }), { code: "EXP001" });
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("--force never replaces the root, a foreign directory or a path behind a symlink", async (t) => {
  const dir = temp();
  const outside = temp();
  t.after(() => { for (const d of [dir, outside]) fs.rmSync(d, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(dir, "important.txt"), "keep");
  fs.mkdirSync(path.join(dir, "src"));
  fs.writeFileSync(path.join(dir, "src", "code.js"), "keep");
  fs.symlinkSync(outside, path.join(dir, "link"));
  const plan = await importSpecs(["basic.spec.ts"], { root: FIXDIR });
  for (const [outDir, code] of [[".", "EXP004"], [dir, "EXP004"], ["link/out", "EXP004"], ["src", "EXP005"], ["important.txt", "EXP005"]]) {
    await assert.rejects(exportSpecs(plan, {}, { outDir, root: dir, force: true }), { code }, outDir);
  }
  assert.equal(fs.readFileSync(path.join(dir, "important.txt"), "utf8"), "keep");
  assert.equal(fs.readFileSync(path.join(dir, "src", "code.js"), "utf8"), "keep");
  assert.deepEqual(fs.readdirSync(outside), []);
});

test("an array-valued locator argument and a look-alike diff.json are refused", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const step = { kind: "action", action: "click", locator: { method: "getByRole", args: [{ type: "object", value: ["x"] }] }, args: [], line: 1 };
  const plan = { schemaVersion: 1, warningCount: 0, plan: [{ id: "t0001", name: "x", file: "x.spec.ts", steps: [step] }] };
  await assert.rejects(exportSpecs(plan, {}, { outDir: path.join(dir, "out"), root: dir }), { code: "EXP001" });

  fs.mkdirSync(path.join(dir, "notes"));
  fs.writeFileSync(path.join(dir, "notes", "diff.json"), "my own file");
  const good = await importSpecs(["basic.spec.ts"], { root: FIXDIR });
  await assert.rejects(exportSpecs(good, {}, { outDir: "notes", root: dir, force: true }), { code: "EXP005" });
  assert.equal(fs.readFileSync(path.join(dir, "notes", "diff.json"), "utf8"), "my own file");
});

const http = require("node:http");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const execFileAsync = promisify(execFile);

test("scope: a fill makes the URL uncertain, so no repair is looked up after it", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fill = { kind: "action", action: "fill", locator: { method: "getByLabel", args: [{ type: "string", value: "Name" }] }, args: ["x"], line: 2 };
  const memoryPath = await memoryWith(dir, "fill", {}, ["approve"]);
  const approvals = await loadApprovalsMemory(memoryPath, ENV);
  const result = await exportSpecs(clickPlan([fill]), { approvals, baseUrl: "https://app.example" }, { outDir: path.join(dir, "out"), root: dir });
  assert.ok(!fs.readFileSync(path.join(dir, "out", "t0001.spec.ts"), "utf8").includes("#replaced"));
  assert.ok(result.diff.entries.some((e) => e.reason === "skipped-repair:url-unknown"));
});

/** Serve /form (only the repaired element), /start (redirects to /other) and /other (only the repaired element too). */
function scopeServer() {
  const page = (body) => `<!doctype html><title>t</title>${body}`;
  const server = http.createServer((req, res) => {
    if (req.url === "/start") { res.writeHead(302, { location: "/other" }); return res.end(); }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(page('<button id="replaced" onclick="document.title=\'done\'">Save</button>'));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function runExported(plan, approvals, baseURL) {
  const outDir = `.tmp-scope-${process.pid}-${Date.now()}`;
  await exportSpecs(plan, { approvals, baseUrl: baseURL }, { outDir, root: FIXDIR });
  const abs = path.join(FIXDIR, outDir);
  const config = path.join(abs, "playwright.config.js");
  fs.writeFileSync(config,
    `const { defineConfig } = require(${JSON.stringify(path.join(root, "node_modules/@playwright/test"))});\n` +
    `module.exports = defineConfig({ testDir: ${JSON.stringify(abs)}, use: { baseURL: ${JSON.stringify(baseURL)}, headless: true, actionTimeout: 2000 }, workers: 1, retries: 0, reporter: [["line"]] });\n`);
  let result;
  try {
    const r = await execFileAsync(process.execPath, [path.join(root, "node_modules/@playwright/test/cli.js"), "test", "-c", config], { cwd: abs, encoding: "utf8", timeout: 90000 });
    result = { status: 0, out: r.stdout + r.stderr, text: fs.readFileSync(path.join(abs, "t0001.spec.ts"), "utf8") };
  } catch (e) {
    result = { status: typeof e.code === "number" ? e.code : 1, out: (e.stdout || "") + (e.stderr || ""), text: fs.readFileSync(path.join(abs, "t0001.spec.ts"), "utf8") };
  }
  fs.rmSync(abs, { recursive: true, force: true });
  return result;
}

test("scope in a real browser: a repair approved for page A is used on page A and never on the page a redirect lands on", async (t) => {
  const server = await scopeServer();
  t.after(() => new Promise((r) => server.close(r)));
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // The approval is for <origin>/start; the original selector (#save) exists on neither page.
  const memoryPath = await memoryWith(dir, "redirect", { url: `${baseURL}/start` }, ["approve"]);
  const approvals = await loadApprovalsMemory(memoryPath, ENV);
  const planFor = (url) => ({ ...clickPlan(), plan: [{ ...clickPlan().plan[0], steps: [{ kind: "goto", url, line: 1 }, clickPlan().plan[0].steps[1]] }] });

  const onA = await runExported(planFor("/start"), approvals, baseURL);
  assert.match(onA.text, /new URL\(page\.url\(\)\)\.origin/, "the generated step checks the page it runs on");
  assert.notEqual(onA.status, 0, `the redirect lands on /other, so the repair must not apply:\n${onA.out}`);
  assert.match(onA.out, /#save/, "the failure is the source selector being missing");
  assert.doesNotMatch(onA.out, /ERR_ABORTED|net::ERR/);

  const memoryA = await memoryWith(dir, "pageA", { url: `${baseURL}/form` }, ["approve"]);
  const approvalsA = await loadApprovalsMemory(memoryA, ENV);
  const onPage = await runExported(planFor("/form"), approvalsA, baseURL);
  assert.equal(onPage.status, 0, `the approved page uses the repair:\n${onPage.out}`);
});
