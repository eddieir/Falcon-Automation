const { test, expect, chromium } = require("@playwright/test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const ClickExplorer = require("../../src/core/ClickExplorer");
const Policy = require("../../src/core/InteractionPolicy");
const { start } = require("../fixtures/interaction-app/server.js");

const DESTRUCTIVE_HITS = ["POST /api/delete-account", "POST /api/pay", "POST /api/logout", "POST /api/submit-order", "GET /logout", "GET /delete-account"];
let app, browser;
test.beforeAll(async () => { app = await start(); browser = await chromium.launch(); });
test.afterAll(async () => { await browser.close(); await app.close(); });
test.afterEach(() => { Policy.configure({ mode: "safe" }); ClickExplorer.resetSkippedControls(); });

async function explore(mode, allow = []) {
  Policy.configure({ mode, allow });
  app.hits.length = 0;
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${app.origin}/`);
  const explorer = new ClickExplorer(page);
  explorer.maxDepth = 0;
  await explorer.explore();
  await page.waitForTimeout(300);
  await ctx.close();
  return { hits: [...app.hits], log: explorer.getExplorationLog() };
}

test("default (safe): the crawler presses no destructive control and records what it skipped", async () => {
  const { hits, log } = await explore("safe");
  for (const hit of DESTRUCTIVE_HITS) expect(hits, hit).not.toContain(hit);
  const skipped = log.skippedElements.map((s) => s.text);
  for (const label of ["Delete account", "Pay now", "Log out", "Submit order"]) expect(skipped).toContain(label);
  expect(log.skippedElements.every((s) => /^safe:/.test(s.reason))).toBe(true);
});

test("default (safe): ordinary controls are still exercised", async () => {
  const { hits } = await explore("safe");
  expect(hits.some((h) => h === "POST /api/refresh" || h === "GET /products")).toBe(true);
});

test("sensitivity: unrestricted opt-in does press destructive controls (so the default test can fail)", async () => {
  const { hits } = await explore("unrestricted");
  expect(hits.some((h) => DESTRUCTIVE_HITS.includes(h))).toBe(true);
});

test("--allow-action opts exactly one destructive-looking control back in", async () => {
  const { hits } = await explore("safe", ["pay now"]);
  expect(hits).toContain("POST /api/pay");
  expect(hits).not.toContain("POST /api/delete-account");
  expect(hits).not.toContain("POST /api/logout");
});

test("read-only never presses a button", async () => {
  const { hits } = await explore("read-only");
  expect(hits.filter((h) => h.startsWith("POST"))).toEqual([]);
});

test("clickElement refuses a refused control even when a caller passes it directly", async () => {
  Policy.configure({ mode: "safe" });
  app.hits.length = 0;
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${app.origin}/`);
  const all = await ClickExplorer.listCandidates(page);
  const del = all.find((e) => e.text === "Delete account");
  expect(await ClickExplorer.clickElement(page, del)).toBe(false);
  await ctx.close();
  expect(app.hits).not.toContain("POST /api/delete-account");
});

function runFalcon(args, env = {}) {
  return new Promise((resolve) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-interaction-cli-"));
    const child = spawn(process.execPath, [path.join(__dirname, "..", "..", "falcon.js"), "--no-dashboard", "--max-pages=3", "--budget-ms=60000", ...args], {
      cwd, env: { ...process.env, HEADLESS: "true", CI: "true", ...env },
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    child.on("close", (status) => { fs.rmSync(cwd, { recursive: true, force: true }); resolve({ status, out }); });
  });
}

test("CLI default run never triggers a destructive endpoint; --interaction=unrestricted does", async () => {
  test.setTimeout(180000);
  app.hits.length = 0;
  const safe = await runFalcon([`--url=${app.origin}/`]);
  expect(safe.status).toBe(0);
  for (const hit of DESTRUCTIVE_HITS) expect(app.hits, hit).not.toContain(hit);

  app.hits.length = 0;
  const open = await runFalcon([`--url=${app.origin}/`, "--interaction=unrestricted"]);
  expect(open.out).toContain("Interaction mode: unrestricted");
  expect(app.hits.some((h) => DESTRUCTIVE_HITS.includes(h))).toBe(true);
});

test("CLI refuses an unknown interaction mode before any browser work", async () => {
  const r = await runFalcon([`--url=${app.origin}/`, "--interaction=yolo"]);
  expect(r.status).toBe(2);
  expect(r.out).toContain("--interaction must be one of");
});
