#!/usr/bin/env node
"use strict";

/**
 * packed-proof.js — Card PROOF, section T. Runs the actual installed tarball
 * (never the checkout's own falcon.js) through:
 *   T1 — a four-test, one-retry native Playwright suite, twice (JSON-only,
 *        then with Falcon's reporter added), comparing native results.
 *   T2 — the installed fixture/extend() against a loopback page: a
 *        resolvable allowed-origin target and a disallowed-origin target.
 *   T3/T4 — the strict-checkout fixture run against the installed falcon.js
 *        (via the test-only `falconPath` parameter), covering ALLOW/0,
 *        BLOCK/1 and refusal/2. HOLD/3 and BLOCK/4 are unit-level only —
 *        see tests/unit/ReportManagerExitCode.check.js.
 *
 * Usage:
 *   node scripts/release/packed-proof.js
 *   node scripts/release/packed-proof.js --tarball=<path> --sha512=<128 hex>
 *
 * Exit code: non-zero if any cell FAILs, or if fewer than the expected named
 * legs ran (prints expected vs actual leg lists in that case).
 */
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const { spawn, spawnSync, execFileSync } = require("node:child_process");

const {
  buildTarball, childEnv, npmInstall, emptyNpmUserConfig, cell, summarize,
} = require("./consumer-smoke");

const root = path.resolve(__dirname, "..", "..");

// Every leg this script must produce, in order. CI (and this script itself)
// fails loudly if the actual set is shorter or different, instead of a
// silently shrunk summary passing.
const EXPECTED_LEGS = [
  "t1-all-green-control", "t1-same-native-result", "t1-expected-counts",
  "t1-three-failed-attempts", "t1-actual-version", "t1-observer-evidence", "t1-no-raw-marker-echo",
  "t2-resolvable-target-evidence", "t2-zero-match-no-evidence", "t2-duplicate-match-no-evidence",
  "t2-disallowed-origin-no-evidence",
  "t3-t4-installed-cli", "t3-t4-allow", "t3-t4-block-wrong-value", "t3-t4-refusal-expired",
];

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

/** Installs Falcon + a Playwright test runner into a fresh consumer dir and
 * returns the installed, realpath-checked falcon.js. T3/T4 inject this path
 * into the strict-checkout fixture (a test-only parameter, never an env var
 * or production override) so the judged CLI is genuinely the packed
 * tarball. */
async function installConsumer(scratch, override) {
  const { tarball } = await buildTarball(scratch, override);
  const dir = path.join(scratch, "consumer");
  await fsp.mkdir(dir, { recursive: true });
  const userconfig = emptyNpmUserConfig(scratch);
  execFileSync("npm", ["init", "-y"], { cwd: dir, stdio: "ignore" });
  npmInstall(["-D", "@playwright/test@1.66.1"], dir, userconfig);
  npmInstall([tarball], dir, userconfig);
  const pkgRoot = fs.realpathSync(path.join(dir, "node_modules", "falcon-automation"));
  const falconPath = fs.realpathSync(path.join(pkgRoot, "falcon.js"));
  if (!falconPath.startsWith(pkgRoot + path.sep)) {
    throw new Error(`installed falcon.js resolved outside the package root: ${falconPath}`);
  }
  return { dir, falconPath, userconfig };
}

/** A real Chromium every native run in this script needs. Locally,
 * FALCON_SYSTEM_CHROME stands in via a NODE_OPTIONS shim (childEnv() drops
 * NODE_OPTIONS by design, so callers must merge the returned env explicitly
 * into every child — Playwright runs and strict-checkout runs alike).
 * Without it, this installs the real browser once into the consumer
 * (--with-deps under CI), same as consumer-smoke.js's installBrowser. */
async function ensureBrowser(consumerDir) {
  const chromePath = process.env.FALCON_SYSTEM_CHROME;
  if (chromePath) {
    // A local rehearsal only: CI must prove the pinned browser.
    if (process.env.CI) throw new Error("FALCON_SYSTEM_CHROME is refused under CI: unset it to use the pinned browser");
    process.stdout.write("browser mode: system Chrome (local rehearsal, not pinned-browser proof)\n");
    const file = path.join(consumerDir, "system-chrome-shim.js");
    fs.writeFileSync(file, `
    const { chromium } = require(${JSON.stringify(require.resolve("playwright-core", { paths: [consumerDir] }))});
    const proto = Object.getPrototypeOf(chromium);
    const original = proto.launch;
    proto.launch = function (options = {}) {
      return original.call(this, { ...options, executablePath: ${JSON.stringify(chromePath)} });
    };
    `);
    return { mode: "system-chrome", env: { NODE_OPTIONS: `--require ${file}` } };
  }
  execFileSync("npx", ["--no-install", "playwright", "install", ...(process.env.CI ? ["--with-deps"] : []), "chromium"],
    { cwd: consumerDir, stdio: "inherit", env: childEnv() });
  return { mode: "downloaded", env: {} };
}

/** A fresh scratch dir sharing the consumer's node_modules (symlinked, like
 * FALCON_OBSERVER_CONSUMER in tests/regression/observer-run.check.cjs), so
 * each native run starts from a clean test file / config / marker state. */
function sandboxDir(consumerNodeModules) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-packed-proof-"));
  fs.symlinkSync(consumerNodeModules, path.join(dir, "node_modules"));
  return dir;
}

function runPlaywright(dir, timeout = 120000, extraEnv = {}) {
  return spawnSync(process.execPath, [path.join(dir, "node_modules/playwright/cli.js"), "test"],
    { cwd: dir, encoding: "utf8", timeout, env: { ...childEnv(), ...extraEnv } });
}

/** Async: T2's loopback server lives in this process, so spawnSync would
 * block the event loop and the page could never load. */
function runPlaywrightAsync(dir, timeout, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(dir, "node_modules/playwright/cli.js"), "test"],
      { cwd: dir, stdio: "ignore", timeout, env: { ...childEnv(), ...extraEnv } });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status }));
  });
}

// T1 ------------------------------------------------------------------------

// The marker is placed as "password=<value>" — not a bare title string — so
// it lands in Falcon's own secret-redaction path (src/core/integration/Reporter.js's
// REDACTIONS, the same password=... pattern tests/regression/observer-run.check.cjs's
// CANARY relies on), proving the observer artifact actually redacts it rather
// than merely never being asked to carry it.
function t1Spec(markerFile, marker) {
  return `import { test, expect } from "@playwright/test";
import fs from "node:fs";
test("passes", async ({ page }) => {
  await page.setContent("<p>ok</p>");
  await expect(page.locator("p")).toHaveText("ok");
});
test("flaky password=${marker}", async () => {
  if (!fs.existsSync(${JSON.stringify(markerFile)})) {
    fs.writeFileSync(${JSON.stringify(markerFile)}, "1");
    throw new Error("first attempt fails");
  }
});
test("persistent failure", async () => { throw new Error("always fails"); });
test.skip("skipped", async () => {});
`;
}

function runT1Suite(dir, withReporter, markerFile, marker, browserEnv) {
  fs.writeFileSync(path.join(dir, "suite.spec.ts"), t1Spec(markerFile, marker));
  const reporters = [["json", { outputFile: "native.json" }]];
  if (withReporter) reporters.push(["falcon-automation/reporter"]);
  fs.writeFileSync(path.join(dir, "playwright.config.js"),
    `module.exports = { testDir: ".", retries: 1, workers: 1, reporter: ${JSON.stringify(reporters)} };\n`);
  const child = runPlaywright(dir, 120000, browserEnv);
  const native = JSON.parse(fs.readFileSync(path.join(dir, "native.json"), "utf8"));
  const specs = native.suites.flatMap((s) => s.specs).map((s) => ({
    id: s.id, title: s.title,
    results: s.tests.flatMap((t) => t.results.map((r) => [r.status, r.retry])),
  }));
  const { expected, unexpected, flaky, skipped } = native.stats;
  return { status: child.status, stdout: child.stdout || "", specs, stats: { expected, unexpected, flaky, skipped }, version: native.config.version };
}

async function runT1(consumerNodeModules, browserEnv = {}) {
  const cells = [];
  const marker = crypto.randomBytes(8).toString("hex"); // generated at runtime; never printed

  // All-green control: one green test must still exit 0 in this harness.
  const control = sandboxDir(consumerNodeModules);
  try {
    fs.writeFileSync(path.join(control, "ctrl.spec.ts"),
      `import { test, expect } from "@playwright/test";
test("green", async ({ page }) => { await page.setContent("<p>ok</p>"); await expect(page.locator("p")).toHaveText("ok"); });
`);
    fs.writeFileSync(path.join(control, "playwright.config.js"),
      `module.exports = { testDir: ".", reporter: [["json", { outputFile: "native.json" }]] };\n`);
    const c = runPlaywright(control, 120000, browserEnv);
    cells.push(cell("t1-all-green-control", c.status === 0 ? "PASS" : "FAIL", `exit ${c.status}; ${(c.stdout || "") + (c.stderr || "")}`.slice(0, 800)));
  } finally {
    fs.rmSync(control, { recursive: true, force: true });
  }

  let off, on, onObserverRaw = "", observerFiles = [], observerParsed = null, observerParseError = "";
  for (const withReporter of [false, true]) {
    const dir = sandboxDir(consumerNodeModules);
    try {
      const result = runT1Suite(dir, withReporter, path.join(dir, "marker"), marker, browserEnv);
      if (withReporter) {
        on = result;
        const observerDir = path.join(dir, ".falcon", "observer");
        if (fs.existsSync(observerDir)) {
          observerFiles = fs.readdirSync(observerDir);
          if (observerFiles.length === 1) {
            onObserverRaw = fs.readFileSync(path.join(observerDir, observerFiles[0]), "utf8");
            try {
              observerParsed = JSON.parse(onObserverRaw);
            } catch (error) {
              observerParseError = error.message;
            }
          }
        }
      } else {
        off = result;
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const sameShape = off.status === 1 && on.status === 1
    && JSON.stringify(off.specs) === JSON.stringify(on.specs)
    && JSON.stringify(off.stats) === JSON.stringify(on.stats);
  cells.push(cell("t1-same-native-result", sameShape ? "PASS" : "FAIL",
    `off=${JSON.stringify(off.stats)} on=${JSON.stringify(on.stats)}`));

  const statsOk = off.stats.expected === 1 && off.stats.unexpected === 1
    && off.stats.flaky === 1 && off.stats.skipped === 1;
  cells.push(cell("t1-expected-counts", statsOk ? "PASS" : "FAIL", JSON.stringify(off.stats)));

  const failedAttempts = off.specs.flatMap((s) => s.results).filter(([status]) => status === "failed").length;
  cells.push(cell("t1-three-failed-attempts", failedAttempts === 3 ? "PASS" : "FAIL", `failedAttempts=${failedAttempts}`));

  cells.push(cell("t1-actual-version", on.version && on.version !== "unknown" ? "PASS" : "FAIL", on.version || "missing"));

  // Exactly one observer file must exist, parse as JSON, and record the
  // three failed attempts of the suite (the flaky test's first attempt, plus
  // the persistent-failure test's two attempts under retries:1).
  const recordedFailures = Array.isArray(observerParsed?.failures) ? observerParsed.failures.length : -1;
  const observerOk = observerFiles.length === 1 && observerParsed !== null && recordedFailures === 3;
  cells.push(cell("t1-observer-evidence", observerOk ? "PASS" : "FAIL",
    `files=${observerFiles.length}; parsed=${observerParsed !== null}; parseError=${observerParseError}; recordedFailures=${recordedFailures}`));

  // The redaction marker is in the real native artifact (test title); it must
  // never reach this script's own stdout, and Falcon's observer JSON must not
  // carry it either — mirrors tests/regression/observer-run.check.cjs's CANARY check.
  // Native Playwright's own terminal output legitimately prints the failing
  // test's title (that's the native artifact, unredacted, outside Falcon's
  // control) — the thing this leg actually proves is that Falcon's own
  // observer report redacted the marker before writing it, and that nothing
  // this script itself prints (cell details, going to this script's stdout)
  // carries the raw marker through. No observer content at all is not proof
  // of redaction — it must FAIL, not read as a vacuous pass.
  const hasObserverContent = onObserverRaw.length > 0;
  const markerEchoed = onObserverRaw.includes(marker);
  cells.push(cell("t1-no-raw-marker-echo", hasObserverContent && !markerEchoed ? "PASS" : "FAIL",
    !hasObserverContent ? "no observer content captured" : markerEchoed
      ? "marker found unredacted in Falcon's observer report" : "redacted in observer report"));

  return cells;
}

// T2 --------------------------------------------------------------------

async function runT2(consumerNodeModules, browserEnv = {}) {
  const cells = [];
  const { start } = require(path.join(root, "scripts", "fixture", "server"));
  const server = await start({ port: await freePort() });
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = sandboxDir(consumerNodeModules);
  try {
    const spec = `const { test: base } = require("@playwright/test");
const { extend } = require("falcon-automation/fixture");
const test = extend(base);
test.use({ falconTargetEvidence: true, falconAllowedOrigins: ["${base}"] });
test("resolvable target", async ({ page, targetEvidence }) => {
  await page.goto("${base}/p/1");
  await targetEvidence(page.locator("#title"));
  await page.locator("#does-not-exist").click({ timeout: 500 });
});
test("zero-match target", async ({ page, targetEvidence }) => {
  await page.goto("${base}/p/1");
  try { await targetEvidence(page.locator("#zero-match-nonexistent")); } catch { /* expected: no match */ }
  await page.locator("#does-not-exist").click({ timeout: 500 });
});
test("duplicate-match target", async ({ page, targetEvidence }) => {
  await page.goto("${base}/p/1");
  try { await targetEvidence(page.locator("a")); } catch { /* expected: more than one match */ }
  await page.locator("#does-not-exist").click({ timeout: 500 });
});
test("disallowed origin", async ({ page, targetEvidence }) => {
  await page.route("https://blocked.invalid/**", (r) => r.fulfill({ contentType: "text/html", body: "<p id=t>x</p>" }));
  await page.goto("https://blocked.invalid/");
  try { await targetEvidence(page.locator("#t")); } catch { /* a refusal here is fine */ }
  await page.locator("#does-not-exist").click({ timeout: 500 });
});
`;
    fs.writeFileSync(path.join(dir, "t2.spec.js"), spec);
    fs.writeFileSync(path.join(dir, "playwright.config.js"),
      `module.exports = { testDir: ".", reporter: [["falcon-automation/reporter", { allowedOrigins: ["${base}"] }]] };\n`);
    const r = await runPlaywrightAsync(dir, 60000, browserEnv);
    const observerDir = path.join(dir, ".falcon", "observer");
    const [file] = fs.existsSync(observerDir) ? fs.readdirSync(observerDir) : [];
    const report = file ? JSON.parse(fs.readFileSync(path.join(observerDir, file), "utf8")) : { failures: [] };
    // Both must have failed for the intended, scripted reason (#does-not-exist
    // never resolving) — not a browser launch error, which would otherwise
    // read as a false "no evidence" pass for the disallowed-origin leg.
    const launchError = (f) => !f || /browserType\.launch/.test(f.message || "");
    const resolvable = report.failures.find((f) => f.title === "resolvable target");
    const resolvableOk = resolvable && !launchError(resolvable) && resolvable.evidence?.length > 0;
    cells.push(cell("t2-resolvable-target-evidence", resolvableOk ? "PASS" : "FAIL",
      `exit=${r.status}; ${JSON.stringify(resolvable || {})}`.slice(0, 800)));
    const zeroMatch = report.failures.find((f) => f.title === "zero-match target");
    const zeroMatchOk = zeroMatch && !launchError(zeroMatch) && (!zeroMatch.evidence || zeroMatch.evidence.length === 0);
    cells.push(cell("t2-zero-match-no-evidence", zeroMatchOk ? "PASS" : "FAIL",
      `exit=${r.status}; ${JSON.stringify(zeroMatch || {})}`.slice(0, 800)));
    const duplicateMatch = report.failures.find((f) => f.title === "duplicate-match target");
    const duplicateMatchOk = duplicateMatch && !launchError(duplicateMatch) && (!duplicateMatch.evidence || duplicateMatch.evidence.length === 0);
    cells.push(cell("t2-duplicate-match-no-evidence", duplicateMatchOk ? "PASS" : "FAIL",
      `exit=${r.status}; ${JSON.stringify(duplicateMatch || {})}`.slice(0, 800)));
    const disallowed = report.failures.find((f) => f.title === "disallowed origin");
    const noEvidence = disallowed && !launchError(disallowed) && (!disallowed.evidence || disallowed.evidence.length === 0);
    cells.push(cell("t2-disallowed-origin-no-evidence", noEvidence ? "PASS" : "FAIL",
      `exit=${r.status}; ${JSON.stringify(disallowed || {})}`.slice(0, 800)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
  return cells;
}

// T3/T4 -------------------------------------------------------------------

async function runT3T4(falconPath, browserEnv = {}) {
  const cells = [];
  const strictFixture = require(path.join(root, "tests", "fixtures", "strict-checkout", "project"));
  await strictFixture.startStore();
  const cleanups = [];
  const cleanup = (fn) => cleanups.push(fn);
  try {
    // T3/T4 must prove the CLI they actually ran is the installed one, not
    // this checkout's own falcon.js — its own check, independent of
    // installConsumer()'s construction-time guard.
    const realFalconPath = fs.realpathSync(falconPath);
    const sep = path.sep;
    const underPackage = realFalconPath.includes(`${sep}node_modules${sep}falcon-automation${sep}`)
      && path.basename(realFalconPath) === "falcon.js"
      && realFalconPath !== fs.realpathSync(path.join(root, "falcon.js"));
    cells.push(cell("t3-t4-installed-cli", underPackage ? "PASS" : "FAIL", realFalconPath));
    {
      const p = await strictFixture.project(cleanup, { falconPath });
      const r = await p.strict([], { env: browserEnv });
      const ok = r.code === 0 && p.report().strictDecision.decision === "ALLOW"
        && Object.keys(p.report().strictDecision.counts || {}).length > 0;
      cells.push(cell("t3-t4-allow", ok ? "PASS" : "FAIL", r.out.slice(-500)));
    }
    {
      const p = await strictFixture.project(cleanup, { falconPath });
      await p.fault("wrong-amount");
      const r = await p.strict([], { env: browserEnv });
      const decision = p.report().strictDecision;
      const reasons = JSON.stringify(decision?.reasons || []);
      const ok = r.code === 1 && decision?.decision === "BLOCK" && reasons.includes("WRONG_VALUE");
      cells.push(cell("t3-t4-block-wrong-value", ok ? "PASS" : "FAIL", `exit=${r.code} decision=${JSON.stringify(decision)}; ${r.out.slice(-500)}`));
    }
    {
      const p = await strictFixture.project(cleanup, { falconPath });
      p.write({ expiresAt: new Date(Date.now() - 1000).toISOString() });
      const r = await p.strict([], { env: browserEnv });
      cells.push(cell("t3-t4-refusal-expired", r.code === 2 ? "PASS" : "FAIL", `exit=${r.code}`));
    }
  } finally {
    for (const fn of cleanups.reverse()) { try { fn(); } catch { /* best effort */ } }
    await strictFixture.stopStore();
  }
  return cells;
}

/** Exported so tests/regression/packed-proof.check.cjs can prove the
 * incomplete-matrix contract without a real install: fewer than the
 * expected named legs must never read as a pass. */
function checkLegsComplete(actualNames, expected = EXPECTED_LEGS) {
  const missing = expected.filter((n) => !actualNames.includes(n));
  return { ok: missing.length === 0, missing };
}

async function main() {
  const args = process.argv.slice(2);
  const tarballArg = args.find((a) => a.startsWith("--tarball="));
  const sha512Arg = args.find((a) => a.startsWith("--sha512="));
  if (Boolean(tarballArg) !== Boolean(sha512Arg)) {
    process.stderr.write("--tarball and --sha512 must both be supplied, or neither\n");
    process.exitCode = 2;
    return;
  }
  const override = tarballArg
    ? { tarball: tarballArg.slice("--tarball=".length), sha512: sha512Arg.slice("--sha512=".length) }
    : undefined;

  // T3/T4's signing key pair is generated per project() call inside
  // tests/fixtures/strict-checkout/project.js (operatorKey()), in its own
  // 0700 mkdtemp outside the repo and the consumer, removed via its own
  // cleanup — nothing to generate or hold open here.
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "falcon-packed-proof-root-"));

  let cells = [];
  try {
    const { dir, falconPath } = await installConsumer(scratch, override);
    const browser = await ensureBrowser(dir);
    cells = cells.concat(await runT1(path.join(dir, "node_modules"), browser.env));
    cells = cells.concat(await runT2(path.join(dir, "node_modules"), browser.env));
    cells = cells.concat(await runT3T4(falconPath, browser.env));
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }

  const actualNames = cells.map((c) => c.name);
  const { ok, missing } = checkLegsComplete(actualNames);
  if (!ok) {
    process.stderr.write(`packed-proof: expected legs ${JSON.stringify(EXPECTED_LEGS)}\n`);
    process.stderr.write(`packed-proof: actual legs   ${JSON.stringify(actualNames)}\n`);
    process.stderr.write(`packed-proof: missing       ${JSON.stringify(missing)}\n`);
    cells.push(cell("legs-complete", "FAIL", `missing: ${missing.join(", ")}`));
  }
  process.exitCode = summarize(cells);
}

module.exports = {
  installConsumer, sandboxDir, ensureBrowser, runT1, runT2, runT3T4, EXPECTED_LEGS, checkLegsComplete,
};

if (require.main === module) {
  main().catch((error) => { process.stderr.write(`${error.stack || error.message}\n`); process.exitCode = 1; });
}
