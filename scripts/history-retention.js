#!/usr/bin/env node
/**
 * scripts/history-retention.js — retention and signed-audit-export CLI
 * (#90/#93 remaining gap). Wraps src/core/history/Retention.js and
 * src/core/history/AuditExport.js; adds no new policy logic of its own.
 *
 * Usage:
 *   node scripts/history-retention.js plan   --root=<dir> --policy=<file>
 *   node scripts/history-retention.js apply  --root=<dir> --policy=<file> --apply
 *   node scripts/history-retention.js export --root=<dir> --project=<name> [--class=<name>] --out=<file> [--alg=hmac-sha256|ed25519]
 *   node scripts/history-retention.js verify --export=<file>
 *
 * `export` requires the environment variable FALCON_AUDIT_KEY_FILE to point
 * at a key file that is a regular file, not a symlink, and mode 0600 (the
 * same check AuditExport.loadKey already enforces; this CLI never relaxes
 * it). `verify` reads FALCON_AUDIT_KEY_FILE when present to authenticate a
 * signed export; it is optional only for a legacy/unsigned export, which is
 * still reported as nonzero (see exit codes).
 *
 * `plan` performs zero filesystem writes. `apply` performs writes only when
 * `--apply` is given explicitly; without it, apply is refused as a usage
 * error.
 *
 * Output: plan/apply print the Retention plan/apply result as JSON — file
 * names and record ids only, never the `--root` value itself or any other
 * filesystem path supplied on the command line. export prints a one-line
 * summary (record counts) and never the key file path or key bytes. verify
 * prints only the verification status. All free-form argument values that
 * appear in an error message are passed through sanitizeField first.
 *
 * Exit codes:
 *   0 - success: plan/apply/export completed, or verify found the export
 *       authentic ({ok:true, status:"verified"}).
 *   1 - verify only: the export parsed but is not authentic — tampered,
 *       wrong/missing key, malformed export shape, or legacy/unsigned.
 *   2 - usage or invalid input: unknown subcommand/flag, missing required
 *       flag, unreadable/invalid policy or records file, invalid --alg,
 *       apply without --apply, or export without FALCON_AUDIT_KEY_FILE.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const Retention = require(path.join("..", "src", "core", "history", "Retention"));
const AuditExport = require(path.join("..", "src", "core", "history", "AuditExport"));
const { sanitizeField } = require(path.join("..", "src", "core", "util", "OutputSafe"));

const USAGE = [
  "Usage: node scripts/history-retention.js plan   --root=<dir> --policy=<file>",
  "       node scripts/history-retention.js apply  --root=<dir> --policy=<file> --apply",
  "       node scripts/history-retention.js export --root=<dir> --project=<name> [--class=<name>] --out=<file> [--alg=hmac-sha256|ed25519]",
  "       node scripts/history-retention.js verify --export=<file>",
].join("\n");

const SUBCOMMANDS = ["plan", "apply", "export", "verify"];
const CLASS_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const MAX_FILE_BYTES = 10 * 1024 * 1024;

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 2;
  }
}

class VerifyFailedError extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 1;
  }
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!SUBCOMMANDS.includes(command)) {
    throw new UsageError(command === undefined ? "Missing subcommand." : `Unknown subcommand "${sanitizeField(command)}".`);
  }
  const allowedByCommand = {
    plan: new Set(["--root", "--policy"]),
    apply: new Set(["--root", "--policy", "--apply"]),
    export: new Set(["--root", "--project", "--class", "--out", "--alg"]),
    verify: new Set(["--export"]),
  };
  const allowed = allowedByCommand[command];
  const opts = { command };
  const seen = new Set();
  for (const arg of rest) {
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const value = eq === -1 ? null : arg.slice(eq + 1);
    if (!allowed.has(name)) throw new UsageError(`Unrecognised argument "${sanitizeField(arg)}" for "${command}".`);
    if (seen.has(name)) throw new UsageError(`${name} was given more than once.`);
    seen.add(name);
    if (name === "--apply") {
      if (value !== null) throw new UsageError("--apply takes no value.");
      opts.apply = true;
    } else {
      if (value === null || value.length === 0) throw new UsageError(`${name} requires a value.`);
      opts[name.slice(2)] = value;
    }
  }
  if (command === "plan" || command === "apply") {
    if (!opts.root) throw new UsageError("--root is required.");
    if (!opts.policy) throw new UsageError("--policy is required.");
  }
  if (command === "apply" && opts.apply !== true) {
    throw new UsageError("apply requires the explicit --apply flag.");
  }
  if (command === "export") {
    if (!opts.root) throw new UsageError("--root is required.");
    if (!opts.project) throw new UsageError("--project is required.");
    if (!opts.out) throw new UsageError("--out is required.");
    if (opts.class !== undefined && !CLASS_NAME_RE.test(opts.class)) throw new UsageError("--class is invalid.");
    opts.class = opts.class || "run_history";
    opts.alg = opts.alg || "hmac-sha256";
    if (opts.alg !== "hmac-sha256" && opts.alg !== "ed25519") throw new UsageError("--alg must be hmac-sha256 or ed25519.");
  }
  if (command === "verify" && !opts.export) throw new UsageError("--export is required.");
  return opts;
}

/** Read a small regular, non-symlink JSON file. Never echoes the path on failure. */
function readJsonFile(filePath, label) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch {
    throw new UsageError(`Cannot read the ${label} file.`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new UsageError(`The ${label} file is not a regular file.`);
  if (stat.size > MAX_FILE_BYTES) throw new UsageError(`The ${label} file is too large.`);
  let raw;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    throw new UsageError(`Cannot read the ${label} file.`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new UsageError(`The ${label} file is not valid JSON.`);
  }
}

function listRecordsUnder(root, cls) {
  const dir = path.join(root, cls);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    if (e && e.code === "ENOENT") return [];
    throw new UsageError("Cannot read the records directory.");
  }
  const records = [];
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!entry.isFile() || !/^[A-Za-z0-9._-]{1,64}\.json$/.test(entry.name)) continue;
    const st = fs.lstatSync(path.join(dir, entry.name));
    if (st.isSymbolicLink() || !st.isFile()) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, entry.name), "utf8"));
      records.push(parsed);
    } catch {
      // unreadable/corrupt record files are skipped here (Retention.plan
      // already quarantines them on its own read path); export only ever
      // sees valid JSON records.
    }
  }
  return records;
}

function cmdPlanOrApply(opts) {
  const policy = readJsonFile(path.resolve(opts.policy), "policy");
  if (opts.command === "plan") {
    const result = Retention.plan({ root: path.resolve(opts.root), policy });
    if (!result.ok) throw new UsageError(`Invalid plan input (${sanitizeField(result.reason)}).`);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }
  return Retention.apply({ root: path.resolve(opts.root), policy, apply: true }).then((result) => {
    if (!result.ok) throw new UsageError(`Invalid apply input (${sanitizeField(result.reason)}).`);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  });
}

function cmdExport(opts) {
  const keyFile = process.env.FALCON_AUDIT_KEY_FILE;
  if (!keyFile) throw new UsageError("FALCON_AUDIT_KEY_FILE is required for export.");
  const records = listRecordsUnder(path.resolve(opts.root), opts.class);
  const out = AuditExport.createExport({ records, project: opts.project, keyFile, alg: opts.alg });
  if (!out.ok) throw new UsageError(`Export failed (${sanitizeField(out.reason)}).`);
  const outPath = path.resolve(opts.out);
  const stat = fs.existsSync(outPath) ? fs.lstatSync(outPath) : null;
  if (stat && stat.isSymbolicLink()) throw new UsageError("Refusing to write export through a symlink.");
  fs.writeFileSync(outPath, `${JSON.stringify(out.export, null, 2)}\n`, { mode: 0o600 });
  process.stdout.write(
    `export: ${out.export.records.length} record(s) written, ${out.excludedCrossProject} cross-project excluded, ${out.excludedInvalid} invalid excluded\n`
  );
  return 0;
}

function cmdVerify(opts) {
  const exportObj = readJsonFile(path.resolve(opts.export), "export");
  const keyFile = process.env.FALCON_AUDIT_KEY_FILE;
  const verified = AuditExport.verifyExport(keyFile ? { exportObj, keyFile } : { exportObj });
  if (verified.ok && verified.status === "verified") {
    process.stdout.write("verify: authentic\n");
    return 0;
  }
  const why = verified.ok ? verified.status : verified.reason;
  throw new VerifyFailedError(`verify: not authentic (${sanitizeField(why)})`);
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.command === "plan" || opts.command === "apply") return cmdPlanOrApply(opts);
  if (opts.command === "export") return cmdExport(opts);
  return cmdVerify(opts);
}

function fail(error) {
  if (error instanceof UsageError) {
    process.stderr.write(`${sanitizeField(error.message)}\n${USAGE}\n`);
    process.exitCode = error.exitCode;
    return;
  }
  if (error instanceof VerifyFailedError) {
    process.stderr.write(`${sanitizeField(error.message)}\n`);
    process.exitCode = error.exitCode;
    return;
  }
  try {
    process.stderr.write("history-retention: unexpected internal error.\n");
  } catch {
    /* stderr gone */
  }
  process.exitCode = 2;
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch(fail);
}

module.exports = { parseArgs };
