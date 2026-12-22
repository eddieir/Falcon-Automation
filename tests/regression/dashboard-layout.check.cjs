"use strict";
/* global handleEvent -- defined by the dashboard page, used inside page.evaluate */
process.env.DASHBOARD_RBAC_MODE = "off";
// The dashboard shell in a real browser: one view at a time, keyboard navigation, theme, small screens, and that
// the review controls stay reachable from the overview.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");
const { root, temp } = require("./helpers.cjs");

const Dashboard = require(path.join(root, "src/core/Dashboard.js"));
const Middleware = require(path.join(root, "src/core/Middleware.js"));
const LocatorIdentity = require(path.join(root, "src/core/locator/LocatorIdentity.js"));
const ElementSignature = require(path.join(root, "src/core/locator/ElementSignature.js"));
const LocatorMemory = require(path.join(root, "src/core/locator/LocatorMemory.js"));

console.log = () => {};
console.warn = () => {};

const SALT = "dashboard-layout-salt";
const VIEWS = ["overview", "tests", "review", "flaky", "coverage", "history"];

async function open(t, { withProposal = false, viewport, colorScheme = "dark" } = {}) {
  delete process.env.DASHBOARD_TOKEN;
  const dir = temp();
  const memory = new LocatorMemory({ memoryPath: path.join(dir, "locator_memory.json"), env: { FALCON_LOCATOR_SALT: SALT } });
  if (withProposal) {
    const identity = LocatorIdentity.buildIdentity({ url: "https://example.com/checkout", action: "click", originalSelector: "#pay", env: {} }).identity;
    memory.recordPendingCandidate(identity, {
      selector: "[data-testid=pay-v1]",
      signature: ElementSignature.capture({ tagName: "button", role: "button", accessibleName: "Pay", attributes: { id: "pay" }, structuralPath: ["form", "button"], ownText: "Pay", boundingBoxBucket: "bottom-right:small" }, { salt: SALT }),
      contributions: { attribute: 0.4, rawTotal: 0.4 },
      total: 0.4,
    });
    await memory._queue;
  }
  const d = new Dashboard({ port: 0, locatorMemory: memory });
  const browser = await chromium.launch();
  t.after(async () => {
    await browser.close();
    Middleware.setEmitter(null);
    await d.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await d.start();
  const context = await browser.newContext({ viewport: viewport || { width: 1280, height: 800 }, colorScheme });
  const page = await context.newPage();
  await page.goto(`http://localhost:${d.port}/`);
  // The server replays its history on connect and that resets the page, so wait for it.
  await page.waitForFunction(() => document.getElementById("status-label").textContent === "Live");
  return page;
}

const visibleViews = (page) => page.evaluate((views) => views.filter((v) => document.getElementById(`view-${v}`).offsetParent !== null), VIEWS);

test("exactly one view is shown, and each nav item shows its own", async (t) => {
  const page = await open(t);
  assert.deepEqual(await visibleViews(page), ["overview"]);
  for (const v of VIEWS) {
    await page.locator(`#nav-${v}`).click();
    assert.deepEqual(await visibleViews(page), [v]);
    assert.equal(await page.locator(`#nav-${v}`).getAttribute("aria-current"), "page");
    assert.equal(await page.locator('.nav-item[aria-current="page"]').count(), 1);
  }
});

test("the summary tiles stay visible in every view", async (t) => {
  const page = await open(t);
  for (const v of VIEWS) {
    await page.locator(`#nav-${v}`).click();
    assert.equal(await page.locator("#t-heal").isVisible(), true, v);
  }
});

test("navigation works from the keyboard and every control has an accessible name", async (t) => {
  const page = await open(t);
  await page.locator("#nav-flaky").focus();
  await page.keyboard.press("Enter");
  assert.deepEqual(await visibleViews(page), ["flaky"]);
  await page.locator("#nav-tests").focus();
  await page.keyboard.press("Space");
  assert.deepEqual(await visibleViews(page), ["tests"]);
  for (const sel of ["#nav-overview", "#nav-tests", "#nav-review", "#nav-flaky", "#nav-coverage", "#nav-history", "#theme-toggle"]) {
    assert.ok((await page.locator(sel).innerText()).trim().length > 0, `${sel} has text`);
  }
  assert.equal(await page.locator("nav").getAttribute("aria-label"), "Dashboard views");
  assert.equal(await page.locator("#theme-toggle").getAttribute("aria-label"), null, "the visible text is the name");
});

test("moving between views moves focus into the new view, and filter chips report which is selected", async (t) => {
  const page = await open(t);
  await page.locator("#nav-flaky").click();
  assert.equal(await page.evaluate(() => document.activeElement.id), "view-flaky");
  await page.locator("#nav-tests").click();
  assert.equal(await page.locator("#chip-all").getAttribute("aria-pressed"), "true");
  await page.locator("#chip-fail").click();
  assert.equal(await page.locator("#chip-fail").getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator("#chip-all").getAttribute("aria-pressed"), "false");
});

test("the status donut is announced with its numbers", async (t) => {
  const page = await open(t);
  await page.evaluate(() => {
    handleEvent({ name: "testPass", payload: { name: "a" }, timestamp: Date.now() });
    handleEvent({ name: "testFail", payload: { name: "b", error: "x" }, timestamp: Date.now() });
  });
  const svg = page.locator("#status-donut svg");
  assert.equal(await svg.getAttribute("role"), "img");
  assert.match(await svg.getAttribute("aria-label"), /1 passed, 1 failed/);
  assert.match(await page.locator("#donut-legend").innerText(), /Passed: 1 \(50%\)/);
});

test("filtering the feed hides other results and All shows them again", async (t) => {
  const page = await open(t);
  await page.evaluate(() => {
    handleEvent({ name: "testPass", payload: { name: "green" }, timestamp: Date.now() });
    handleEvent({ name: "testFail", payload: { name: "red", error: "x" }, timestamp: Date.now() });
  });
  await page.locator("#nav-tests").click();
  await page.locator("#chip-fail").click();
  assert.equal(await page.locator("#feed .event-row.fail").first().isVisible(), true);
  assert.equal(await page.locator("#feed .event-row.pass").first().isVisible(), false);
  await page.locator("#chip-all").click();
  assert.equal(await page.locator("#feed .event-row.pass").first().isVisible(), true);
});

test("a pending proposal shows in the nav badge, and the attention row leads to its Approve button", async (t) => {
  const page = await open(t, { withProposal: true });
  await page.waitForFunction(() => document.getElementById("nav-review-count").textContent === "1");
  await page.locator('#attention-list [data-view="review"]').click();
  assert.deepEqual(await visibleViews(page), ["review"]);
  await page.locator("#locator-entries-list .btn-approve").first().waitFor({ state: "visible" });
});

test("the theme can be switched, is kept across a reload, and follows the system by default", async (t) => {
  const dark = await open(t, { colorScheme: "dark" });
  assert.equal(await dark.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgb(13, 17, 23)");
  await dark.locator("#theme-toggle").click();
  assert.equal(await dark.evaluate(() => document.documentElement.getAttribute("data-theme")), "light");
  assert.equal(await dark.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgb(246, 248, 250)");
  await dark.reload();
  assert.equal(await dark.evaluate(() => document.documentElement.getAttribute("data-theme")), "light", "the choice survives a reload");
  await dark.locator("#theme-toggle").click();
  assert.equal(await dark.evaluate(() => document.documentElement.getAttribute("data-theme")), "dark");

  const light = await open(t, { colorScheme: "light" });
  assert.equal(await light.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgb(246, 248, 250)");
  assert.equal(await light.locator("#theme-toggle").innerText(), "Theme: light");
});

test("text keeps readable contrast in both themes", async (t) => {
  const page = await open(t);
  const ratio = () => page.evaluate(() => {
    const lum = (rgb) => {
      const [r, g, b] = rgb.match(/\d+/g).slice(0, 3).map((v) => { const c = Number(v) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const pairs = [["#nav-tests", "#sidebar"], [".tile-label", ".tile"], ["#donut-legend li", ".widget"]];
    return pairs.map(([fg, bg]) => {
      const a = lum(getComputedStyle(document.querySelector(fg)).color), b = lum(getComputedStyle(document.querySelector(bg)).backgroundColor);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    });
  });
  for (const value of await ratio()) assert.ok(value >= 4.5, `dark theme contrast ${value}`);
  await page.locator("#theme-toggle").click();
  for (const value of await ratio()) assert.ok(value >= 4.5, `light theme contrast ${value}`);
});

test("a phone-sized screen has no horizontal scrolling and keeps the navigation reachable", async (t) => {
  const page = await open(t, { viewport: { width: 390, height: 800 } });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  assert.equal(await page.locator("#nav-history").isVisible(), true, "every nav item is on screen without scrolling");
  await page.locator("#nav-history").click();
  assert.deepEqual(await visibleViews(page), ["history"]);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
});
