const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Auth = require("../../src/core/Authenticator");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "falcon-auth-"));
const throwsCode = (fn, code) => assert.throws(fn, (e) => e.code === code, `expected ${code}`);

test("no auth flags or env: auth stays off (default unchanged)", () => {
  assert.deepEqual(Auth.resolve(["--no-dashboard"], {}), { ok: true, config: null });
});

test("secret-carrying flags are refused, with or without a value", () => {
  for (const flag of ["--auth-password", "--auth-username", "--auth-token", "--auth-cookie"]) {
    for (const arg of [flag, `${flag}=hunter2-canary`]) {
      const r = Auth.resolve([arg], {});
      assert.equal(r.ok, false);
      assert.equal(r.code, "AUTH_SECRET_ON_ARGV");
      assert.ok(!r.message.includes("hunter2-canary"));
    }
  }
});

test("form login config comes from flags and env var NAMES, not values", () => {
  const r = Auth.resolve(["--auth-login-url=http://127.0.0.1:1/login", "--auth-password-env=APP_PW"], { FALCON_AUTH_SUCCESS_URL: "/dashboard" });
  assert.equal(r.ok, true);
  assert.equal(r.config.passwordEnv, "APP_PW");
  assert.equal(r.config.usernameEnv, "FALCON_AUTH_USERNAME");
  assert.equal(r.config.successUrl, "/dashboard");
  assert.equal(Auth.resolve(["--auth-login-url=http://127.0.0.1:1/login", "--auth-password-env=bad name"], {}).code, "AUTH_BAD_ENV_NAME");
});

test("auth timeout is bounded", () => {
  assert.equal(Auth.resolve(["--auth-login-url=http://127.0.0.1:1/l", "--auth-timeout-ms=100"], {}).code, "AUTH_BAD_TIMEOUT");
  assert.equal(Auth.resolve(["--auth-login-url=http://127.0.0.1:1/l", "--auth-timeout-ms=2000"], {}).config.timeoutMs, 2000);
});

test("incomplete, duplicate and empty options fail closed", () => {
  assert.equal(Auth.resolve(["--auth-success-url=/x"], {}).code, "AUTH_INCOMPLETE");
  assert.equal(Auth.resolve(["--auth-storage-state=a.json", "--auth-save-state=b.json"], {}).code, "AUTH_INCOMPLETE");
  assert.equal(Auth.resolve(["--auth-login-url=http://127.0.0.1/a", "--auth-login-url=http://127.0.0.1/b"], {}).code, "AUTH_DUPLICATE_FLAG");
  assert.equal(Auth.resolve(["--auth-login-url="], {}).code, "AUTH_EMPTY_FLAG");
});

test("credentials are only allowed to reach the same origin over https or loopback", () => {
  const cfg = (loginUrl) => ({ loginUrl });
  Auth.checkOrigins(cfg("https://app.example.test/login"), "https://app.example.test/");
  Auth.checkOrigins(cfg("http://127.0.0.1:8080/login"), "http://127.0.0.1:8080/");
  throwsCode(() => Auth.checkOrigins(cfg("https://evil.example.test/login"), "https://app.example.test/"), "AUTH_CROSS_ORIGIN");
  throwsCode(() => Auth.checkOrigins(cfg("http://app.example.test/login"), "http://app.example.test/"), "AUTH_INSECURE_LOGIN_URL");
  throwsCode(() => Auth.checkOrigins(cfg("https://u:p@app.example.test/login"), "https://app.example.test/"), "AUTH_URL_CREDENTIALS");
  throwsCode(() => Auth.checkOrigins({ loginUrl: "https://app.example.test/login", successUrl: "https://evil.example.test/" }, "https://app.example.test/"), "AUTH_CROSS_ORIGIN");
  throwsCode(() => Auth.checkOrigins(cfg("not a url"), "https://app.example.test/"), "AUTH_BAD_URL");
});

test("storageState file: valid state loads; missing, link, oversized and malformed are refused", () => {
  const dir = tmp();
  const good = path.join(dir, "state.json");
  fs.writeFileSync(good, JSON.stringify({ cookies: [{ name: "sid", value: "x", domain: "127.0.0.1", path: "/" }], origins: [] }), { mode: 0o600 });
  assert.equal(Auth.readStorageState(good).cookies.length, 1);
  assert.deepEqual(Auth.contextOptions({ storageStatePath: good }).storageState.origins, []);
  assert.equal(Auth.contextOptions(null), undefined);
  throwsCode(() => Auth.readStorageState(path.join(dir, "absent.json")), "AUTH_STATE_MISSING");
  const link = path.join(dir, "link.json");
  fs.symlinkSync(good, link);
  throwsCode(() => Auth.readStorageState(link), "AUTH_STATE_UNSAFE");
  throwsCode(() => Auth.readStorageState(dir), "AUTH_STATE_UNSAFE");
  const big = path.join(dir, "big.json");
  fs.writeFileSync(big, "x".repeat(1024 * 1024 + 1));
  throwsCode(() => Auth.readStorageState(big), "AUTH_STATE_TOO_LARGE");
  for (const [name, body] of [["bad.json", "{nope"], ["arr.json", "[]"], ["extra.json", JSON.stringify({ cookies: [], token: "t" })], ["shape.json", JSON.stringify({ cookies: "no" })]]) {
    const f = path.join(dir, name);
    fs.writeFileSync(f, body);
    throwsCode(() => Auth.readStorageState(f), "AUTH_STATE_INVALID");
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("saved state is owner-only and is never written through a link", async () => {
  const dir = tmp();
  const ctx = { storageState: async () => ({ cookies: [{ name: "sid", value: "canary", domain: "127.0.0.1", path: "/" }], origins: [] }) };
  const out = path.join(dir, "nested", "state.json");
  await Auth.saveState(ctx, out);
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(out, "utf8")).cookies[0].value, "canary");
  const target = path.join(dir, "real.json");
  fs.writeFileSync(target, "{}");
  const link = path.join(dir, "link.json");
  fs.symlinkSync(target, link);
  await assert.rejects(() => Auth.saveState(ctx, link), (e) => e.code === "AUTH_STATE_UNSAFE");
  assert.equal(fs.readFileSync(target, "utf8"), "{}");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("form login without credentials in the environment fails closed and names only the variables", async () => {
  const config = Auth.resolve(["--auth-login-url=http://127.0.0.1:1/login"], {}).config;
  await assert.rejects(() => Auth.login({ newPage: async () => { throw new Error("must not open a page"); } }, config, {}, "http://127.0.0.1:1/"), (e) => {
    assert.equal(e.code, "AUTH_CREDENTIALS_MISSING");
    assert.match(e.message, /FALCON_AUTH_USERNAME/);
    return true;
  });
});
