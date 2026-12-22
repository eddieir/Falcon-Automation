"use strict";
// A moved control is repaired (as a proposal a person must approve). A control that a defect removed or hid is
// not: Falcon must fail the test rather than repair to a similar-looking button. Two layers:
//   1. the Tier 2.5 matcher scored on a fixed corpus (tests/fixtures/benchmark-removed-control);
//   2. the real `node falcon.js` against a small local checkout page, which also records every click the page
//      receives, so "never clicked the look-alike" is observed, not inferred.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { root } = require("./helpers.cjs");
const E = require("../../scripts/demo/lib/env");
const HealingBenchmark = require(path.join(root, "src", "core", "locator", "HealingBenchmark.js"));

test("matcher corpus: no look-alike is ever chosen, and a moved control is still repaired", async () => {
  const report = await HealingBenchmark.runBenchmark({
    corpusDir: path.join(root, "tests", "fixtures", "benchmark-removed-control"),
    measurePerformance: false,
  });
  assert.equal(report.partitionValid, true);
  assert.equal(report.counts.false_heal, 0, "no fixture may repair to the wrong element");
  for (const row of report.perCase) {
    assert.equal(row.outcome, row.expectedOutcome, `${row.id}: ${row.outcome} (${row.refusalReason || "-"})`);
    assert.equal(row.deterministicRepeatAgreement, true, `${row.id}: same inputs, same verdict`);
    if (row.mustRefuse) assert.equal(row.resolvedSelector, null, `${row.id}: nothing was resolved or clicked`);
  }
  const byId = Object.fromEntries(report.perCase.map((r) => [r.id, r]));
  assert.equal(byId["checkout-moved-same-id"].outcome, "correct_heal");
  for (const id of ["checkout-removed-different-label", "checkout-removed-similar-label", "checkout-removed-secondary-left", "checkout-hidden-by-defect", "checkout-removed-testid-reused"]) {
    assert.equal(byId[id].outcome, "refused", id);
  }
});

test("the corpus is sensitive: without the score threshold, a reused test id is repaired to the wrong control", async () => {
  const report = await HealingBenchmark.runBenchmark({
    corpusDir: path.join(root, "tests", "fixtures", "benchmark-removed-control"),
    measurePerformance: false,
    config: { MIN_CONFIDENCE: 0.05, WINNER_MARGIN: 0 },
  });
  const byId = Object.fromEntries(report.perCase.map((r) => [r.id, r.outcome]));
  assert.equal(byId["checkout-removed-testid-reused"], "false_heal", "the threshold is what protects this case");
  // Look-alikes with their own identity are blocked by the identity checks, whatever the threshold.
  for (const id of ["checkout-removed-different-label", "checkout-removed-similar-label", "checkout-removed-secondary-left", "checkout-hidden-by-defect"]) {
    assert.equal(byId[id], "refused", id);
  }
});

const CONTINUE = '<button type="button" id="continue" data-testid="continue-shopping" class="btn secondary" data-b="continue">Continue shopping</button>';
const CHECKOUT = (extra = "", testid = "checkout-btn") => `<button type="button" ${extra} id="checkout" data-testid="${testid}" name="checkout" aria-label="Checkout" class="btn primary" data-b="checkout">Checkout</button>`;
const DECOY = (label, id = "decoy", testid = "decoy-btn") => `<button type="button" id="${id}" data-testid="${testid}" class="btn primary" data-b="decoy">${label}</button>`;
// F5: `PLACE_ORDER`/`PLACE_ORDER_DECOY` share the exact same visible label
// ("Place order") and the same `.btn.primary` class the "path" plan's loose
// selector (`#actions button.primary`) is keyed on — unlike the DECOY
// fixtures above, which use a different label precisely so a human (or the
// loose selector) could never mistake them. Once the original is removed,
// that loose selector still resolves to exactly one element: the decoy with
// the same label. Before Tier 1's own evidence check, `page.waitForSelector`
// succeeds on it and Tier 1 clicks it directly, never reaching Tier 2.5.
const PLACE_ORDER = () => '<button type="button" id="place-order" data-testid="place-order-btn" name="place-order" aria-label="Place order" class="btn primary" data-b="place-order">Place order</button>';
const PLACE_ORDER_DECOY = () => '<button type="button" id="place-order-decoy" data-testid="place-order-decoy-btn" class="btn primary" data-b="place-order-decoy">Place order</button>';
const VERSIONS = {
  base: `<div id="actions">${CONTINUE}${CHECKOUT()}</div>`,
  moved: `<div id="actions">${CONTINUE}</div><footer><div>${CHECKOUT()}</div></footer>`,
  "moved-and-renamed": `<div id="actions">${CONTINUE}</div><footer><div>${CHECKOUT("", "checkout-button")}</div></footer>`,
  "removed-review-order": `<div id="actions">${CONTINUE}${DECOY("Review order")}</div>`,
  "removed-checkout-later": `<div id="actions">${CONTINUE}${DECOY("Checkout later", "checkout-later", "checkout-later")}</div>`,
  "hidden-by-defect": `<div id="actions">${CONTINUE}${CHECKOUT("hidden")}${DECOY("Review order")}</div>`,
  "base-place-order": `<div id="actions">${CONTINUE}${PLACE_ORDER()}</div>`,
  "removed-place-order-lookalike": `<div id="actions">${CONTINUE}${PLACE_ORDER_DECOY()}</div>`,
};

function startShop() {
  const state = { version: "base", clicks: [] };
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url.startsWith("/click/")) {
      state.clicks.push(decodeURIComponent(req.url.slice(7)));
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Cart</title></head><body><main>
<h1>Your cart</h1><p>Keyboard, quantity 1</p>${VERSIONS[state.version]}<div id="result"></div></main>
<script>document.querySelectorAll("button[data-b]").forEach(function(b){b.addEventListener("click",function(){
fetch("/click/"+b.dataset.b,{method:"POST",keepalive:true});
document.getElementById("result").innerHTML=(b.dataset.b==="checkout"||b.dataset.b==="place-order")?'<h2 id="confirmation">Order placed</h2>':"";});});</script></body></html>`);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    state, url: `http://127.0.0.1:${server.address().port}/cart`, close: () => new Promise((r) => server.close(r)),
  })));
}

let ctx;
test.before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-removed-control-"));
  const falcon = path.join(dir, "falcon");
  await E.prepareFalconCopy(falcon);
  const shop = await startShop();
  const makePlan = (name, locator) => {
    const file = path.join(dir, `${name}.json`);
    fs.writeFileSync(file, JSON.stringify({
      format: "falcon-test-plan", version: 1, url: shop.url, journey: true,
      scenarios: [
        { action: "click", locator, description: "Click Checkout" },
        { action: "expect", check: "containsText", locator: "#confirmation", value: "Order placed", description: "The order is placed" },
      ],
    }));
    return file;
  };
  // A test id is the usual hook; a path inside #actions is what breaks when the button moves.
  ctx = { dir, falcon, shop, plans: {
    testid: makePlan("testid", '[data-testid="checkout-btn"]'),
    path: makePlan("path", "#actions button.primary"),
  } };
});
test.after(async () => {
  await ctx.shop.close();
  fs.rmSync(ctx.dir, { recursive: true, force: true });
});

const report = () => JSON.parse(fs.readFileSync(path.join(ctx.falcon, "reports", "test-report.json"), "utf8"));
const entries = () => {
  const file = path.join(ctx.falcon, "data", "locator_memory.json");
  return fs.existsSync(file) ? Object.values(JSON.parse(fs.readFileSync(file, "utf8")).entries || {}) : [];
};
const run = (plan, env = {}) => E.startFalcon(ctx.falcon, [`--plan=${ctx.plans[plan]}`, "--no-dashboard"], { log: new E.OutputLog(), env }).exit;

async function baseline(plan, baseVersion = "base") {
  fs.rmSync(path.join(ctx.falcon, "data"), { recursive: true, force: true });
  fs.rmSync(path.join(ctx.falcon, "reports"), { recursive: true, force: true });
  ctx.shop.state.version = baseVersion;
  ctx.shop.state.clicks = [];
  assert.equal(await run(plan), 0, "the baseline passes and records evidence");
  assert.equal(report().summary.passed, 2);
  ctx.shop.state.clicks = [];
}

test("a moved control is repaired as a proposal that still needs a person", async () => {
  await baseline("path");
  ctx.shop.state.version = "moved";
  assert.equal(await run("path"), 1, "an unapproved repair holds the run");
  const r = report();
  assert.equal(r.result, "PARTIAL");
  assert.equal(r.summary.passed, 2);
  const heal = r.healingEvents.find((e) => e.resolved);
  assert.ok(heal && /checkout/.test(heal.resolved), "the repair points at the moved Checkout button");
  const pending = entries().find((e) => e.pendingCandidate);
  assert.ok(pending && !pending.approvedAlternative, "the repair is a proposal, not an approved replacement");
  assert.deepEqual(ctx.shop.state.clicks, ["checkout"]);
});

const failsSafe = (name, version, plan, why) => test(`${name}: ${why}`, async () => {
  await baseline(plan);
  ctx.shop.state.version = version;
  assert.equal(await run(plan), 1, "the run fails");
  const r = report();
  assert.equal(r.summary.passed, 0);
  assert.ok(!r.tests.some((t) => t.status === "passed"), "no step passed");
  assert.ok(!r.healingEvents.some((e) => e.resolved), "nothing was resolved to another control");
  assert.deepEqual(ctx.shop.state.clicks, [], "the page received no click at all");
  assert.ok(!entries().some((e) => e.pendingCandidate || e.approvedAlternative), "no proposal was created");
});

for (const version of ["removed-review-order", "removed-checkout-later", "hidden-by-defect"]) {
  failsSafe(version, version, "testid", "the test fails, the look-alike is never clicked and no proposal is made");
}
// Measured, not hoped for: a control that moved AND lost its test id leaves too little evidence, so Falcon asks
// for help instead of guessing.
failsSafe("moved-and-renamed", "moved-and-renamed", "testid", "too little evidence is left, so the test fails and nothing is clicked");

// F5: unlike the id/testid-scoped DECOY fixtures above, the decoy here has
// the exact same visible label as the original, so the "path" plan's loose
// selector (`#actions button.primary`) still resolves — to the look-alike —
// once the original "Place order" button is removed. Tier 1's own look-alike
// check must refuse before acting rather than clicking whatever that loose
// selector currently finds.
test("a removed control's same-label look-alike is never clicked through a loose selector (Tier 1 evidence check)", async () => {
  const t0 = Date.now();
  await baseline("path", "base-place-order");
  const baselineMs = Date.now() - t0;

  ctx.shop.state.version = "removed-place-order-lookalike";
  const t1 = Date.now();
  assert.equal(await run("path"), 1, "the run fails");
  const repairMs = Date.now() - t1;
  const r = report();
  assert.equal(r.summary.passed, 0);
  assert.ok(!r.tests.some((t) => t.status === "passed"), "no step passed");
  assert.ok(!r.healingEvents.some((e) => e.resolved), "nothing was resolved to another control");
  assert.deepEqual(ctx.shop.state.clicks, [], "the page received no click at all — the look-alike was never clicked");
  assert.ok(r.healingEvents.some((e) => e.status === "tier1_evidence_mismatch"), "the Tier 1 mismatch was recorded");
  // AC-5.4: one-line timing of the extra evidence read this check adds,
  // for the packet handoff — not an assertion (machine/load dependent).
  console.log(`    [AC-5.4] baseline (evidence capture) ${baselineMs}ms; mismatch run (extra read before refusing) ${repairMs}ms`);
});
