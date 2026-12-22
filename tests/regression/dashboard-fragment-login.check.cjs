"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium } = require("playwright");
const Dashboard = require(path.join(__dirname, "..", "..", "src/core/Dashboard.js"));

const TOKEN = "fragment-test-token";

async function start(t) {
    process.env.DASHBOARD_TOKEN = TOKEN;
    const dashboard = new Dashboard({ port: 0 });
    await dashboard.start();
    t.after(async () => { await dashboard.stop(); delete process.env.DASHBOARD_TOKEN; });
    return `http://127.0.0.1:${dashboard.port}`;
}

test("POST /session sets the cookie only for the right token", async (t) => {
    const base = await start(t);
    const bad = await fetch(`${base}/session`, { method: "POST", headers: { "x-dashboard-token": "wrong" } });
    assert.equal(bad.status, 401);
    assert.equal(bad.headers.get("set-cookie"), null);
    const good = await fetch(`${base}/session`, { method: "POST", headers: { "x-dashboard-token": TOKEN } });
    assert.equal(good.status, 204);
    assert.match(good.headers.get("set-cookie"), /HttpOnly; SameSite=Strict/);
});

test("#token= signs in without the token ever being in a request URL, then leaves the address bar", async (t) => {
    const base = await start(t);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const urls = [];
    page.on("request", (r) => urls.push(r.url()));
    await page.goto(`${base}/#token=${TOKEN}`);
    for (let i = 0; i < 50 && (await page.context().cookies()).length === 0; i++) await page.waitForTimeout(100);
    await page.waitForLoadState("load");
    assert.equal((await page.context().cookies())[0].value, TOKEN);
    assert.ok(!page.url().includes(TOKEN));
    assert.ok(urls.every((u) => !u.includes(TOKEN)), "no request URL carries the token");
});

test("a wrong #token= says so instead of failing silently", async (t) => {
    const base = await start(t);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(`${base}/#token=wrong`);
    await page.getByText("Sign-in failed").waitFor({ timeout: 5000 });
});
