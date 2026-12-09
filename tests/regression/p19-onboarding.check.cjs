"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawnSync } = require("node:child_process");
const { root, temp } = require("./helpers.cjs");
const { run, checkSetup, childEnv } = require(path.join(root, "scripts/onboarding/demo.js"));

const CLI = path.join(root, "scripts/onboarding/demo.js");
const leftovers = () => fs.readdirSync(root).filter((name) => name.startsWith(".falcon-demo-"));

test("demo passes with no API key and cleans up", () => {
  const env = { ...process.env, OPENAI_API_KEY: "", OPENAI_BASE_URL: "http://192.0.2.1" };
  const r = spawnSync(process.execPath, [CLI], { encoding: "utf8", env, timeout: 150000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /2 passed/);
  assert.match(r.stdout, /Demo passed in [\d.]+s on Node/);
  assert.deepEqual(leftovers(), []);
});

test("a spec that leaves the loopback fixture fails", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "external.spec.ts"),
    'import { test } from "@playwright/test";\ntest("external", async ({ page }) => { await page.goto("http://example.com/"); });\n');
  assert.equal(await run({ specDir: dir, spec: "external.spec.ts", output: "ignore" }), 1);
});

test("setup problems name the cause and the troubleshooting anchor", () => {
  const doc = fs.readFileSync(path.join(root, "docs/TROUBLESHOOTING.md"), "utf8");
  const cases = [
    [{ nodeVersion: "20.1.0" }, "node-version"],
    [{ resolve: () => { throw new Error("missing"); } }, "missing-dependencies"],
    [{ browserPath: path.join(root, "no-such-browser") }, "missing-browser"],
  ];
  for (const [options, anchor] of cases) {
    assert.throws(() => checkSetup(options), new RegExp(`TROUBLESHOOTING\\.md#${anchor}`));
    assert.ok(doc.includes(`<a id="${anchor}"></a>`), `${anchor} is documented`);
  }
  assert.ok(doc.includes('<a id="port-in-use"></a>'));
});

test("a busy port and an unknown argument exit 2", async (t) => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, "127.0.0.1", resolve));
  t.after(() => blocker.close());
  const busy = spawnSync(process.execPath, [CLI, `--port=${blocker.address().port}`], { encoding: "utf8", timeout: 30000 });
  assert.equal(busy.status, 2);
  assert.match(busy.stderr, /already in use[\s\S]*#port-in-use/);
  const unknown = spawnSync(process.execPath, [CLI, "--nope"], { encoding: "utf8", timeout: 30000 });
  assert.equal(unknown.status, 2);
});

test("the browser run inherits no keys, tokens or proxies", () => {
  const env = childEnv({ PATH: "/bin", OPENAI_API_KEY: "x", DASHBOARD_TOKEN: "x", HTTPS_PROXY: "x", PLAYWRIGHT_BROWSERS_PATH: "/b" });
  assert.deepEqual(Object.keys(env).sort(), ["PATH", "PLAYWRIGHT_BROWSERS_PATH"]);
});

test("CI runs the cold-start demo on Node 22 and 24, and the container recipe has its ignore file", () => {
  const ci = fs.readFileSync(path.join(root, ".github", "workflows", "ci.yml"), "utf8");
  const job = ci.slice(ci.indexOf("\n  onboarding-demo:"), ci.indexOf("\n  browser-engines:"));
  assert.ok(job.length > 100, "onboarding-demo job exists");
  assert.match(job, /node: \["22", "24"\]/);
  assert.match(job, /npm run demo/);
  assert.doesNotMatch(job, /cache: npm/, "a cold start must not use the npm cache");
  const ignore = fs.readFileSync(path.join(root, ".dockerignore"), "utf8");
  for (const line of [".env", "node_modules", ".git"]) assert.ok(ignore.split("\n").includes(line), `${line} is ignored`);
  const dockerfile = fs.readFileSync(path.join(root, "Dockerfile.demo"), "utf8");
  assert.match(dockerfile, /playwright:v1\.65\.1-noble@sha256:[0-9a-f]{64}/, "the base image is pinned by digest");
});
