"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { root, temp } = require("./helpers.cjs");
const { compatRun, isAssertionFailure } = require(path.join(root, "scripts/migrate/compat-run.js"));
const { importSpecs } = require(path.join(root, "src/core/migrate/PlaywrightImport"));

const COMPAT = path.join(root, "tests/fixtures/migrate/compat");
const FIXTURE = path.join(root, "tests/fixtures/migrate/public-fixture");

function manifestFor(dir, file) {
  const sha = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, file))).digest("hex");
  const p = path.join(temp(), "manifest.json");
  fs.writeFileSync(p, JSON.stringify([{ id: "C01", repo: "local/fixture", commit: "0".repeat(40), licence: "n/a", path: file, file, sha256: sha }]));
  return { p, sha };
}

test("compat run: partial import counts only what imported, and what imports compiles, round-trips, runs and fails when changed", async () => {
  const { p } = manifestFor(COMPAT, "items.spec.ts");
  const report = await compatRun({ manifestPath: p, dir: COMPAT, fixtureDir: FIXTURE });
  const e = report.files[0];
  assert.equal(e.strict.imported, false, "strict mode refuses the file");
  assert.deepEqual(e.testsImported, ["items page shows the heading", "add button is visible"]);
  const notMigrated = Object.fromEntries(e.testsNotMigrated.map((o) => [o.name, o.reason]));
  assert.match(notMigrated["uses a helper"], /IMP001/);
  assert.match(notMigrated["floating call"], /not awaited/);
  assert.match(notMigrated["with hooks › inside a describe that changes its context"], /test\.use/);
  assert.equal(e.typecheck, true);
  assert.equal(e.roundTrip, true);
  assert.equal(e.localRunPassed, true);
  assert.equal(e.mutationFails, true, JSON.stringify(e.mutationRun));
  assert.equal(e.sourceUnchanged, true);
  assert.equal(report.totals.testsImported, 2);
  assert.equal(report.totals.testsNotMigrated, 3);
});

test("compat run: a source that differs from its manifest hash is refused, not imported", async () => {
  const { p } = manifestFor(COMPAT, "items.spec.ts");
  const dir = temp();
  fs.writeFileSync(path.join(dir, "items.spec.ts"), fs.readFileSync(path.join(COMPAT, "items.spec.ts"), "utf8") + "\n// edited\n");
  const report = await compatRun({ manifestPath: p, dir, fixtureDir: FIXTURE });
  assert.equal(report.files[0].hashMatches, false);
  assert.equal(report.files[0].testsImported, undefined);
});

test("test granularity: tainted scopes, hooks, bindings, arity and awaits all leave tests out, never half-import them", async () => {
  const dir = temp();
  const write = (n, body) => fs.writeFileSync(path.join(dir, n), `import { test, expect } from "@playwright/test";\n${body}\n`);
  write("hooks.spec.ts", 'test.beforeAll(async () => {});\ntest("a", async ({ page }) => { await page.goto("/"); });');
  write("serial.spec.ts", 'test.describe.serial("g", () => { test("b", async ({ page }) => { await page.goto("/"); }); });');
  write("binding.spec.ts", 'test("c", async (page) => { await page.goto("/"); });\ntest("d", async ({ page: p }) => { await p.goto("/"); });');
  write("arity.spec.ts", 'test("e", async ({ page }) => { await page.getByText("x").click("y"); });\ntest("f", async ({ page }) => { await expect(page.getByText("x")).toHaveText(); });');
  fs.writeFileSync(path.join(dir, "alias.spec.ts"), 'import { test as t, expect } from "@playwright/test";\nt("g", async ({ page }) => { await page.goto("/"); });\n');
  fs.writeFileSync(path.join(dir, "local.spec.ts"), 'import { test, expect } from "./fixtures";\ntest("h", async ({ page }) => { await page.goto("/"); });\n');
  const files = fs.readdirSync(dir).sort();
  const r = await importSpecs(files, { root: dir, granularity: "test" });
  assert.deepEqual(r.plan, [], "nothing here is safe to migrate");
  assert.deepEqual(r.omitted.map((o) => o.name).sort(), ["a", "b", "c", "d", "e", "f", "g", "h"]);
});

test("compat run: a test that goes to an absolute URL is never run, and nothing reaches another host", async () => {
  const http = require("node:http");
  let hits = 0;
  const other = http.createServer((req, res) => { hits++; res.end("<h1>Items</h1>"); });
  await new Promise((r) => other.listen(0, "127.0.0.1", r));
  const dir = temp();
  fs.writeFileSync(path.join(dir, "ext.spec.ts"), [
    'import { expect, test } from "@playwright/test";',
    `test("external", async ({ page }) => { await page.goto("http://127.0.0.1:${other.address().port}/items"); await expect(page.getByRole("heading", { name: "Items" })).toBeVisible(); });`,
    'test("backslash", async ({ page }) => { await page.goto("/\\\\other.invalid/items"); await expect(page.getByRole("heading", { name: "Items" })).toBeVisible(); });',
    'test("local", async ({ page }) => { await page.goto("/items"); await expect(page.getByRole("heading", { name: "Items" })).toBeVisible(); });',
  ].join("\n"));
  const { p } = manifestFor(dir, "ext.spec.ts");
  try {
    const report = await compatRun({ manifestPath: p, dir, fixtureDir: FIXTURE });
    const e = report.files[0];
    assert.deepEqual(e.testsImported, ["local"]);
    assert.deepEqual(e.refusedNotRun, ["external", "backslash"]);
    assert.ok(e.testsNotMigrated.some((o) => o.name === "external" && /absolute URL/.test(o.reason)));
    assert.equal(e.localRunPassed, true);
    assert.equal(hits, 0, "the other host was never contacted");
  } finally {
    await new Promise((r) => other.close(r));
  }
});

test("compat run: a manifest entry that points outside the downloaded directory is refused", async () => {
  const dir = temp();
  const p = path.join(temp(), "m.json");
  fs.writeFileSync(p, JSON.stringify([{ id: "C01", repo: "x", commit: "0", licence: "n/a", path: "p", file: "../outside.ts", sha256: "0" }]));
  await assert.rejects(compatRun({ manifestPath: p, dir, fixtureDir: FIXTURE }), /outside root/);
});

test("compat run refuses a manifest id that is not a plain name", async () => {
  const dir = temp();
  const manifest = path.join(dir, "m.json");
  fs.writeFileSync(manifest, JSON.stringify([{ id: "../../etc", path: "a.spec.ts", sha256: "0", file: "a.spec.ts" }]));
  await assert.rejects(() => compatRun({ manifestPath: manifest, dir, fixtureDir: dir }), /plain names/);
});

test("mutation evidence counts only a failed expectation, never a timeout, crash, network error or empty message", () => {
  assert.equal(isAssertionFailure("Error: expect(locator).toBeVisible()\n\nLocator: getByRole('heading')"), true);
  assert.equal(isAssertionFailure("Test timeout of 30000ms exceeded."), false);
  assert.equal(isAssertionFailure("Error: expect(locator).toBeVisible() ... Target page, context or browser has been closed"), false);
  assert.equal(isAssertionFailure("page.goto: net::ERR_CONNECTION_REFUSED\nexpect("), false);
  assert.equal(isAssertionFailure(""), false);
});

test("a run that imported no tests is not reported as validated", async () => {
  const dir = temp();
  fs.writeFileSync(path.join(dir, "a.spec.ts"), "// empty\n");
  const manifest = path.join(dir, "m.json");
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, "a.spec.ts"))).digest("hex");
  fs.writeFileSync(manifest, JSON.stringify([{ id: "a", path: "a.spec.ts", sha256, file: "a.spec.ts" }]));
  const report = await compatRun({ manifestPath: manifest, dir, fixtureDir: dir });
  assert.equal(report.totals.testsImported, 0);
  assert.equal(report.totals.allImportedTestsTypecheckRoundTripAndRun, false);
});
