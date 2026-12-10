const { test, expect, chromium } = require("@playwright/test");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Auth = require("../../src/core/Authenticator");
const { start } = require("../fixtures/auth-app/server.js");

// Test-only credentials, generated per run; they exist nowhere else.
const creds = () => ({ username: `user-${crypto.randomBytes(4).toString("hex")}`, password: crypto.randomBytes(12).toString("hex") });

let app, user, browser, dir;
test.beforeAll(async () => {
  user = creds();
  app = await start(user);
  browser = await chromium.launch();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-auth-spec-"));
});
test.afterAll(async () => {
  await browser.close();
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const envFor = (u = user) => ({ FALCON_AUTH_USERNAME: u.username, FALCON_AUTH_PASSWORD: u.password });
const configFor = (extra = []) => Auth.resolve([`--auth-login-url=${app.origin}/login`, "--auth-timeout-ms=1500", ...extra], {}).config;

test("the fixture page is login-protected: an anonymous visit is sent to /login", async () => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${app.origin}/dashboard`);
  expect(new URL(page.url()).pathname).toBe("/login");
  await expect(page.locator("#private")).toHaveCount(0);
  await ctx.close();
});

test("form login from environment variables unlocks the protected page", async () => {
  const ctx = await browser.newContext();
  const summary = await Auth.authenticate(ctx, configFor(), envFor(), `${app.origin}/dashboard`);
  expect(summary.mode).toBe("form");
  const page = await ctx.newPage();
  await page.goto(`${app.origin}/dashboard`);
  await expect(page.locator("#private")).toHaveText("Private dashboard");
  await ctx.close();
});

test("wrong password fails closed with AUTH_LOGIN_FAILED and no secret in the message", async () => {
  const ctx = await browser.newContext();
  const bad = { username: user.username, password: "wrong-canary-value" };
  const err = await Auth.authenticate(ctx, configFor(), envFor(bad), `${app.origin}/dashboard`).catch((e) => e);
  expect(err.code).toBe("AUTH_LOGIN_FAILED");
  expect(err.message).not.toContain("wrong-canary-value");
  expect(err.message).not.toContain(user.username);
  const page = await ctx.newPage();
  await page.goto(`${app.origin}/dashboard`);
  expect(new URL(page.url()).pathname).toBe("/login");
  await ctx.close();
});

test("missing form selectors fail closed with AUTH_FORM_NOT_FOUND", async () => {
  const ctx = await browser.newContext();
  const cfg = configFor(["--auth-submit-selector=#does-not-exist"]);
  const err = await Auth.authenticate(ctx, cfg, envFor(), `${app.origin}/dashboard`).catch((e) => e);
  expect(err.code).toBe("AUTH_FORM_NOT_FOUND");
  await ctx.close();
});

test("an explicit success selector is honoured", async () => {
  const ctx = await browser.newContext();
  const cfg = configFor(["--auth-success-selector=#private"]);
  await Auth.authenticate(ctx, cfg, envFor(), `${app.origin}/dashboard`);
  await ctx.close();
  const ctx2 = await browser.newContext();
  const wrong = configFor(["--auth-success-selector=#never-shown"]);
  const err = await Auth.authenticate(ctx2, wrong, envFor(), `${app.origin}/dashboard`).catch((e) => e);
  expect(err.code).toBe("AUTH_LOGIN_FAILED");
  await ctx2.close();
});

test("login can save a storageState that a later run reuses without any credentials", async () => {
  const file = path.join(dir, "state.json");
  const first = await browser.newContext();
  const summary = await Auth.authenticate(first, configFor([`--auth-save-state=${file}`]), envFor(), `${app.origin}/dashboard`);
  expect(summary.savedState).toBe(true);
  await first.close();
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);

  const reuse = Auth.resolve([`--auth-storage-state=${file}`], {}).config;
  const second = await browser.newContext(Auth.contextOptions(reuse));
  const page = await second.newPage();
  await page.goto(`${app.origin}/account`);
  await expect(page.locator("#private")).toBeVisible();
  await second.close();
});

test("a stale storageState is not silently treated as logged in", async () => {
  const file = path.join(dir, "stale.json");
  fs.writeFileSync(file, JSON.stringify({ cookies: [{ name: "sid", value: "not-a-live-session", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" }], origins: [] }), { mode: 0o600 });
  const ctx = await browser.newContext(Auth.contextOptions(Auth.resolve([`--auth-storage-state=${file}`], {}).config));
  const page = await ctx.newPage();
  await page.goto(`${app.origin}/dashboard`);
  expect(new URL(page.url()).pathname).toBe("/login");
  await ctx.close();
});

// End to end through the real CLI. The child is spawned asynchronously so the fixture server keeps serving.
const { spawn } = require("node:child_process");
const root = path.join(__dirname, "..", "..");
function runFalcon(args, env) {
  return new Promise((resolve) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-auth-cli-"));
    const child = spawn(process.execPath, [path.join(root, "falcon.js"), "--no-dashboard", "--max-pages=3", "--budget-ms=60000", ...args], {
      cwd, env: { ...process.env, HEADLESS: "true", CI: "true", ...env },
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    child.on("close", (status) => { fs.rmSync(cwd, { recursive: true, force: true }); resolve({ status, out }); });
  });
}

test("CLI: without auth the crawl never reaches protected pages; with auth it does", async () => {
  test.setTimeout(120000);
  app.hits.length = 0;
  const anon = await runFalcon([`--url=${app.origin}/dashboard`], {});
  expect(anon.status).toBe(0);
  expect(app.hits).not.toContain("GET /account");

  app.hits.length = 0;
  const authed = await runFalcon([`--url=${app.origin}/dashboard`, `--auth-login-url=${app.origin}/login`], envFor());
  expect(authed.status).toBe(0);
  expect(authed.out).toContain("Authenticated for the run (form)");
  expect(app.hits).toContain("POST /login");
  expect(app.hits).toContain("GET /account");
  expect(authed.out).not.toContain(user.password);
  expect(authed.out).not.toContain(user.username);
});

test("CLI: a failed login stops the run with a non-zero exit and leaks nothing", async () => {
  test.setTimeout(120000);
  const bad = { FALCON_AUTH_USERNAME: user.username, FALCON_AUTH_PASSWORD: "wrong-cli-canary" };
  const r = await runFalcon([`--url=${app.origin}/dashboard`, `--auth-login-url=${app.origin}/login`, "--auth-timeout-ms=1500"], bad);
  expect(r.status).not.toBe(0);
  expect(r.out).toContain("Login did not reach");
  expect(r.out).not.toContain("wrong-cli-canary");
});

test("CLI: cross-origin login URLs and argv passwords are refused before any browser work", async () => {
  test.setTimeout(60000);
  const cross = await runFalcon([`--url=${app.origin}/dashboard`, "--auth-login-url=https://evil.example.test/login"], envFor());
  expect(cross.status).toBe(2);
  expect(cross.out).toContain("AUTH_CROSS_ORIGIN");
  const argvSecret = await runFalcon([`--url=${app.origin}/dashboard`, "--auth-password=argv-canary"], {});
  expect(argvSecret.status).toBe(2);
  expect(argvSecret.out).not.toContain("argv-canary");
});

test("CLI: auth is refused (not silently skipped) with --workers", async () => {
  test.setTimeout(60000);
  const r = await runFalcon([`--url=${app.origin}/dashboard`, `--auth-login-url=${app.origin}/login`, "--workers=2"], envFor());
  expect(r.status).toBe(2);
  expect(r.out).toContain("not supported with --workers");
});
