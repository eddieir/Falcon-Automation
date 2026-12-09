#!/usr/bin/env node
"use strict";

/**
 * One-command local demo: check the setup, import the bundled spec, export it,
 * and run the export against the loopback fixture. No API key, no external site.
 *
 *   npm run demo            [-- --port=<n>]
 *
 * Exit codes: 0 passed, 1 the demo tests failed, 2 setup problem.
 */

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ROOT = path.join(__dirname, "..", "..");
const DOC = "docs/TROUBLESHOOTING.md";
const SPEC_DIR = path.join(ROOT, "tests", "fixtures", "migrate");

class SetupError extends Error {
  constructor(message, anchor) {
    super(`${message}\n  See ${DOC}#${anchor}`);
  }
}

function checkSetup({ nodeVersion = process.versions.node, resolve = require.resolve, browserPath } = {}) {
  if (Number(nodeVersion.split(".")[0]) < 22) {
    throw new SetupError(`Node ${nodeVersion} is too old; Node 22 or newer is required.`, "node-version");
  }
  for (const name of ["@playwright/test", "typescript"]) {
    try {
      resolve(name);
    } catch {
      throw new SetupError(`Dependency "${name}" is not installed. Run: npm ci`, "missing-dependencies");
    }
  }
  const executable = browserPath ?? require("playwright").chromium.executablePath();
  if (!fs.existsSync(executable)) {
    throw new SetupError("Chromium is not installed. Run: npx playwright install chromium", "missing-browser");
  }
}

/** Only what a local browser run needs: no provider keys, tokens or proxy settings. */
function childEnv(env = process.env) {
  const keep = /^(PATH|HOME|USERPROFILE|LOCALAPPDATA|SYSTEMROOT|TEMP|TMP|TMPDIR|CI|PLAYWRIGHT_.*)$/i;
  return Object.fromEntries(Object.entries(env).filter(([name]) => keep.test(name)));
}

function playwrightConfig(runDir, baseURL) {
  // A dead proxy that only the fixture bypasses blocks every other destination.
  return `module.exports = ${JSON.stringify({
    testDir: runDir,
    outputDir: path.join(runDir, "results"),
    workers: 1,
    retries: 0,
    reporter: [["line"]],
    use: { baseURL, headless: true, proxy: { server: "http://127.0.0.1:9", bypass: new URL(baseURL).host } },
  })};\n`;
}

async function run({ port = "0", specDir = SPEC_DIR, spec = "basic.spec.ts", output = "inherit" } = {}) {
  checkSetup();
  const { importSpecs } = require("../../src/core/migrate/PlaywrightImport");
  const { exportSpecs } = require("../../src/core/migrate/PlaywrightExport");
  const { start } = require("../fixture/server");

  let server;
  try {
    server = await start({ port });
  } catch (e) {
    if (e.code === "EADDRINUSE") throw new SetupError(`Port ${port} is already in use.`, "port-in-use");
    throw e;
  }
  let workDir;
  try {
    // Inside the repository so the exported spec can resolve @playwright/test.
    workDir = await fs.promises.mkdtemp(path.join(ROOT, ".falcon-demo-"));
    const outDir = path.join(workDir, "specs");
    await exportSpecs(await importSpecs([spec], { root: specDir }), {}, { outDir, root: workDir });
    const config = path.join(workDir, "playwright.config.js");
    await fs.promises.writeFile(config, playwrightConfig(outDir, `http://127.0.0.1:${server.address().port}`));
    const cli = require.resolve("@playwright/test/cli");
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, "test", "-c", config], { cwd: workDir, env: childEnv(), stdio: output, timeout: 120000 });
      child.on("error", reject);
      child.on("close", (code) => resolve(code === 0 ? 0 : 1));
    });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    if (workDir) await fs.promises.rm(workDir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const unknown = process.argv.slice(2).find((a) => !/^--port=\d+$/.test(a));
  const port = process.argv.slice(2).find((a) => a.startsWith("--port="))?.slice(7);
  const started = Date.now();
  Promise.resolve()
    .then(() => {
      if (unknown) throw new Error(`Unknown argument: ${unknown}. Usage: npm run demo -- [--port=<n>]`);
      return run({ port });
    })
    .then((code) => {
      process.stdout.write(`\nDemo ${code === 0 ? "passed" : "failed"} in ${((Date.now() - started) / 1000).toFixed(1)}s on Node ${process.versions.node}\n`);
      process.exitCode = code;
    })
    .catch((e) => {
      process.stderr.write(`${e.message}\n`);
      process.exitCode = 2;
    });
}

module.exports = { run, checkSetup, childEnv };
