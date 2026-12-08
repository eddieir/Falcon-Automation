#!/usr/bin/env node
"use strict";

/**
 * CLI: node scripts/migrate/import.js <dir|file...> --root <dir> --out <inventory.json> [--mode strict|warn]
 *
 * Parses the given Playwright TypeScript spec files (static syntax only; see
 * src/core/migrate/PlaywrightImport.js) and writes a versioned plan +
 * inventory JSON document. `--mode strict` (default) exits 3 and writes nothing
 * if any construct is unsupported. `--mode warn` writes the document for
 * inspection; the exporter refuses to turn it into tests.
 */

const fs = require("fs");
const path = require("path");
const { importSpecs, ImportError } = require("../../src/core/migrate/PlaywrightImport");

function parseArgs(argv) {
  const out = { inputs: [], mode: "strict" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root") out.root = argv[++i];
    else if (a === "--out") out.out = argv[++i];
    else if (a === "--mode") out.mode = argv[++i];
    else if (a.startsWith("--")) throw new Error(`Unknown option: ${a}`);
    else out.inputs.push(a);
  }
  if (!out.root) throw new Error("--root is required");
  if (!out.out) throw new Error("--out is required");
  if (out.mode !== "strict" && out.mode !== "warn") throw new Error("--mode must be strict or warn");
  if (out.inputs.length === 0) throw new Error("at least one input file or directory is required");
  return out;
}

async function listTsFiles(root, p) {
  const abs = path.resolve(root, p);
  const st = await fs.promises.stat(abs);
  if (st.isFile()) return [path.relative(root, abs)];
  const entries = await fs.promises.readdir(abs, { withFileTypes: true });
  const files = [];
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (e.isDirectory()) files.push(...(await listTsFiles(root, path.join(p, e.name))));
    else if (e.isFile() && /\.ts$/.test(e.name)) files.push(path.relative(root, path.join(abs, e.name)));
  }
  return files;
}

async function writeAtomic(target, text) {
  const tmp = `${target}.${process.pid}.tmp`;
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  try {
    await fs.promises.writeFile(tmp, text, { mode: 0o600, flag: "wx" });
    await fs.promises.rename(tmp, target);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 2;
  }
  const root = path.resolve(args.root);
  let files;
  try {
    const lists = await Promise.all(args.inputs.map((p) => listTsFiles(root, p)));
    files = lists.flat().sort();
  } catch (e) {
    process.stderr.write(`${e.code || "ERR"}: ${e.message}\n`);
    return 2;
  }
  if (files.length === 0) {
    process.stderr.write("no .ts files found\n");
    return 2;
  }

  let result;
  try {
    result = await importSpecs(files, { root });
  } catch (e) {
    if (e instanceof ImportError) {
      process.stderr.write(`${e.code}: ${e.message}\n`);
      return 2;
    }
    process.stderr.write(`ERR: ${e.message}\n`);
    return 1;
  }

  if (args.mode === "strict" && result.warningCount > 0) {
    for (const item of result.inventory.filter((i) => i.class === "unsupported")) {
      process.stderr.write(`${item.file}:${item.line} ${item.code} ${item.construct}\n`);
    }
    process.stderr.write(`strict mode: ${result.warningCount} unsupported construct(s); no plan written\n`);
    return 3;
  }

  const out = path.resolve(args.out);
  await writeAtomic(out, JSON.stringify(result, null, 2) + "\n");

  if (result.warningCount > 0) {
    for (const item of result.inventory.filter((i) => i.class === "unsupported")) {
      process.stderr.write(`warning: ${item.file}:${item.line} ${item.code} ${item.construct}\n`);
    }
  }
  process.stdout.write(`wrote ${out} (${result.plan.length} test(s), ${result.warningCount} warning(s))\n`);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => {
      process.stderr.write(`ERR: ${e.message}\n`);
      process.exit(1);
    });
}

module.exports = { main, parseArgs, listTsFiles };
