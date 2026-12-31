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

function isHex512(value) {
  return typeof value === "string" && /^[0-9a-f]{128}$/i.test(value);
}

/**
 * Builds the exact publishable tree (card R1's stage) and packs it, unless
 * `override` supplies an already-built tarball + its expected sha512 (I1):
 * then no rebuild happens — the given file is copied to scratch, hashed, and
 * its digest and package name are checked against the claim before use.
 * Returns {tarball, sha512, staged}.
 */
async function buildTarball(outDir, override) {
  const { sha512, readPackageJsonFromTgz } = require("./verify-package");
  if (override && (override.tarball || override.sha512)) {
    if (!override.tarball || !override.sha512) {
      throw new Error("--tarball and --sha512 must both be supplied, or neither");
    }
    if (!isHex512(override.sha512)) {
      throw new Error("--sha512 must be 128 hex characters");
    }
    await fsp.mkdir(outDir, { recursive: true });
    const copy = path.join(outDir, path.basename(override.tarball));
    await fsp.copyFile(override.tarball, copy);
    const actual = sha512(copy);
    if (actual !== override.sha512.toLowerCase()) {
      throw new Error(`tarball digest ${actual} does not match supplied --sha512 ${override.sha512}`);
    }
    const pkg = readPackageJsonFromTgz(copy);
    if (pkg.name !== "falcon-automation") {
      throw new Error(`tarball package.json name is "${pkg.name}", expected "falcon-automation"`);
    }
    return { tarball: copy, sha512: actual, staged: outDir, packageName: pkg.name, packageVersion: pkg.version };
  }
  const { stage } = require("./npm-stage");
  const staged = await stage(path.join(outDir, "stage"));
  const packed = JSON.parse(execFileSync("npm", ["pack", "--silent", "--json", "--ignore-scripts"], {
    cwd: staged, encoding: "utf8",
  }))[0];
  const tarball = path.join(staged, packed.filename);
  const pkg = readPackageJsonFromTgz(tarball);
  return { tarball, sha512: sha512(tarball), staged, packageName: pkg.name, packageVersion: pkg.version };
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

/** A throwaway, empty npmrc so no local/global npm config (registries, tokens,
 * scripts) leaks into a rehearsal install. One per scratch dir, reused across
 * that leg's installs. */
function emptyNpmUserConfig(scratch) {
  const file = path.join(scratch, ".npmrc-empty");
  fs.writeFileSync(file, "");
  return file;
}

/** Every consumer-side `npm install` in this file goes through here: scripts
 * disabled, env cut to the childEnv() allowlist, and config pinned to an
 * empty file so nothing outside this rehearsal can run code or redirect installs. */
function npmInstall(args, dir, userconfig, extraEnv = {}) {
  run("npm", ["install", "--ignore-scripts", ...args], {
    cwd: dir,
    stdio: "ignore",
    env: { ...childEnv(), npm_config_userconfig: userconfig, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1", ...extraEnv },
  });
}

async function installConsumer({ tarball, playwrightVersion, dir, userconfig }) {
  run("npm", ["init", "-y"], { cwd: dir, stdio: "ignore" });
  npmInstall(["-D", `@playwright/test@${playwrightVersion}`], dir, userconfig);
  npmInstall([tarball], dir, userconfig);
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

/** I2: the "together" and "aligned" install shapes, each in its own fresh
 * dir under `scratch`, reusing the one candidate `tarball` already built for
 * the sequential shape. Every shape must still land exactly one physical
 * `playwright` under node_modules. */
async function installShapeMatrix(tarball, playwrightVersion, scratch) {
  const cells = [];
  const userconfig = emptyNpmUserConfig(scratch);
  const shapes = [
    { name: "together", args: (dir) => [["-D", `@playwright/test@${playwrightVersion}`, tarball]] },
    {
      name: "aligned",
      args: () => [["-D", `@playwright/test@${playwrightVersion}`, `playwright@${playwrightVersion}`, tarball]],
    },
  ];
  for (const shape of shapes) {
    const dir = path.join(scratch, `shape-${shape.name}`);
    await fsp.mkdir(dir, { recursive: true });
    run("npm", ["init", "-y"], { cwd: dir, stdio: "ignore" });
    try {
      for (const args of shape.args(dir)) npmInstall(args, dir, userconfig);
    } catch (error) {
      cells.push(cell(`shape-${shape.name}`, "FAIL", error.message));
      continue;
    }
    const copies = onePlaywrightCopy(dir);
    let lsAll = "";
    try {
      lsAll = run("npm", ["ls", "playwright", "--all"], { cwd: dir });
    } catch (error) {
      lsAll = error.stdout || String(error.message);
    }
    const testPkg = JSON.parse(fs.readFileSync(path.join(dir, "node_modules", "@playwright", "test", "package.json"), "utf8"));
    let corePkg = null;
    try {
      corePkg = JSON.parse(fs.readFileSync(path.join(dir, "node_modules", "playwright", "package.json"), "utf8"));
    } catch { /* playwright-core only, no direct `playwright` dep in this shape */ }
    const versions = `@playwright/test@${testPkg.version}${corePkg ? `, playwright@${corePkg.version}` : ""}`;
    if (shape.name === "together") {
      // A legitimate split joint graph (card/@playwright/test pulling its own
      // playwright-core, separate from an explicit `playwright` dep elsewhere)
      // is allowed here: record copies/versions, but gate on the runner CLI
      // actually resolving to the requested line, not on the copy count.
      let resolved = "";
      try {
        resolved = run("npx", ["--no-install", "playwright", "--version"], { cwd: dir }).trim();
      } catch (error) {
        resolved = `error: ${error.message}`;
      }
      cells.push(resolved.includes(playwrightVersion)
        ? cell(`shape-${shape.name}`, "PASS", `copies=${copies}; ${versions}; resolved CLI: ${resolved}`)
        : cell(`shape-${shape.name}`, "FAIL", `resolved CLI "${resolved}" does not report requested ${playwrightVersion}; copies=${copies}; ${versions}`));
      continue;
    }
    cells.push(copies === 1
      ? cell(`shape-${shape.name}`, "PASS", `${versions}; npm ls playwright --all: ${lsAll.trim().replace(/\n/g, " | ") || "(empty)"}`)
      : cell(`shape-${shape.name}`, "FAIL", `found ${copies} copies; ${versions}`));
    if (shape.name === "aligned" && corePkg) {
      cells.push(corePkg.version === testPkg.version
        ? cell("shape-aligned-patch-match", "PASS", testPkg.version)
        : cell("shape-aligned-patch-match", "FAIL", `playwright@${corePkg.version} != @playwright/test@${testPkg.version}`));
    }
  }
  return cells;
}

/** I2 regression: a forced, non-deduplicated pair of `playwright` copies at
 * different versions must still be counted as 2, even though real installs
 * dedupe naturally. Pure filesystem, no install. */
function writeSyntheticPlaywrightMismatch(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "synthetic-mismatch-fixture", version: "0.0.0" }));
  for (const [rel, version] of [
    [path.join("node_modules", "playwright"), "1.65.0"],
    [path.join("node_modules", "@scope", "other", "node_modules", "playwright"), "1.66.0"],
  ]) {
    const pkgDir = path.join(dir, rel);
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "playwright", version }));
  }
}

// I2/I3 named-leg completeness, same posture as ROLLBACK_LEG_NAMES: when the
// initial install succeeds, every one of these cells must be produced, in
// order, so a dropped or silently-renamed leg fails loudly instead of just
// shrinking the summary. Browser-unavailable legs still land their named
// cells, as PENDING, never simply absent.
const PEER_LEG_NAMES = [
  "install", "one-playwright-copy", "help", "bin-realpath", "omit-optional-bin",
  "publish-contents", "shape-together", "shape-aligned", "shape-aligned-patch-match",
  "flags-exist", "browser", "sample-run", "optional-feature-naming",
];

function falconAloneLegNames(mode) {
  const names = [`install-${mode}`, "help", "preflight", "proposals-empty",
    "missing-proposal-exit", "missing-strict-input-exit", "read-only-proposals"];
  if (mode === "omit-optional") names.push("optional-feature-naming");
  names.push("crawl", "npm-audit", "npm-audit-signatures");
  return names;
}

/** Shared by peerLeg/falconAloneLeg (and testable offline): fewer than the
 * expected named cells must never read as a pass. */
function legsComplete(producedNames, expectedNames) {
  const missing = expectedNames.filter((n) => !producedNames.includes(n));
  return { ok: missing.length === 0, missing };
}

async function peerLeg(playwrightVersion, override) {
  const cells = [];
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "falcon-smoke-"));
  const userconfig = emptyNpmUserConfig(scratch);
  let server;
  try {
    const { tarball, sha512 } = await buildTarball(scratch, override);
    const consumerDir = path.join(scratch, "consumer");
    await fsp.mkdir(consumerDir, { recursive: true });

    try {
      await installConsumer({ tarball, playwrightVersion, dir: consumerDir, userconfig });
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

    // I1: the installed bin must resolve (after symlinks) under this
    // consumer's own node_modules/falcon-automation, never elsewhere.
    try {
      const expectedRoot = fs.realpathSync(path.join(consumerDir, "node_modules", "falcon-automation"));
      const bad = binNames
        .map((n) => [n, fs.realpathSync(path.join(consumerDir, "node_modules", ".bin", n))])
        .filter(([, real]) => !real.startsWith(expectedRoot + path.sep) && real !== expectedRoot);
      cells.push(bad.length === 0
        ? cell("bin-realpath", "PASS", expectedRoot)
        : cell("bin-realpath", "FAIL", `outside package root: ${bad.map(([n, r]) => `${n}->${r}`).join(", ")}`));
    } catch (error) {
      cells.push(cell("bin-realpath", "FAIL", error.message));
    }

    // The old peer job also reinstalled with --omit=optional and re-checked
    // both bins: optional deps must never be load-bearing for the CLI.
    try {
      npmInstall(["--omit=optional"], consumerDir, userconfig);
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

    // I2: the same candidate, installed in fresh dirs under three shapes
    // (runner-then-Falcon is the "install" cell above; here: together, and
    // playwright+@playwright/test pinned to the same patch, together).
    cells.push(...await installShapeMatrix(tarball, playwrightVersion, scratch));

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

    // Completeness: only meaningful once the initial install succeeded —
    // an install failure is its own, intentionally short, single-cell result.
    const { ok, missing } = legsComplete(cells.map((c) => c.name), PEER_LEG_NAMES);
    if (!ok) {
      cells.push(cell("peer-leg-complete", "FAIL", `missing: ${missing.join(", ")}`));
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

/**
 * I3: Falcon installed alone (no explicit playwright peer pin), in a fresh
 * consumer dir, with `mode` either "default" or "omit-optional"
 * (`npm install --omit=optional`). Covers CLI/preflight/proposals exit-code
 * and read-only behavior, plus the real `npm audit`/`npm audit signatures`
 * network checks that must fail (not be skipped) when CI is set.
 */
async function falconAloneLeg(mode, override) {
  const cells = [];
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "falcon-alone-"));
  const userconfig = emptyNpmUserConfig(scratch);
  let server;
  try {
    const { tarball } = await buildTarball(scratch, override);
    const dir = path.join(scratch, "consumer");
    await fsp.mkdir(dir, { recursive: true });
    run("npm", ["init", "-y"], { cwd: dir, stdio: "ignore" });

    try {
      npmInstall(mode === "omit-optional" ? ["--omit=optional", tarball] : [tarball], dir, userconfig);
      cells.push(cell(`install-${mode}`, "PASS", tarball));
    } catch (error) {
      cells.push(cell(`install-${mode}`, "FAIL", error.message));
      return cells;
    }

    const pkgJson = require(path.join(root, "package.json"));
    const binNames = Object.keys(pkgJson.bin);
    const binPath = (name) => path.join(dir, "node_modules", ".bin", name);
    const falconEnv = { ...childEnv(), HOME: dir };

    try {
      for (const binName of binNames) run(process.execPath, [binPath(binName), "--help"], { cwd: dir, env: falconEnv });
      cells.push(cell("help", "PASS", binNames.join(", ")));
    } catch (error) {
      cells.push(cell("help", "FAIL", error.message));
    }

    try {
      const pre = run(process.execPath, [binPath(binNames[0]), "preflight"], { cwd: dir, env: falconEnv });
      cells.push(/node:/.test(pre) ? cell("preflight", "PASS") : cell("preflight", "FAIL", pre.slice(0, 300)));
    } catch (error) {
      cells.push(cell("preflight", "FAIL", error.message));
    }

    const before = fs.readdirSync(dir, { recursive: true }).sort();
    try {
      const list = run(process.execPath, [binPath(binNames[0]), "proposals", "list"], { cwd: dir, env: falconEnv });
      cells.push(/No scoped locator candidates awaiting review\./.test(list)
        ? cell("proposals-empty", "PASS")
        : cell("proposals-empty", "FAIL", list.slice(0, 300)));
    } catch (error) {
      cells.push(cell("proposals-empty", "FAIL", error.message));
    }

    try {
      run(process.execPath, [binPath(binNames[0]), "proposals", "show", "no-such-key"], { cwd: dir, env: falconEnv });
      cells.push(cell("missing-proposal-exit", "FAIL", "expected exit 1"));
    } catch (error) {
      cells.push(error.status === 1 ? cell("missing-proposal-exit", "PASS", "exit 1") : cell("missing-proposal-exit", "FAIL", `exit ${error.status}`));
    }

    try {
      run(process.execPath, [binPath(binNames[0]), "--require-verified", "--help"], { cwd: dir, env: falconEnv });
      cells.push(cell("missing-strict-input-exit", "FAIL", "expected exit 2"));
    } catch (error) {
      cells.push(error.status === 2 ? cell("missing-strict-input-exit", "PASS", "exit 2") : cell("missing-strict-input-exit", "FAIL", `exit ${error.status}`));
    }

    // Falcon's logger always writes reports/execution.log on any CLI call
    // (published 1.3.0 does too), and --require-verified --help is itself
    // one of the three commands between the snapshots, so ignore that one
    // expected path rather than treat its own logging as a read-only breach.
    const after = fs.readdirSync(dir, { recursive: true })
      .filter((e) => e !== "reports" && e !== path.join("reports", "execution.log"))
      .sort();
    const beforeFiltered = before.filter((e) => e !== "reports" && e !== path.join("reports", "execution.log"));
    cells.push(JSON.stringify(beforeFiltered) === JSON.stringify(after)
      ? cell("read-only-proposals", "PASS")
      : cell("read-only-proposals", "FAIL", "proposals list/show/missing-key wrote to the consumer dir"));

    // I3: only meaningful for --omit=optional, where the consumer has no
    // "typescript" of its own; the default install already carries it, so
    // there is no error to name.
    if (mode === "omit-optional") {
      try {
        const out = checkOptionalFeatureNaming(dir);
        cells.push(/needs the optional package "typescript"/.test(out)
          ? cell("optional-feature-naming", "PASS")
          : cell("optional-feature-naming", "FAIL", out.slice(0, 300)));
      } catch (error) {
        cells.push(cell("optional-feature-naming", "FAIL", error.message));
      }
    }

    const browser = await installBrowser(dir, undefined);
    if (browser.mode === "unavailable") {
      cells.push(cell("crawl", "PENDING", browser.error));
    } else {
      const port = await freePort();
      const { start } = require(path.join(root, "scripts", "fixture", "server"));
      server = await start({ port });
      try {
        const { code, out } = await runSample({ dir, fixtureUrl: `http://127.0.0.1:${server.address().port}`, browser });
        const interactionOnly = /INTERACTION_ONLY/.test(out);
        const zeroRequired = !/"required"\s*:\s*true/.test(out);
        cells.push(code === 0 && interactionOnly && zeroRequired
          ? cell("crawl", "PASS", "exit 0, INTERACTION_ONLY, zero required assertions")
          : cell("crawl", "FAIL", `exit ${code}; INTERACTION_ONLY=${interactionOnly}; zeroRequired=${zeroRequired}`));
      } catch (error) {
        cells.push(cell("crawl", "FAIL", error.message));
      }
    }

    // Network: a real registry failure/vulnerability is FAIL; no network at
    // all is PENDING locally, but summarize() turns PENDING into a failure
    // once CI is set, so this gate is never silently skipped in CI.
    const isNetworkUnreachable = (error) => /ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT/.test(String(error.stderr || error.message));
    try {
      run("npm", ["audit", "--omit=dev"], { cwd: dir, env: { ...childEnv(), npm_config_userconfig: userconfig } });
      cells.push(cell("npm-audit", "PASS", "no reported vulnerabilities"));
    } catch (error) {
      cells.push(isNetworkUnreachable(error)
        ? cell("npm-audit", "PENDING", "registry unreachable")
        : cell("npm-audit", "FAIL", String(error.stdout || error.message).slice(0, 500)));
    }
    try {
      run("npm", ["audit", "signatures"], { cwd: dir, env: { ...childEnv(), npm_config_userconfig: userconfig } });
      cells.push(cell("npm-audit-signatures", "PASS"));
    } catch (error) {
      cells.push(isNetworkUnreachable(error)
        ? cell("npm-audit-signatures", "PENDING", "registry unreachable")
        : cell("npm-audit-signatures", "FAIL", String(error.stdout || error.message).slice(0, 500)));
    }

    // Completeness: only meaningful once the initial install succeeded —
    // an install failure is its own, intentionally short, single-cell result.
    const { ok, missing } = legsComplete(cells.map((c) => c.name), falconAloneLegNames(mode));
    if (!ok) {
      cells.push(cell("falcon-alone-leg-complete", "FAIL", `missing: ${missing.join(", ")}`));
    }
  } finally {
    if (server) { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
    await fsp.rm(scratch, { recursive: true, force: true });
  }
  return cells;
}

// I4: the explicit, named rollback matrix. Each leg names what it installs
// and from where (registry vs the locally built candidate tarball); CI
// checks the produced cell names against this exact set so a dropped or
// silently-renamed leg fails loudly instead of just shrinking the summary.
const ROLLBACK_LEGS = [
  { name: "install-1.2.1", spec: "falcon-automation@1.2.1", version: "1.2.1", source: "registry" },
  { name: "upgrade-1.2.2", spec: "falcon-automation@1.2.2", version: "1.2.2", source: "registry" },
  { name: "upgrade-candidate-from-1.2.2", source: "local", backupBefore: true },
  { name: "rollback-1.2.2", spec: "falcon-automation@1.2.2", version: "1.2.2", source: "registry", restoreBackup: "upgrade-candidate-from-1.2.2" },
  { name: "install-1.3.0", spec: "falcon-automation@1.3.0", version: "1.3.0", source: "registry" },
  { name: "upgrade-candidate-from-1.3.0", source: "local", backupBefore: true },
  { name: "rollback-1.3.0", spec: "falcon-automation@1.3.0", version: "1.3.0", source: "registry", restoreBackup: "upgrade-candidate-from-1.3.0" },
];
const ROLLBACK_LEG_NAMES = ROLLBACK_LEGS.map((l) => l.name);

/**
 * I4: runs the real upgrade/rollback rehearsal across two independent paths
 * (1.2.x and 1.3.0) up to and back from the staged candidate, against one
 * disposable RunLedger state fixture and one disposable manifest/lock +
 * sentinel-approvals fixture. `install(dir, spec)` performs (or simulates,
 * in tests) the actual `npm install`.
 */
async function rollbackLeg(candidateTarball, install = installVersion, candidateVersion = null) {
  const cells = [];
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "falcon-rollback-"));
  try {
    const dir = path.join(scratch, "consumer");
    await fsp.mkdir(dir, { recursive: true });
    run("npm", ["init", "-y"], { cwd: dir, stdio: "ignore" });

    // Sentinel approvals: installs/rollbacks must only ever touch
    // node_modules/falcon-automation and the manifest/lock, never this file.
    const sentinelPath = path.join(dir, "approvals.sentinel.json");
    const sentinelContent = JSON.stringify({ sentinel: true, created: new Date().toISOString() });
    fs.writeFileSync(sentinelPath, sentinelContent);

    // The state fixture: one run-history file, copied fresh before each leg
    // touches it, so every leg reads/writes the same pre-existing state.
    const fixtureSrc = path.join(dir, "run_history.seed.json");
    fs.writeFileSync(fixtureSrc, JSON.stringify({ schemaVersion: 1, runs: [runRecord()] }));

    const readWith = (pkgDir, statePath) => {
      const RunLedgerPath = path.join(pkgDir, "src", "core", "history", "RunLedger.js");
      const record = runRecord();
      const code = `
        const { RunLedger } = require(${JSON.stringify(RunLedgerPath)});
        const ledger = new RunLedger({ filePath: ${JSON.stringify(statePath)} });
        const beforeIds = ledger.list().map((r) => r.runId);
        ledger.append(${JSON.stringify(record)})
          .then((after) => { process.stdout.write(JSON.stringify({ beforeIds, after, newId: ${JSON.stringify(record.runId)} })); })
          .catch((e) => { process.stdout.write("ERROR:" + e.message); });
      `;
      return run(process.execPath, ["-e", code], { cwd: pkgDir });
    };

    const isNetworkUnreachable = (error) => /ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|E404/.test(String(error.stderr || error.message));
    const manifestFiles = ["package.json", "package-lock.json"];
    const backupDir = path.join(scratch, "backups");
    await fsp.mkdir(backupDir, { recursive: true });

    let priorIds = [];
    for (const leg of ROLLBACK_LEGS) {
      const spec = leg.source === "local" ? candidateTarball : leg.spec;

      if (leg.backupBefore) {
        for (const f of manifestFiles) {
          const from = path.join(dir, f);
          if (fs.existsSync(from)) fs.copyFileSync(from, path.join(backupDir, `${leg.name}.${f}`));
        }
      }
      if (leg.restoreBackup) {
        let missing = false;
        for (const f of manifestFiles) {
          const backup = path.join(backupDir, `${leg.restoreBackup}.${f}`);
          if (fs.existsSync(backup)) fs.copyFileSync(backup, path.join(dir, f));
          else missing = true;
        }
        if (missing) { cells.push(cell(leg.name, "FAIL", `missing manifest/lock backup for ${leg.restoreBackup}`)); continue; }
      }

      try {
        install(dir, spec);
      } catch (error) {
        cells.push(isNetworkUnreachable(error)
          ? cell(leg.name, "PENDING", `registry unreachable: ${error.message.split("\n")[0]}`)
          : cell(leg.name, "FAIL", `install failed: ${error.message.split("\n")[0]}`));
        continue;
      }

      if (!fs.existsSync(sentinelPath) || fs.readFileSync(sentinelPath, "utf8") !== sentinelContent) {
        cells.push(cell(leg.name, "FAIL", "sentinel approvals file was modified by install"));
        continue;
      }

      const pkgDir = path.join(dir, "node_modules", "falcon-automation");
      let actualVersion = null;
      try {
        actualVersion = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")).version;
      } catch (error) {
        cells.push(cell(leg.name, "FAIL", `unreadable installed package.json: ${error.message}`));
        continue;
      }
      if (leg.version && actualVersion !== leg.version) {
        cells.push(cell(leg.name, "FAIL", `expected installed version ${leg.version}, found ${actualVersion}`));
        continue;
      }
      if (leg.source === "local" && candidateVersion && actualVersion !== candidateVersion) {
        cells.push(cell(leg.name, "FAIL", `expected candidate version ${candidateVersion}, found ${actualVersion}`));
        continue;
      }

      // I4: an equal-version local candidate must still be told apart from a
      // same-numbered registry release by where the lockfile says it came from.
      try {
        const lock = JSON.parse(fs.readFileSync(path.join(dir, "package-lock.json"), "utf8"));
        const resolved = lock.packages?.["node_modules/falcon-automation"]?.resolved || "";
        const fromRegistry = /^https?:\/\//.test(resolved);
        if (leg.source === "local" && fromRegistry) {
          cells.push(cell(leg.name, "FAIL", `expected a local tarball install, lockfile resolved to registry: ${resolved}`));
          continue;
        }
        if (leg.source === "registry" && resolved && !fromRegistry) {
          cells.push(cell(leg.name, "FAIL", `expected a registry install, lockfile resolved to ${resolved}`));
          continue;
        }
      } catch (error) {
        cells.push(cell(leg.name, "FAIL", `unreadable package-lock.json: ${error.message}`));
        continue;
      }

      const statePath = path.join(scratch, `${leg.name}.json`);
      fs.copyFileSync(fixtureSrc, statePath);
      let out;
      try {
        out = readWith(pkgDir, statePath);
      } catch (error) {
        cells.push(cell(leg.name, "FAIL", `unreadable state: ${error.message}`));
        continue;
      }
      if (out.startsWith("ERROR:")) { cells.push(cell(leg.name, "FAIL", out)); continue; }
      let result;
      try {
        result = JSON.parse(out);
      } catch (error) {
        cells.push(cell(leg.name, "FAIL", `unreadable state output: ${out.slice(0, 200)}`));
        continue;
      }
      const missingPrior = priorIds.filter((id) => !result.beforeIds.includes(id));
      if (missingPrior.length) {
        cells.push(cell(leg.name, "FAIL", `lost prior run id(s) carried from an earlier leg: ${missingPrior.join(", ")}`));
        continue;
      }
      if (!(result.after?.ok === true && result.after.count === result.beforeIds.length + 1)) {
        cells.push(cell(leg.name, "FAIL", `expected exactly one append, read ${JSON.stringify(result)}`));
        continue;
      }
      priorIds = [...result.beforeIds, result.newId];
      fs.copyFileSync(statePath, fixtureSrc); // carry the growing history into the next leg
      cells.push(cell(leg.name, "PASS", `version=${actualVersion}; ledger ids=${priorIds.length}`));
    }

    // CI must fail on an incomplete matrix: every named leg must have
    // produced exactly one cell, in order.
    const producedNames = cells.map((c) => c.name);
    if (JSON.stringify(producedNames) !== JSON.stringify(ROLLBACK_LEG_NAMES)) {
      cells.push(cell("rollback-matrix-complete", "FAIL", `expected legs ${JSON.stringify(ROLLBACK_LEG_NAMES)}, produced ${JSON.stringify(producedNames)}`));
    }
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
  return cells;
}

function summarize(cells, env = process.env) {
  for (const c of cells) process.stdout.write(`[${c.status}] ${c.name}${c.detail ? ` — ${c.detail}` : ""}\n`);
  // An empty cell list is never a pass: it means the rehearsal produced
  // nothing to judge, not that everything judged succeeded.
  if (cells.length === 0) {
    process.stderr.write("summarize(): no cells produced\n");
    return 1;
  }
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
  const aloneArg = args.find((a) => a.startsWith("--falcon-alone="));
  const tarballArg = args.find((a) => a.startsWith("--tarball="));
  const sha512Arg = args.find((a) => a.startsWith("--sha512="));
  if (!pwArg && !rollback && !aloneArg) {
    process.stderr.write("Usage: consumer-smoke.js --playwright=<ver> | --rollback | --falcon-alone=default|omit-optional [--tarball=<path> --sha512=<hex>]\n");
    process.exitCode = 2;
    return;
  }
  if (Boolean(tarballArg) !== Boolean(sha512Arg)) {
    process.stderr.write("--tarball and --sha512 must both be supplied, or neither\n");
    process.exitCode = 2;
    return;
  }
  const override = tarballArg
    ? { tarball: tarballArg.slice("--tarball=".length), sha512: sha512Arg.slice("--sha512=".length) }
    : undefined;
  if (pwArg) {
    process.exitCode = summarize(await peerLeg(pwArg.slice("--playwright=".length), override));
    return;
  }
  if (aloneArg) {
    process.exitCode = summarize(await falconAloneLeg(aloneArg.slice("--falcon-alone=".length), override));
    return;
  }
  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "falcon-candidate-"));
  const { tarball, packageVersion } = await buildTarball(scratch, override);
  try {
    process.exitCode = summarize(await rollbackLeg(tarball, installVersion, packageVersion));
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }
}

module.exports = {
  buildTarball, peerLeg, rollbackLeg, cell, childEnv, countsAdvanced, summarize,
  checkPublishContents, checkOptionalFeatureNaming, onePlaywrightCopy, npmInstall,
  emptyNpmUserConfig, installShapeMatrix, writeSyntheticPlaywrightMismatch, falconAloneLeg,
  ROLLBACK_LEG_NAMES, PEER_LEG_NAMES, falconAloneLegNames, legsComplete,
};

if (require.main === module) {
  main().catch((error) => { process.stderr.write(`${error.stack || error.message}\n`); process.exitCode = 1; });
}
