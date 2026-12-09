"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { root, temp } = require("./helpers.cjs");
const { compatRun } = require(path.join(root, "scripts/migrate/compat-run.js"));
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
  assert.equal(e.mutationFails, true);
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
