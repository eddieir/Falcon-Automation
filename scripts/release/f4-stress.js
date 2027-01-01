#!/usr/bin/env node
"use strict";

/**
 * f4-stress.js — Card PROOF, section F4. Stresses the installed package's
 * `preflight` command for data/ race safety: per batch, 4 concurrent
 * processes run `falcon preflight` in the same fresh, empty project
 * directory. Every process must exit 0, all four must agree (identical
 * stdout), and the project directory must carry no leftover
 * `.preflight-*`/`.falcon-preflight-*` probe or `data/` directory
 * afterward.
 *
 * A single successful control run (one process, not four) runs first and
 * must itself exit 0 before any batch starts, so a broken install never
 * masquerades as a batch failure.
 *
 * Usage:
 *   node scripts/release/f4-stress.js [--batches=100] [--tarball=<path> --sha512=<128 hex>]
 *
 * Exit code: 0 only if every batch produced 4/4 zero exits in agreement
 * with no residue, and the control run itself passed. Prints one summary
 * line: "N/N zero exits".
 */
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const { buildTarball, childEnv, npmInstall, emptyNpmUserConfig } = require("./consumer-smoke");

const root = path.resolve(__dirname, "..", "..");
const BATCH_TIMEOUT_MS = 30000;

function parseArgs(argv) {
  const batchesArg = argv.find((a) => a.startsWith("--batches="));
  const tarballArg = argv.find((a) => a.startsWith("--tarball="));
  const sha512Arg = argv.find((a) => a.startsWith("--sha512="));
  if (Boolean(tarballArg) !== Boolean(sha512Arg)) {
    throw Object.assign(new Error("--tarball and --sha512 must both be supplied, or neither"), { usage: true });
  }
  return {
    batches: batchesArg ? Number(batchesArg.slice("--batches=".length)) : 100,
    override: tarballArg ? { tarball: tarballArg.slice("--tarball=".length), sha512: sha512Arg.slice("--sha512=".length) } : undefined,
  };
}

/** Installs the candidate alone (no playwright peer needed — preflight never launches a browser). */
async function installBase(scratch, override) {
  const { tarball } = await buildTarball(scratch, override);
  const dir = path.join(scratch, "base");
  await fsp.mkdir(dir, { recursive: true });
  const userconfig = emptyNpmUserConfig(scratch);
  npmInstall([tarball], dir, userconfig);
  const pkgJson = require(path.join(root, "package.json"));
  const binName = Object.keys(pkgJson.bin)[0];
  const binPath = fs.realpathSync(path.join(dir, "node_modules", ".bin", binName));
  return { baseDir: dir, binPath, nodeModules: fs.realpathSync(path.join(dir, "node_modules")) };
}

/** A fresh, empty project directory sharing the base install's node_modules
 * (symlinked, never reinstalled), so each batch starts from a genuinely
 * empty project while reusing one install across all batches. */
async function freshProjectDir(scratch, label, nodeModules) {
  const dir = path.join(scratch, label);
  await fsp.mkdir(dir, { recursive: true });
  fs.symlinkSync(nodeModules, path.join(dir, "node_modules"));
  return dir;
}

function runPreflight(binPath, dir, timeout) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [binPath, "preflight"], {
      cwd: dir, env: { ...childEnv(), HOME: dir }, timeout,
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    child.on("error", (error) => resolve({ code: null, out, error: String(error.message || error), child }));
    child.on("close", (code) => resolve({ code, out, child }));
  });
}

function residue(dir) {
  return fs.readdirSync(dir).filter((name) => name === "data" || /^\.preflight-|^\.falcon-preflight-/.test(name));
}

/** Runs 4 concurrent preflight processes in one fresh dir. Returns {ok, detail}. */
async function runBatch(binPath, dir) {
  const promises = Array.from({ length: 4 }, () => runPreflight(binPath, dir, BATCH_TIMEOUT_MS));
  const results = await Promise.all(promises);

  const anyFailed = results.some((r) => r.code !== 0);
  if (anyFailed) {
    return { ok: false, detail: `exit codes: ${results.map((r) => r.code).join(", ")}` };
  }

  const outputs = new Set(results.map((r) => r.out));
  if (outputs.size !== 1) {
    return { ok: false, detail: `processes disagreed: ${outputs.size} distinct outputs` };
  }

  const leftover = residue(dir);
  if (leftover.length) {
    return { ok: false, detail: `residue left behind: ${leftover.join(", ")}` };
  }

  return { ok: true, detail: "4/4 zero exits, agreed" };
}

async function main() {
  let batches, override;
  try {
    ({ batches, override } = parseArgs(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`${error.message}\nUsage: f4-stress.js [--batches=100] [--tarball=<path> --sha512=<128 hex>]\n`);
    process.exitCode = 2;
    return;
  }
  if (!Number.isInteger(batches) || batches < 1 || batches > 1000) {
    process.stderr.write(`--batches must be an integer between 1 and 1000, got: ${batches}\n`);
    process.exitCode = 2;
    return;
  }

  const scratch = await fsp.mkdtemp(path.join(os.tmpdir(), "falcon-f4-stress-"));
  let passed = 0;
  try {
    const { binPath, nodeModules } = await installBase(scratch, override);

    // Control: one process, alone, must pass before any concurrent batch runs.
    const controlDir = await freshProjectDir(scratch, "control", nodeModules);
    const control = await runPreflight(binPath, controlDir, BATCH_TIMEOUT_MS);
    if (control.code !== 0) {
      process.stderr.write(`control run failed: exit ${control.code}\n${control.out}\n`);
      process.exitCode = 1;
      return;
    }
    const controlResidue = residue(controlDir);
    if (controlResidue.length) {
      process.stderr.write(`control run left residue: ${controlResidue.join(", ")}\n`);
      process.exitCode = 1;
      return;
    }

    for (let i = 1; i <= batches; i++) {
      const dir = await freshProjectDir(scratch, `batch-${i}`, nodeModules);
      const result = await runBatch(binPath, dir);
      process.stdout.write(`[${result.ok ? "PASS" : "FAIL"}] batch-${i} — ${result.detail}\n`);
      if (result.ok) passed++;
    }
  } finally {
    await fsp.rm(scratch, { recursive: true, force: true });
  }

  process.stdout.write(`${passed}/${batches} zero exits\n`);
  process.exitCode = passed === batches ? 0 : 1;
}

module.exports = { installBase, freshProjectDir, runPreflight, runBatch, residue, parseArgs };

if (require.main === module) {
  main().catch((error) => { process.stderr.write(`${error.stack || error.message}\n`); process.exitCode = 1; });
}
