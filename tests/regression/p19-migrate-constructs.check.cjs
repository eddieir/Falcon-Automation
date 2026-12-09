"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { root, temp } = require("./helpers.cjs");
const { compatRun } = require(path.join(root, "scripts/migrate/compat-run.js"));
const { importSpecs } = require(path.join(root, "src/core/migrate/PlaywrightImport"));
const { exportSpecs, ExportError } = require(path.join(root, "src/core/migrate/PlaywrightExport"));
const Shapes = require(path.join(root, "src/core/migrate/PlanShapes"));

const FIXTURE = path.join(root, "tests/fixtures/migrate/public-fixture");
const HEAD = 'import { expect, test } from "@playwright/test";\n';

function specIn(dir, name, body) {
  fs.writeFileSync(path.join(dir, name), HEAD + body);
  return name;
}

const SUPPORTED = `
const ITEMS = "/items";
const TITLE = "Items";
test.describe.parallel("constructs", () => {
  test("constants, regex, chain, level, negation, timeout, count and title", async ({ page }) => {
    const part = "Item";
    const label = \`Add \${part}\`;
    await page.goto(ITEMS);
    await expect(page.getByRole("heading", { name: TITLE, level: 1 })).toBeVisible();
    await expect(page.getByRole("button", { name: /^add item$/i })).toBeVisible({ timeout: 2000 });
    await expect(page.locator("body").getByText("Create and manage")).toBeVisible();
    await expect(page.getByRole("button", { name: label })).toHaveCount(1);
    await expect(page.getByText("Nothing here")).not.toBeVisible();
    await expect(page).toHaveTitle(/items/i);
  });
});
`;

test("supported constructs: import, export, typecheck, round trip, local run, and a negated expectation fails", async () => {
  const dir = temp();
  const file = specIn(dir, "constructs.spec.ts", SUPPORTED);
  const sha = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, file))).digest("hex");
  const manifest = path.join(temp(), "m.json");
  fs.writeFileSync(manifest, JSON.stringify([{ id: "C01", repo: "local/fixture", commit: "0".repeat(40), licence: "n/a", path: file, file, sha256: sha }]));
  const report = await compatRun({ manifestPath: manifest, dir, fixtureDir: FIXTURE });
  const e = report.files[0];
  assert.equal(e.strict.imported, true, JSON.stringify(e.strict.unsupported));
  assert.equal(e.testsImported.length, 1);
  assert.deepEqual([e.typecheck, e.roundTrip, e.localRunPassed, e.mutationFails, e.sourceUnchanged], [true, true, true, true, true], JSON.stringify(e.mutationRun));
});

test("a test using something that is not statically known is left out, never half-imported", async () => {
  const dir = temp();
  const cases = {
    "date.spec.ts": 'test("a", async ({ page }) => { const n = Date.now(); await page.goto("/"); await page.getByLabel("x").fill(`v${n}`); });',
    "let.spec.ts": 'test("b", async ({ page }) => { let u = "/"; await page.goto(u); });',
    "unknown.spec.ts": 'test("c", async ({ page }) => { await page.goto(missing); });',
    "first.spec.ts": 'test("d", async ({ page }) => { await page.getByText("x").first().click(); });',
    "badflags.spec.ts": 'test("e", async ({ page }) => { await expect(page).toHaveURL(/a/gg); });',
    "doublenot.spec.ts": 'test("f", async ({ page }) => { await expect(page.getByText("x")).not.not.toBeVisible(); });',
    "options.spec.ts": 'test("g", async ({ page }) => { await expect(page.getByText("x")).toBeVisible({ timeout: 1, extra: 2 }); });',
    "mixed.spec.ts": 'test("ok", async ({ page }) => { await page.goto("/"); });\ntest("bad", async ({ page }) => { await page.goto(`/${Date.now()}`); });',
  };
  for (const [name, body] of Object.entries(cases)) specIn(dir, name, body);
  const r = await importSpecs(Object.keys(cases).sort(), { root: dir, granularity: "test" });
  assert.deepEqual(r.plan.map((t) => t.name), ["ok"]);
  assert.deepEqual(r.omitted.map((o) => o.name).sort(), ["a", "b", "bad", "c", "d", "e", "f", "g"]);
});

test("a constant is only a literal: values from a call, a let or another scope do not leak", async () => {
  const dir = temp();
  specIn(dir, "scope.spec.ts", [
    'const A = "/a";',
    'test.describe("d", () => {',
    '  const B = "/b";',
    '  test("one", async ({ page }) => { const C = "/c"; await page.goto(A); await page.goto(B); await page.goto(C); });',
    '  test("two", async ({ page }) => { await page.goto(C); });',
    '});',
  ].join("\n"));
  const r = await importSpecs(["scope.spec.ts"], { root: dir, granularity: "test" });
  assert.deepEqual(r.plan[0].steps.map((s) => s.url), ["/a", "/b", "/c"]);
  assert.deepEqual(r.omitted.map((o) => o.name), ["d › two"]);
});

test("export refuses a hand-edited plan that smuggles code through a regex, flags, numbers, targets or chains", async () => {
  const base = { schemaVersion: 1 };
  const loc = (extra = {}) => ({ method: "getByText", args: [{ type: "string", value: "x" }], ...extra });
  const bad = [
    { kind: "expect", target: "page", check: "toHaveURL", args: [{ pattern: "a/;process.exit();//", flags: "" }] },
    { kind: "expect", target: "page", check: "toHaveURL", args: [{ pattern: "a", flags: "gg" }] },
    { kind: "expect", target: "page", check: "toHaveURL", args: [{ pattern: "a", flags: "x" }] },
    { kind: "expect", target: "page", check: "toHaveURL", args: [{ pattern: "a\nb", flags: "" }] },
    { kind: "expect", target: "page", check: "toHaveURL", args: [{ pattern: "(", flags: "" }] },
    { kind: "expect", target: "page", check: "toHaveTitle", args: [5] },
    { kind: "expect", locator: loc(), check: "toHaveCount", args: [-1] },
    { kind: "expect", locator: loc(), check: "toHaveCount", args: [1.5] },
    { kind: "expect", locator: loc(), check: "toBeVisible", args: [], options: { timeout: 1e9 } },
    { kind: "expect", locator: loc(), check: "toBeVisible", args: [], options: { timeout: 5, retries: 1 } },
    { kind: "expect", locator: loc(), check: "toBeVisible", args: [], negate: "yes" },
    { kind: "expect", locator: loc(), target: "page", check: "toHaveURL", args: ["x"] },
    { kind: "expect", check: "toHaveURL", args: ["x"] },
    { kind: "expect", locator: loc({ chain: [loc(), loc(), loc(), loc(), loc()] }), check: "toBeVisible", args: [] },
    { kind: "expect", locator: loc({ chain: [{ method: "first", args: [] }] }), check: "toBeVisible", args: [] },
    { kind: "expect", locator: { method: "getByRole", args: [{ type: "string", value: "button" }, { type: "object", value: { level: -1 } }] }, check: "toBeVisible", args: [] },
    { kind: "expect", locator: { method: "getByRole", args: [{ type: "string", value: "button" }, { type: "object", value: { name: { pattern: "a/b", flags: "" } } }] }, check: "toBeVisible", args: [] },
    { kind: "action", action: "evaluate", locator: loc(), args: [] },
  ];
  for (const step of bad) {
    const plan = { ...base, plan: [{ id: "t0001", name: "n", file: "a.spec.ts", steps: [{ kind: "goto", url: "/", line: 1 }, step] }] };
    assert.equal(Shapes.stepShapeOk(step), false, JSON.stringify(step));
    await assert.rejects(exportSpecs(plan, {}, { outDir: path.join(temp(), "out"), root: root }), (e) => e instanceof ExportError, JSON.stringify(step));
  }
});

test("export writes the new constructs as the same plan again (key order aside)", async () => {
  const dir = temp();
  specIn(dir, "a.spec.ts", SUPPORTED);
  const plan = await importSpecs(["a.spec.ts"], { root: dir });
  const out = temp();
  await exportSpecs(plan, {}, { outDir: path.join(out, "o"), root: out });
  const text = fs.readFileSync(path.join(out, "o", "t0001.spec.ts"), "utf8");
  assert.match(text, /expect\(page\.getByRole\("heading", \{ level: 1, name: "Items" \}\)\)\.toBeVisible\(\);/);
  assert.match(text, /\.toBeVisible\(\{ timeout: 2000 \}\)/);
  assert.match(text, /page\.locator\("body"\)\.getByText\("Create and manage"\)/);
  assert.match(text, /\.not\.toBeVisible\(\)/);
  assert.match(text, /toHaveTitle\(\/items\/i\)/);
  const again = await importSpecs(["o/t0001.spec.ts"], { root: out });
  const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((q) => [q, x[q]])) : x));
  const strip = (p) => p.plan[0].steps.map(({ line, ...r }) => r);
  assert.equal(canon(strip(again)), canon(strip(plan)));
});

test("test.use with a few literal options is carried to the exported file; anything else leaves the test out", async () => {
  const dir = temp();
  specIn(dir, "use.spec.ts", [
    'test.use({ locale: "fr-FR" });',
    'test.describe("d", () => {',
    '  test.use({ storageState: { cookies: [], origins: [] }, viewport: { width: 800, height: 600 } });',
    '  test("inner", async ({ page }) => { await page.goto("/items"); await expect(page.getByRole("heading", { name: "Items" })).toBeVisible(); });',
    '});',
    'test("outer", async ({ page }) => { await page.goto("/items"); await expect(page.getByRole("heading", { name: "Items" })).toBeVisible(); });',
  ].join("\n"));
  const r = await importSpecs(["use.spec.ts"], { root: dir, granularity: "test" });
  assert.deepEqual(r.plan.map((t) => [t.name, t.use]), [
    ["d › inner", { locale: "fr-FR", storageState: "empty", viewport: { width: 800, height: 600 } }],
    ["outer", { locale: "fr-FR" }],
  ]);
  const out = temp();
  await exportSpecs(r, {}, { outDir: path.join(out, "o"), root: out });
  assert.match(fs.readFileSync(path.join(out, "o", "t0001.spec.ts"), "utf8"), /^test\.use\(\{ locale: "fr-FR", storageState: \{ cookies: \[\], origins: \[\] \}, viewport: \{ height: 600, width: 800 \} \}\);$/m);
  const bad = temp();
  const cases = {
    "a.spec.ts": 'test.use({ storageState: "state.json" });\ntest("a", async ({ page }) => { await page.goto("/"); });',
    "b.spec.ts": 'test.use({ extraHTTPHeaders: { a: "b" } });\ntest("b", async ({ page }) => { await page.goto("/"); });',
    "c.spec.ts": 'test.use({ locale: `${process.env.L}` });\ntest("c", async ({ page }) => { await page.goto("/"); });',
    "d.spec.ts": 'test.use({ viewport: { width: 0, height: 5 } });\ntest("d", async ({ page }) => { await page.goto("/"); });',
  };
  for (const [n, b] of Object.entries(cases)) specIn(bad, n, b);
  const rb = await importSpecs(Object.keys(cases), { root: bad, granularity: "test" });
  assert.equal(rb.plan.length, 0);
  assert.deepEqual(rb.omitted.map((o) => o.name).sort(), ["a", "b", "c", "d"]);
  for (const use of [{ storageState: "state.json" }, { locale: "x; process.exit()" }, { viewport: { width: 1, height: 1, extra: 1 } }, { colorScheme: "blue" }, {}, { timezoneId: "../x" }]) {
    assert.equal(Shapes.useOk(use), false, JSON.stringify(use));
  }
});

test("a chain of constants that doubles each line is refused, not expanded", async () => {
  const dir = temp();
  const lines = ['const c0 = "aaaaaaaaaaaaaaaa";'];
  for (let i = 1; i <= 40; i++) lines.push(`const c${i} = \`\${c${i - 1}}\${c${i - 1}}\`;`);
  lines.push('test("big", async ({ page }) => { await page.goto("/"); await page.getByText(c40).click(); });');
  specIn(dir, "big.spec.ts", lines.join("\n"));
  const before = process.memoryUsage().heapUsed;
  const r = await importSpecs(["big.spec.ts"], { root: dir, granularity: "test" });
  assert.equal(r.plan.length, 0);
  assert.deepEqual(r.omitted.map((o) => o.name), ["big"]);
  assert.ok(JSON.stringify(r).length < 100000, "the plan must stay small");
  assert.ok(process.memoryUsage().heapUsed - before < 100 * 1024 * 1024);
});
