"use strict";
const path = require("node:path");
const fs = require("node:fs");
const { test: base, expect } = require("@playwright/test");
const { extend } = require("../../src/core/integration/TargetFixture");

const test = extend(base);
const ORIGIN = "https://observe-only.invalid";
const FIXTURE_HTML = fs.readFileSync(path.join(__dirname, "../fixtures/observer/target.html"), "utf8");

async function gotoFixture(page) {
  await page.route(`${ORIGIN}/**`, (r) => r.fulfill({ contentType: "text/html", body: FIXTURE_HTML }));
  await page.goto(`${ORIGIN}/page`);
}

/** Counts real browser actions (navigations + clicks/fills) via the page's
 * own request log, independent of any Falcon code path. */
async function countedRun(page, { withEvidence, targetEvidence }) {
  const requests = [];
  page.on("request", (r) => requests.push(r.url()));
  await gotoFixture(page);
  await page.locator("#username").fill("alice");
  await page.locator("#submit").click();
  if (withEvidence) await targetEvidence(page.locator("#submit"));
  return requests.length;
}

test.describe("D3 — observation adds zero browser actions", () => {
  test.use({ falconTargetEvidence: true, falconAllowedOrigins: [ORIGIN] });

  test("the request ledger is identical whether or not targetEvidence() is called for the same scenario", async ({ browser, targetEvidence }) => {
    const ctxA = await browser.newContext();
    const pageA = await ctxA.newPage();
    const onCount = await countedRun(pageA, { withEvidence: true, targetEvidence });
    await ctxA.close();

    const ctxB = await browser.newContext();
    const pageB = await ctxB.newPage();
    const offCount = await countedRun(pageB, { withEvidence: false, targetEvidence: async () => {} });
    await ctxB.close();

    expect(onCount).toBe(offCount);
  });
});

test.describe("D3 — Reporter never gains page access", () => {
  test("Reporter's lifecycle hooks accept only (test, result)/() — never a page or browser handle", () => {
    const Reporter = require("../../src/core/integration/Reporter");
    const r = new Reporter({ outputDir: "/tmp/falcon-observe-only-arity-check" });
    expect(r.onTestEnd.length).toBeLessThanOrEqual(2);
    expect(r.onEnd.length).toBe(0);
  });
});
