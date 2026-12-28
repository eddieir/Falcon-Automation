#!/usr/bin/env node
"use strict";

/**
 * Card B4 — rehearses a packaged install/upgrade in a disposable consumer
 * project. Never touches the real registry name/version; the tarball under
 * test is always built fresh from the working tree by scripts/release/npm-stage.js.
 *
 * Two modes:
 *   --playwright=1.65|1.66   peer-matrix leg: pack, install next to that
 *                            @playwright/test minor, confirm one Playwright
 *                            copy, run a local-fixture sample, confirm an
 *                            optional feature names its missing dependency.
 *   --rollback               upgrade/rollback leg: 1.2.1 -> 1.2.2 -> the
 *                            staged candidate -> back to 1.2.2, all read
 *                            against one copied run-history state fixture.
 *                            Needs the real registry for the old versions,
 *                            so it only runs where that is reachable
 *                            (hosted CI); offline it reports PENDING, never PASS.
 *
 * Usage:
 *   node scripts/release/consumer-smoke.js --playwright=1.65
 *   node scripts/release/consumer-smoke.js --rollback
 *
 * Exit code: 0 unless a cell is FAIL. PENDING cells (no network, no browser)
 * never flip a cell to PASS and are printed plainly in the summary.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { execFileSync, spawn } = require("node:child_process");

const root = path.resolve(__dirname, "..", "..");

function cell(name, status, detail) {
  if (!["PASS", "FAIL", "PENDING"].includes(status)) throw new Error(`bad cell status: ${status}`);
  return { name, status, detail: detail || "" };
}

/** Builds the exact publishable tree (card R1's stage) and packs it. Returns {tarball, sha512}. */
async function buildTarball(outDir) {
  const { stage } = require("./npm-stage");
  const staged = await stage(path.join(outDir, "stage"));
  const packed = JSON.parse(execFileSync("npm", ["pack", "--silent", "--json", "--ignore-scripts"], {
    cwd: staged, encoding: "utf8",
  }))[0];
  const tarball = path.join(staged, packed.filename);
  const { sha512 } = require("./verify-package");
  return { tarball, sha512: sha512(tarball), staged };
}

/** Only what a local, offline run needs: no provider keys, tokens or proxy settings (mirrors scripts/onboarding/demo.js). */
function childEnv(env = process.env) {
  const keep = /^(PATH|HOME|USERPROFILE|LOCALAPPDATA|SYSTEMROOT|TEMP|TMP|TMPDIR|CI|PLAYWRIGHT_.*|FALCON_SYSTEM_CHROME)$/i;
  return Object.fromEntries(Object.entries(env).filter(([name]) => keep.test(name)));
}

function run(cmd, args, options = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", ...options });
}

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

/** A small shim so a local rehearsal can launch system Chrome instead of downloading a browser. */
function systemChromeShimPath(dir, chromePath) {
  const file = path.join(dir, "system-chrome-shim.js");
  fs.writeFileSync(file, `
    const { chromium } = require(${JSON.stringify(require.resolve("playwright-core", { paths: [dir] }))});
    const proto = Object.getPrototypeOf(chromium);
    const original = proto.launch;
    proto.launch = function (options = {}) {
      return original.call(this, { ...options, executablePath: ${JSON.stringify(chromePath)} });
    };
  `);
  return file;
}

async function installConsumer({ tarball, playwrightVersion, dir }) {
  run("npm", ["init", "-y"], { cwd: dir, stdio: "ignore" });
  run("npm", ["install", "-D", `@playwright/test@${playwrightVersion}`], {
    cwd: dir, stdio: "ignore", env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" },
  });
  run("npm", ["install", tarball], { cwd: dir, stdio: "ignore" });
}

function onePlaywrightCopy(dir) {
  let out;
  try {
    out = run("npm", ["ls", "playwright", "--parseable", "--all"], { cwd: dir });
  } catch (error) {
    out = error.stdout || "";
  }
  return out.split("\n").filter((l) => l.endsWith(`${path.sep}node_modules${path.sep}playwright`)).length;
}

async function installBrowser(dir, playwrightVersion) {
  const chromePath = process.env.FALCON_SYSTEM_CHROME;
  if (chromePath) {
    // Local, offline rehearsal: no browser download, system Chrome stands in for it.
    return { mode: "system-chrome", shim: systemChromeShimPath(dir, chromePath) };
  }
  try {
    run("npx", ["--no-install", "playwright", "install", ...(process.env.CI ? ["--with-deps"] : []), "chromium"], { cwd: dir, stdio: "ignore" });
    return { mode: "downloaded" };
  } catch (error) {
    return { mode: "unavailable", error: String(error.message || error) };
  }
}

async function runSample({ dir, fixtureUrl, browser }) {
  const bin = path.join(dir, "node_modules", ".bin", "falcon");
  const env = childEnv();
  if (browser.mode === "system-chrome") env.NODE_OPTIONS = `--require ${browser.shim}`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, "--no-dashboard", `--url=${fixtureUrl}`, "--single-page"], {
      cwd: dir, env, timeout: 120000,
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
  });
}

function checkOptionalFeatureNaming(dir) {
  const pkgRoot = path.join(dir, "node_modules", "falcon-automation");
  const mod = path.join(pkgRoot, "src", "core", "migrate", "PlaywrightImport.js");
  // Run out-of-process: the consumer project has no "typescript" of its own,
  // so the optional-dependency message must name it, never crash opaquely.
  // The importer stats the spec before it loads typescript, so the file must exist.
  fs.writeFileSync(path.join(dir, "x.spec.ts"), "");
  const code = `
    const { importSpecs } = require(${JSON.stringify(mod)});
    importSpecs(["x.spec.ts"], { root: ${JSON.stringify(dir)} })
      .then(() => { process.stdout.write("NO_ERROR"); })
      .catch((e) => { process.stdout.write(e.message); });
  `;
  const out = run(process.execPath, ["-e", code], { cwd: dir });
  return out;
}

/** B4.2: the installed package carries the npm README, the licence notices, no
 * site/ or private harness files, and its on-disk files match the tarball exactly. */
function checkPublishContents(consumerDir, tarballSha512) {
  const pkgDir = path.join(consumerDir, "node_modules", "falcon-automation");
  const npmReadme = fs.readFileSync(path.join(root, "docs", "npm", "README.md"), "utf8");
  const installedReadme = fs.readFileSync(path.join(pkgDir, "README.md"), "utf8");
  if (installedReadme !== npmReadme) throw new Error("installed README.md does not match docs/npm/README.md");

  for (const notice of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"]) {
    if (!fs.existsSync(path.join(pkgDir, notice))) throw new Error(`installed package is missing ${notice}`);
  }

  // npm records the hash of what it installed: it must be the tarball this run built.
  const lock = JSON.parse(fs.readFileSync(path.join(consumerDir, "package-lock.json"), "utf8"));
  const installed = lock.packages?.["node_modules/falcon-automation"]?.integrity;
  const expected = `sha512-${Buffer.from(tarballSha512, "hex").toString("base64")}`;
  if (installed !== expected) throw new Error("installed integrity does not match the built tarball");

  const forbidden = /^(site|tests|docs|benchmarks|tools|scripts|data|reports|test-results|\.claude|\.github|\.cto-evidence)\//;
  const smuggled = fs.readdirSync(pkgDir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(pkgDir, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .filter((f) => forbidden.test(f));
  if (smuggled.length) throw new Error(`published tarball carries forbidden paths: ${smuggled.join(", ")}`);
}

async function peerLeg(playwrightVersion) {
  const cells = [];
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "falcon-smoke-"));
  let server;
  try {
    const { tarball, sha512 } = await buildTarball(scratch);
    const consumerDir = path.join(scratch, "consumer");
    await fsp.mkdir(consumerDir, { recursive: true });

    try {
      await installConsumer({ tarball, playwrightVersion, dir: consumerDir });
      cells.push(cell("install", "PASS", `tarball + @playwright/test@${playwrightVersion}`));
    } catch (error) {
      cells.push(cell("install", "FAIL", error.message));
      return cells;
    }

    const copies = onePlaywrightCopy(consumerDir);
    cells.push(copies === 1 ? cell("one-playwright-copy", "PASS", "1 copy")
      : cell("one-playwright-copy", "FAIL", `found ${copies} copies`));

    const pkgJson = require(path.join(root, "package.json"));
    const binNames = Object.keys(pkgJson.bin);

    try {
      for (const binName of binNames) {
        run(process.execPath, [path.join(consumerDir, "node_modules", ".bin", binName), "--help"], { cwd: consumerDir });
      }
      cells.push(cell("help", "PASS", binNames.join(", ")));
    } catch (error) {
      cells.push(cell("help", "FAIL", error.message));
    }

    // The old peer job also reinstalled with --omit=optional and re-checked
    // both bins: optional deps must never be load-bearing for the CLI.
    try {
      run("npm", ["install", "--omit=optional"], { cwd: consumerDir, stdio: "ignore" });
      for (const binName of binNames) {
        run(process.execPath, [path.join(consumerDir, "node_modules", ".bin", binName), "--help"], { cwd: consumerDir });
      }
      cells.push(cell("omit-optional-bin", "PASS", binNames.join(", ")));
    } catch (error) {
      cells.push(cell("omit-optional-bin", "FAIL", error.message));
    }

    try {
      checkPublishContents(consumerDir, sha512);
      cells.push(cell("publish-contents", "PASS"));
    } catch (error) {
      cells.push(cell("publish-contents", "FAIL", error.message));
    }

    const falconSrc = fs.readFileSync(path.join(root, "falcon.js"), "utf8");
    const missingFlags = ["--url=", "--single-page", "--no-dashboard"].filter((f) => !falconSrc.includes(f));
    cells.push(missingFlags.length === 0
      ? cell("flags-exist", "PASS")
      : cell("flags-exist", "FAIL", `falcon.js no longer defines: ${missingFlags.join(", ")}`));

    const browser = await installBrowser(consumerDir, playwrightVersion);
    if (browser.mode === "unavailable") {
      cells.push(cell("browser", "PENDING", browser.error));
      cells.push(cell("sample-run", "PENDING", "no browser available"));
    } else {
      cells.push(cell("browser", "PASS", browser.mode));
      const port = await freePort();
      const { start } = require(path.join(root, "scripts", "fixture", "server"));
      server = await start({ port });
      try {
        const { code, out } = await runSample({
          dir: consumerDir, fixtureUrl: `http://127.0.0.1:${server.address().port}`, browser,
        });
        const interactionOnly = /INTERACTION_ONLY/.test(out);
        cells.push(code === 0 && interactionOnly
          ? cell("sample-run", "PASS", `exit ${code}, INTERACTION_ONLY`)
          : cell("sample-run", "FAIL", `exit ${code}; INTERACTION_ONLY=${interactionOnly}; ${out.slice(-2000)}`));
      } catch (error) {
        cells.push(cell("sample-run", "FAIL", error.message));
      }
    }

    try {
      const out = checkOptionalFeatureNaming(consumerDir);
      cells.push(/needs the optional package "typescript"/.test(out)
        ? cell("optional-feature-naming", "PASS")
        : cell("optional-feature-naming", "FAIL", out.slice(0, 500)));
    } catch (error) {
      cells.push(cell("optional-feature-naming", "FAIL", error.message));
    }
  } finally {
    if (server) { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
    await fsp.rm(scratch, { recursive: true, force: true });
  }
  return cells;
}

/** `after` is what RunLedger.append() returns: {ok, count}. */
function countsAdvanced(result, priorCount) {
  return result.before === priorCount && result.after?.ok === true && result.after.count === priorCount + 1;
}

/** Install `spec` (a registry version string or a local tarball path) on top of whatever is in dir. */
function installVersion(dir, spec) {
  // npm's own retry setting rides out a registry blip, since this job gates merges.
  run("npm", ["install", "--fetch-retries=5", spec], { cwd: dir, stdio: "ignore" });
}

/** A complete schema-v1 history record; RunLedger refuses anything partial. */
function runRecord() {
  const zero = (...keys) => Object.fromEntries(keys.map((k) => [k, 0]));
  return {
    schemaVersion: 1, runId: crypto.randomUUID(), timestamp: new Date().toISOString(), sha: "0".repeat(40),
    branch: "main", source: "falcon", repeat: 1, result: "PASSED",
    counts: zero("total", "passed", "failed", "skipped", "quarantined", "deduped", "unavailable"),
    coverage: null, heals: zero("t2", "t25", "t3"), healFailures: zero("t25", "t3", "exhausted"),
    pendingDepth: 0, quarantineCount: 0, durationMs: 1, incomplete: false,
  };
}

async function rollbackLeg(candidateTarball, install = installVersion) {
  const cells = [];
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "falcon-rollback-"));
  try {
    const dir = path.join(scratch, "consumer");
    await fsp.mkdir(dir, { recursive: true });
    run("npm", ["init", "-y"], { cwd: dir, stdio: "ignore" });

    // The state fixture: one run-history file, copied fresh before each leg
    // touches it, so every leg reads/writes the same pre-existing state.
    const fixtureSrc = path.join(dir, "run_history.seed.json");
    fs.writeFileSync(fixtureSrc, JSON.stringify({ schemaVersion: 1, runs: [runRecord()] }));

    const readWith = (pkgDir, statePath) => {
      const RunLedgerPath = path.join(pkgDir, "src", "core", "history", "RunLedger.js");
      const code = `
        const { RunLedger } = require(${JSON.stringify(RunLedgerPath)});
        const ledger = new RunLedger({ filePath: ${JSON.stringify(statePath)} });
        const before = ledger.list();
        ledger.append(${JSON.stringify(runRecord())})
          .then((after) => { process.stdout.write(JSON.stringify({ before: before.length, after })); })
          .catch((e) => { process.stdout.write("ERROR:" + e.message); });
      `;
      return run(process.execPath, ["-e", code], { cwd: pkgDir });
    };

    const legs = [
      { name: "install 1.2.1", spec: "falcon-automation@1.2.1" },
      { name: "upgrade to 1.2.2", spec: "falcon-automation@1.2.2" },
      { name: "upgrade to candidate", spec: candidateTarball },
      { name: "rollback to 1.2.2", spec: "falcon-automation@1.2.2" },
    ];

    let priorCount = 1;
    for (const leg of legs) {
      try {
        install(dir, leg.spec);
      } catch (error) {
        cells.push(cell(leg.name, "PENDING", `registry unreachable: ${error.message.split("\n")[0]}`));
        continue;
      }
      const statePath = path.join(scratch, `${leg.name.replace(/\W+/g, "-")}.json`);
      fs.copyFileSync(fixtureSrc, statePath);
      const pkgDir = path.join(dir, "node_modules", "falcon-automation");
      try {
        const out = readWith(pkgDir, statePath);
        if (out.startsWith("ERROR:")) { cells.push(cell(leg.name, "FAIL", out)); continue; }
        const result = JSON.parse(out);
        if (!countsAdvanced(result, priorCount)) {
          cells.push(cell(leg.name, "FAIL", `expected ${priorCount} -> ${priorCount + 1}, read ${JSON.stringify(result)}`));
          continue;
        }
        priorCount = result.after.count;
        cells.push(cell(leg.name, "PASS", JSON.stringify(result)));
        fs.copyFileSync(statePath, fixtureSrc); // carry the growing history into the next leg
      } catch (error) {
        cells.push(cell(leg.name, "FAIL", error.message));
      }
    }
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
  return cells;
}

function summarize(cells, env = process.env) {
  for (const c of cells) process.stdout.write(`[${c.status}] ${c.name}${c.detail ? ` — ${c.detail}` : ""}\n`);
  const hasFail = cells.some((c) => c.status === "FAIL");
  // PENDING is fine for a local/offline rehearsal, but hosted CI must have a real
  // network/browser/registry, so a PENDING cell there means the gate never ran.
  const pendingInCI = Boolean(env.CI) && cells.some((c) => c.status === "PENDING");
  if (pendingInCI) process.stderr.write("PENDING cells are not allowed when CI is set\n");
  return hasFail || pendingInCI ? 1 : 0;
}

async function main() {
  const args = process.argv.slice(2);
  const pwArg = args.find((a) => a.startsWith("--playwright="));
  const rollback = args.includes("--rollback");
  if (!pwArg && !rollback) {
    process.stderr.write("Usage: consumer-smoke.js --playwright=<ver> | --rollback\n");
    process.exitCode = 2;
    return;
  }
  if (pwArg) {
    process.exitCode = summarize(await peerLeg(pwArg.slice("--playwright=".length)));
    return;
  }
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "falcon-candidate-"));
  const { tarball } = await buildTarball(scratch);
  try {
    process.exitCode = summarize(await rollbackLeg(tarball));
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
}

module.exports = { buildTarball, peerLeg, rollbackLeg, cell, childEnv, countsAdvanced, summarize, checkPublishContents, checkOptionalFeatureNaming };

if (require.main === module) {
  main().catch((error) => { process.stderr.write(`${error.stack || error.message}\n`); process.exitCode = 1; });
}
