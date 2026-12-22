"use strict";
// These cases cover the legacy single-token routes; RBAC is enforced by default, so opt out explicitly.
process.env.DASHBOARD_RBAC_MODE = "off";

// Locator review surfaces: stale decisions, decision history, escaping and keyboard use.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { chromium } = require("playwright");
const { root, temp } = require("./helpers.cjs");

const Dashboard = require(path.join(root, "src/core/Dashboard.js"));
const Middleware = require(path.join(root, "src/core/Middleware.js"));
const LocatorIdentity = require(path.join(root, "src/core/locator/LocatorIdentity.js"));
const ElementSignature = require(path.join(root, "src/core/locator/ElementSignature.js"));
const LocatorMemory = require(path.join(root, "src/core/locator/LocatorMemory.js"));

console.log = () => {};
console.warn = () => {};

const SALT = "p19-explain-salt";
const FAKE_TOKEN = "canary-value-must-not-be-echoed";
const HOSTILE = '#x<img src=x onerror="window.__pwned=1">';

const identity = LocatorIdentity.buildIdentity({
  url: "https://example.com/checkout", action: "click", originalSelector: HOSTILE, env: {},
}).identity;
const key = LocatorIdentity.serialiseIdentity(identity);

function candidate(selector, extra = {}) {
  return {
    selector,
    signature: ElementSignature.capture({
      tagName: "button", role: "button", accessibleName: "Pay",
      attributes: { id: "pay", "data-testid": FAKE_TOKEN }, structuralPath: ["form", "button"],
      ownText: "Pay", boundingBoxBucket: "bottom-right:small",
    }, { salt: SALT }),
    contributions: { attribute: 0.4, rawTotal: 0.4 },
    total: 0.4,
    ...extra,
  };
}

async function setup(t, token) {
  const old = process.env.DASHBOARD_TOKEN;
  if (token) process.env.DASHBOARD_TOKEN = token; else delete process.env.DASHBOARD_TOKEN;
  const dir = temp();
  const memoryPath = path.join(dir, "locator_memory.json");
  const memory = new LocatorMemory({ memoryPath, env: { FALCON_LOCATOR_SALT: SALT } });
  const d = new Dashboard({ port: 0, locatorMemory: memory });
  t.after(async () => {
    Middleware.setEmitter(null);
    await d.stop();
    fs.rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.DASHBOARD_TOKEN; else process.env.DASHBOARD_TOKEN = old;
  });
  memory.recordPendingCandidate(identity, candidate("[data-testid=pay-v1]", { ignoredField: FAKE_TOKEN }));
  await memory._queue;
  await d.start();
  return { d, memory, memoryPath };
}

function request(port, method, urlPath, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "localhost", port, path: urlPath, method, headers, timeout: 3000 }, (res) => {
      let raw = "";
      res.on("data", (c) => (raw += c));
      res.on("end", () => resolve({ status: res.statusCode, raw }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const JSON_TYPE = { "Content-Type": "application/json" };

test("currentRevision reaches only an authorized caller of a stale decision", async (t) => {
  const { d, memory } = await setup(t, "fixture-token");
  const body = JSON.stringify({ key, proposalId: "0".repeat(64) });

  const anonymous = await request(d.port, "POST", "/locator/approve", JSON_TYPE, body);
  assert.equal(anonymous.status, 401);
  assert.doesNotMatch(anonymous.raw, /currentRevision/);

  const authed = await request(d.port, "POST", "/locator/approve", { ...JSON_TYPE, "X-Dashboard-Token": "fixture-token" }, body);
  assert.equal(authed.status, 409);
  assert.equal(JSON.parse(authed.raw).currentRevision, memory.getEntry(key).revision);
});

test("foreign Origin and non-JSON bodies change nothing", async (t) => {
  const { d, memory } = await setup(t);
  const before = memory.getEntry(key).revision;
  const body = JSON.stringify({ key, proposalId: memory.getEntry(key).pendingCandidate.proposalId });

  const foreign = await request(d.port, "POST", "/locator/approve", { ...JSON_TYPE, Origin: "https://evil.example" }, body);
  assert.equal(foreign.status, 403);
  const plain = await request(d.port, "POST", "/locator/approve", { "Content-Type": "text/plain" }, body);
  assert.equal(plain.status, 400);
  assert.equal(memory.getEntry(key).revision, before);
});

test("no locator POST route was added", () => {
  const dir = path.join(root, "src/core/dashboard");
  const source = [path.join(root, "src/core/Dashboard.js"), ...fs.readdirSync(dir).map((f) => path.join(dir, f))]
    .map((file) => fs.readFileSync(file, "utf8")).join("\n");
  const posts = [...source.matchAll(/app\.post\(\s*[`"](\/locator[^`"]*)/g)].map((m) => m[1]).sort();
  assert.deepEqual(posts, ["/locator/${kind}", "/locator/legacy/delete"]);
});

test("API and CLI show history without the planted token", async (t) => {
  const { d, memory, memoryPath } = await setup(t);
  const decision = await memory.decide("approve", key, { proposalId: memory.getEntry(key).pendingCandidate.proposalId });
  assert.equal(decision.ok, true);

  const listed = await request(d.port, "GET", "/locator/entries");
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/healing/review.js"), "locator-show", key], {
    encoding: "utf8",
    env: { ...process.env, FALCON_TEST_MODE: "1", FALCON_TEST_LOCATOR_MEMORY_PATH: memoryPath, FALCON_LOCATOR_SALT: SALT },
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /prior decisions \(local review log, not identity proof\)/);
  assert.match(cli.stdout, /approve by dashboard/);
  assert.ok(!listed.raw.includes(FAKE_TOKEN));
  assert.ok(!(cli.stdout + cli.stderr).includes(FAKE_TOKEN));
});

test("dashboard: hostile selector is inert; keyboard approve of a stale proposal reports the current revision", { timeout: 90000 }, async (t) => {
  const { d, memory } = await setup(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const alerts = [];
  page.on("dialog", async (dialog) => { alerts.push(dialog.message()); await dialog.accept(); });
  await page.goto(`http://localhost:${d.port}/`);
  await page.locator("#nav-review").click();

  const approve = page.getByRole("button", { name: /^Approve candidate for/ });
  await approve.waitFor();
  assert.ok((await page.locator("#locator-entries-list").textContent()).includes(HOSTILE), "selector shown as literal text");
  assert.equal(await page.evaluate(() => window.__pwned), undefined);

  // The proposal on screen is now outdated.
  memory.recordPendingCandidate(identity, candidate("[data-testid=pay-v2]"));
  await memory._queue;
  const current = memory.getEntry(key).revision;

  await approve.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("status").filter({ hasText: current }).waitFor({ state: "attached" });
  // Focus returns only after the list has refreshed, so wait for it before pressing again.
  await page.waitForFunction(() => document.activeElement.closest("#locator-header") !== null);
  assert.ok(alerts.some((m) => m.includes(current)));
  assert.ok(!memory.getEntry(key).approvedAlternative);

  await page.getByRole("button", { name: /^Approve candidate for/ }).press("Enter");
  await page.getByRole("status").filter({ hasText: "approve succeeded" }).waitFor({ state: "attached" });
  assert.equal(memory.getEntry(key).approvedAlternative.selector, "[data-testid=pay-v2]");
});

test("Dashboard.stop() finishes even when a client holds a half-sent request open", { timeout: 20000 }, async () => {
  const net = require("node:net");
  const d = new Dashboard({ port: 0, locatorMemory: new LocatorMemory({ memoryPath: path.join(temp(), "m.json"), env: { FALCON_LOCATOR_SALT: SALT } }) });
  await d.start();
  const sock = net.connect(d.port, "127.0.0.1");
  await new Promise((resolve) => sock.once("connect", resolve));
  sock.write("GET / HTTP/1.1\r\nHost: x\r\n"); // headers never finish
  await new Promise((resolve) => setTimeout(resolve, 200));
  const started = Date.now();
  await d.stop();
  sock.destroy();
  assert.ok(Date.now() - started < 5000, "stop() must not wait for a client that never finishes");
});
