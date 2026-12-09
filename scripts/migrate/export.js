#!/usr/bin/env node
"use strict";

/**
 * CLI: node scripts/migrate/export.js --plan <p> --out <dir> --root <dir> [--force] [--approvals <memory path>] [--base-url <url>]
 *
 * Generates deterministic idiomatic TypeScript spec files from a
 * PlaywrightImport plan. See src/core/migrate/PlaywrightExport.js for the
 * generation rules (JSON.stringify-only literals, atomic directory write,
 * refuse-to-overwrite).
 */

const fs = require("fs");
const path = require("path");
const { exportSpecs, ExportError, loadApprovalsMemory } = require("../../src/core/migrate/PlaywrightExport");

function parseArgs(argv) {
  const out = { force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--plan") out.plan = argv[++i];
    else if (a === "--out") out.out = argv[++i];
    else if (a === "--root") out.root = argv[++i];
    else if (a === "--approvals") out.approvals = argv[++i];
    else if (a === "--base-url") out.baseUrl = argv[++i];
    else if (a === "--force") out.force = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  if (!out.plan) throw new Error("--plan is required");
  if (!out.out) throw new Error("--out is required");
  if (!out.root) throw new Error("--root is required");
  return out;
}

const USAGE = `usage: export.js --plan <plan.json> --out <dir> --root <dir> [--approvals <locator memory>] [--base-url <url>] [--force]
  Writes Playwright specs from a migration plan. A locator repair is used only if it was approved for the exact page.
`;

async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) { process.stdout.write(USAGE); return 0; }
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 2;
  }

  let planDoc;
  try {
    planDoc = JSON.parse(await fs.promises.readFile(path.resolve(args.plan), "utf8"));
  } catch (e) {
    process.stderr.write(`cannot read plan: ${e.message}\n`);
    return 2;
  }

  let approvals;
  if (args.approvals) {
    try {
      approvals = await loadApprovalsMemory(path.resolve(args.approvals));
    } catch (e) {
      process.stderr.write(`cannot read approvals: ${e.message}\n`);
      return 2;
    }
  }

  try {
    const result = await exportSpecs(
      planDoc,
      { approvals, baseUrl: args.baseUrl },
      { outDir: args.out, root: path.resolve(args.root), force: args.force }
    );
    process.stdout.write(`wrote ${result.files.length} file(s) to ${args.out}\n`);
    return 0;
  } catch (e) {
    if (e instanceof ExportError) {
      process.stderr.write(`${e.code}: ${e.message}\n`);
      return e.code === "EXP005" ? 4 : 2;
    }
    process.stderr.write(`ERR: ${e.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => {
      process.stderr.write(`ERR: ${e.message}\n`);
      process.exit(1);
    });
}

module.exports = { main, parseArgs };
