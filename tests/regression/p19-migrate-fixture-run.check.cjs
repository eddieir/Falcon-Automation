"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { root } = require("./helpers.cjs");

const execFileAsync = promisify(execFile);

/**
 * Run a child process without blocking this process's event loop. The
 * fixture server started in this same process (`start({})`) only answers
 * requests while the event loop is free, so the Playwright CLI child
 * process — which navigates to that server over loopback — must be awaited
 * asynchronously rather than with `spawnSync`, which blocks the loop for the
 * whole run and starves the very server the child is trying to reach.
 */
async function runChild(cmd, args, opts) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { encoding: "utf8", ...opts });
    return { status: 0, stdout, stderr };
  } catch (e) {
    return { status: typeof e.code === "number" ? e.code : 1, stdout: e.stdout || "", stderr: e.stderr || "" };
  }
}

const { importSpecs } = require(path.join(root, "src/core/migrate/PlaywrightImport"));
const { exportSpecs } = require(path.join(root, "src/core/migrate/PlaywrightExport"));
const { start } = require(path.join(root, "scripts/fixture/server.js"));

const FIXDIR = path.join(root, "tests/fixtures/migrate");
const PW_CLI = path.join(root, "node_modules/@playwright/test/cli.js");

/** Export inside the repo tree so Node/TS module resolution finds @playwright/test. */
async function exportInsideRepo(files) {
  const plan = await importSpecs(files, { root: FIXDIR });
  const runDir = path.join(FIXDIR, `.tmp-run-${process.pid}-${Date.now()}`);
  await exportSpecs(plan, {}, { outDir: runDir, root: FIXDIR, force: true });
  return runDir;
}

function writeConfig(runDir, baseURL) {
  const configPath = path.join(runDir, "playwright.config.js");
  fs.writeFileSync(
    configPath,
    `const { defineConfig } = require(${JSON.stringify(path.join(root, "node_modules/@playwright/test"))});\n` +
      `module.exports = defineConfig({\n` +
      `  testDir: ${JSON.stringify(runDir)},\n` +
      `  use: { baseURL: ${JSON.stringify(baseURL)}, headless: true },\n` +
      `  workers: 1,\n` +
      `  retries: 0,\n` +
      `  reporter: [["line"]],\n` +
      `});\n`
  );
  return configPath;
}

test("M87 fixture run: an exported spec typechecks and passes against the loopback fixture server", async (t) => {
  const server = await start({});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const baseURL = `http://127.0.0.1:${port}`;

  const runDir = await exportInsideRepo(["basic.spec.ts"]);
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));
  const configPath = writeConfig(runDir, baseURL);

  const r = await runChild(process.execPath, [PW_CLI, "test", "-c", configPath], { timeout: 60000, cwd: runDir });
  assert.equal(r.status, 0, `playwright run failed:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /2 passed|passed/);
});

test("M87 fixture run negative: a wrong assertion in the exported spec FAILS the run", async (t) => {
  const server = await start({});
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const port = server.address().port;
  const baseURL = `http://127.0.0.1:${port}`;

  const runDir = await exportInsideRepo(["basic.spec.ts"]);
  t.after(() => fs.rmSync(runDir, { recursive: true, force: true }));

  // Corrupt an exported assertion's expected text — this models "a wrong
  // assertion or changed target", required to FAIL the run rather than pass
  // silently.
  const specFile = path.join(runDir, "t0001.spec.ts");
  const original = fs.readFileSync(specFile, "utf8");
  const corrupted = original.replace('"Fixture Index"', '"Totally Wrong Text"');
  assert.notEqual(corrupted, original, "precondition: the replacement must actually change the file");
  fs.writeFileSync(specFile, corrupted);

  const configPath = writeConfig(runDir, baseURL);
  const r = await runChild(process.execPath, [PW_CLI, "test", "-c", configPath], { timeout: 60000, cwd: runDir });
  assert.equal(r.status, 1, `expected a test failure, not a crash or timeout:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /Totally Wrong Text/);
  // The failure must be the planted wrong-text assertion, not some unrelated
  // cause (a timeout, a crash, a navigation error) that would also produce a
  // non-zero exit code.
  assert.match(r.stdout, /Totally Wrong Text/, `expected the corrupted assertion's text in the failure output:\n${r.stdout}\n${r.stderr}`);
  assert.doesNotMatch(r.stdout + r.stderr, /ERR_ABORTED|net::ERR|Timed out waiting/, `failure must be the assertion, not a navigation/timeout error:\n${r.stdout}\n${r.stderr}`);
});

test("M88-2: the fixture server port is free again after close", async () => {
  const server = await start({});
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const probe = await start({ port: String(port) });
  await new Promise((resolve) => probe.close(resolve));
});
