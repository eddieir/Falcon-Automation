#!/usr/bin/env node
"use strict";

/**
 * CLI: node scripts/migrate/import.js <dir|file...> --root <dir> --out <inventory.json> [--mode strict|warn|tests]
 *
 * Parses the given Playwright TypeScript spec files (static syntax only; see
 * src/core/migrate/PlaywrightImport.js) and writes a versioned plan +
 * inventory JSON document. `--mode strict` (default) exits 3 and writes nothing
 * if any construct is unsupported. `--mode warn` writes the document for
 * inspection; the exporter refuses to turn it into tests. `--mode tests` keeps
 * the tests that are fully supported, lists every other test as not migrated,
 * and exits 3 if none could be imported.
 */

const fs = require("fs");
const path = require("path");
const { importSpecs, ImportError, confinePath, MAX_FILES } = require("../../src/core/migrate/PlaywrightImport");
const { sanitizeField } = require("../../src/core/util/OutputSafe");

const MAX_DEPTH = 32;
const MAX_DIR_ENTRIES = 20000; // entries looked at while listing, before any file is read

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
  if (!["strict", "warn", "tests"].includes(out.mode)) throw new Error("--mode must be strict, warn or tests");
  if (out.inputs.length === 0) throw new Error("at least one input file or directory is required");
  return out;
}

/**
 * List .ts files under `p`, which must already resolve inside `root` with no symlink on the way.
 * Bounds on depth, entries looked at and files found apply while listing, so a huge or hostile
 * tree is refused before any of it is read. Symlinks are never followed; they are reported in `skipped`.
 */
async function listTsFiles(root, p, state = { entries: 0, files: [], skipped: [] }, depth = 0) {
  const abs = await confinePath(root, p);
  const st = await fs.promises.lstat(abs);
  if (st.isFile()) {
    state.files.push(path.relative(root, abs));
    if (state.files.length > MAX_FILES) throw new ImportError(`too many files (max ${MAX_FILES})`, "IMP030");
    return state;
  }
  if (!st.isDirectory()) throw new ImportError(`${p}: not a file or directory`, "IMP030");
  if (depth > MAX_DEPTH) throw new ImportError(`${p}: directory tree too deep`, "IMP030");
  const entries = await fs.promises.readdir(abs, { withFileTypes: true });
  state.entries += entries.length;
  if (state.entries > MAX_DIR_ENTRIES) throw new ImportError(`too many directory entries (max ${MAX_DIR_ENTRIES})`, "IMP030");
  for (const e of entries.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))) {
    const child = path.join(path.relative(root, abs), e.name);
    if (e.isSymbolicLink()) state.skipped.push(child);
    else if (e.isDirectory()) await listTsFiles(root, child, state, depth + 1);
    else if (e.isFile() && /\.ts$/.test(e.name)) {
      state.files.push(child);
      if (state.files.length > MAX_FILES) throw new ImportError(`too many files (max ${MAX_FILES})`, "IMP030");
    }
  }
  return state;
}

/** The output must be a new or previous .json file that is none of the inputs, even through a link. */
async function assertSafeOutput(out, root, inputs) {
  if (path.extname(out) !== ".json") throw new ImportError(`${out}: --out must be a .json file`, "IMP030");
  let realParent;
  try {
    realParent = await fs.promises.realpath(path.dirname(out));
  } catch {
    return; // the parent does not exist yet; writeAtomic creates it, and nothing there can be an input
  }
  const target = path.join(realParent, path.basename(out));
  const existing = await fs.promises.lstat(target).catch(() => null);
  if (existing && !existing.isFile()) throw new ImportError(`${out}: --out exists and is not a regular file`, "IMP030");
  for (const f of inputs) {
    const input = path.join(root, f);
    const inputStat = await fs.promises.stat(input);
    if (input === target || (existing && existing.ino === inputStat.ino && existing.dev === inputStat.dev)) {
      throw new ImportError(`${out}: --out would overwrite the input ${f}`, "IMP031");
    }
  }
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

const USAGE = `usage: import.js <file|dir>... --root <dir> --out <plan.json> [--mode strict|warn|tests]
  Reads Playwright TypeScript as data (never runs it) and writes a migration plan.
  strict (default) refuses any unsupported construct; warn lists them; tests keeps the supported tests and lists the rest.
`;

async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) { process.stdout.write(USAGE); return 0; }
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`${sanitizeField(e.message)}\n`);
    return 2;
  }
  let root;
  let files;
  const out = path.resolve(args.out);
  try {
    root = await fs.promises.realpath(path.resolve(args.root));
    const state = { entries: 0, files: [], skipped: [] };
    for (const p of args.inputs) await listTsFiles(root, p, state);
    files = [...new Set(state.files)].sort();
    for (const skipped of state.skipped) process.stderr.write(`skipped symlink: ${sanitizeField(skipped)}\n`);
    if (files.length === 0) {
      process.stderr.write("no .ts files found\n");
      return 2;
    }
    await assertSafeOutput(out, root, files);
  } catch (e) {
    process.stderr.write(`${e.code || "ERR"}: ${sanitizeField(e.message)}\n`);
    return 2;
  }

  let result;
  try {
    result = await importSpecs(files, { root, granularity: args.mode === "tests" ? "test" : "file" });
  } catch (e) {
    if (e instanceof ImportError) {
      process.stderr.write(`${e.code}: ${sanitizeField(e.message)}\n`);
      return 2;
    }
    process.stderr.write(`ERR: ${sanitizeField(e.message)}\n`);
    return 1;
  }

  const unsupported = result.inventory.filter((i) => i.class === "unsupported");
  if (args.mode === "strict" && result.warningCount > 0) {
    for (const item of unsupported) process.stderr.write(`${sanitizeField(item.file)}:${item.line} ${item.code} ${item.construct}\n`);
    process.stderr.write(`strict mode: ${result.warningCount} unsupported construct(s); no plan written\n`);
    return 3;
  }
  if (args.mode === "tests") {
    for (const o of result.omitted) {
      process.stderr.write(`not migrated: ${sanitizeField(o.file)}:${o.line} ${JSON.stringify(o.name)} (${o.reasons.map((r) => `${r.code} ${r.construct}`).join("; ")})\n`);
    }
    if (result.plan.length === 0) {
      process.stderr.write(`tests mode: no test could be imported (${result.omitted.length} not migrated); no plan written\n`);
      return 3;
    }
  }

  await writeAtomic(out, JSON.stringify(result, null, 2) + "\n");

  if (args.mode === "warn") {
    for (const item of unsupported) process.stderr.write(`warning: ${sanitizeField(item.file)}:${item.line} ${item.code} ${item.construct}\n`);
  }
  const tail = args.mode === "tests" ? `${result.plan.length} imported, ${result.omitted.length} not migrated` : `${result.plan.length} test(s), ${result.warningCount} warning(s)`;
  process.stdout.write(`wrote ${out} (${tail})\n`);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((e) => {
      process.stderr.write(`ERR: ${sanitizeField(e.message)}\n`);
      process.exit(1);
    });
}

module.exports = { main, parseArgs, listTsFiles };
