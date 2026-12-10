"use strict";

const RUN_ID_RE = /^[a-z0-9][a-z0-9-]{5,62}$/;
const MAX_MESSAGE = 300;
const MAX_ECHO = 40;

function sanitize(value) {
  const s = String(value === undefined ? "" : value)
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, MAX_ECHO);
  return JSON.stringify(s);
}

function fail(message) {
  return { ok: false, message: String(message).slice(0, MAX_MESSAGE) };
}

function strictInt(text, min, max) {
  if (typeof text !== "string" || !/^[1-9][0-9]{0,5}$|^0$/.test(text)) return null;
  const n = Number(text);
  return n >= min && n <= max ? n : null;
}

/**
 * Parse parallel/shard/merge flags from an argv slice (no node/script entries).
 * Unrelated flags are ignored; the flags handled here are strict.
 */
function parseParallelArgs(argv) {
  const out = { ok: true, workers: 1, shard: null, runId: null, merge: null };
  if (!Array.isArray(argv)) return fail("argv must be an array");
  const seen = new Set();
  let input = null;
  let expectTotal = null;
  let mergeCmd = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== "string") return fail("Invalid argument type");
    if (i === 0 && arg === "merge") {
      mergeCmd = true;
      continue;
    }
    const m = /^--(workers|shard|run-id|input|expect-total)(?:=([\s\S]*))?$/.exec(arg);
    if (!m) continue;
    const name = m[1];
    const value = m[2];
    if (seen.has(name)) return fail(`Duplicate flag --${name}`);
    seen.add(name);
    if (value === undefined) return fail(`--${name} requires a value (use --${name}=<value>)`);
    if (name === "workers") {
      const n = strictInt(value, 1, 16);
      if (n === null) return fail(`--workers must be an integer from 1 to 16, got ${sanitize(value)}`);
      out.workers = n;
    } else if (name === "shard") {
      const sm = /^([0-9]{1,3})\/([0-9]{1,3})$/.exec(value);
      const idx = sm ? strictInt(sm[1], 1, 64) : null;
      const total = sm ? strictInt(sm[2], 1, 64) : null;
      if (idx === null || total === null || idx > total) {
        return fail(`--shard must be I/N with N from 1 to 64 and 1<=I<=N, got ${sanitize(value)}`);
      }
      out.shard = { index: idx, total };
    } else if (name === "run-id") {
      if (!RUN_ID_RE.test(value)) {
        return fail(`--run-id must match ^[a-z0-9][a-z0-9-]{5,62}$, got ${sanitize(value)}`);
      }
      out.runId = value;
    } else if (name === "input") {
      if (value === "" || value.length > 1024 || /[\x00-\x1f]/.test(value)) {
        return fail(`--input must be a non-empty path, got ${sanitize(value)}`);
      }
      input = value;
    } else if (name === "expect-total") {
      const n = strictInt(value, 1, 64);
      if (n === null) return fail(`--expect-total must be an integer from 1 to 64, got ${sanitize(value)}`);
      expectTotal = n;
    }
  }
  if (out.shard && !out.runId) return fail("--shard requires --run-id");
  if (out.runId && !out.shard && !mergeCmd) return fail("--run-id is only valid with --shard");
  if (mergeCmd) {
    if (input === null) return fail("merge requires --input=<dir>");
    if (seen.has("workers") || seen.has("shard") || seen.has("run-id")) {
      return fail("merge cannot be combined with --workers, --shard or --run-id");
    }
    out.merge = { input, expectTotal };
  } else if (input !== null || expectTotal !== null) {
    return fail("--input and --expect-total are only valid with the merge command");
  }
  return out;
}

const SHA40_RE = /^[0-9a-f]{40}$/;

/**
 * Parse #89 impact-selection flags: --select-impacted=<map file>,
 * --base=<40-hex sha>, --full-run (no value). Opt-in only: when neither flag
 * is present the result is simply {ok:true, select:null, base:null,
 * fullRun:false} and callers must treat that as "default, unchanged".
 * --select-impacted requires --base (there is nothing to diff against
 * otherwise). --full-run never requires the others; design 3.1 states it
 * always wins over a selection when both are given.
 */
const MANDATORY_ID_RE = /^[A-Za-z0-9._-]{1,200}$/;
const MANDATORY_MAX_IDS = 200;

/**
 * --mandatory=<id1,id2,...> names gate ids (e.g. approved-contract plan
 * basenames) that must never be skipped by selection, regardless of what
 * the impact map says (#91 item 1b). Optional; only meaningful alongside
 * --select-impacted. Defaults to an empty list, so a run with no impact
 * flags at all is unaffected (A12, default unchanged).
 */
function parseImpactArgs(argv) {
  const out = { ok: true, select: null, base: null, fullRun: false, mandatory: [] };
  if (!Array.isArray(argv)) return fail("argv must be an array");
  const seen = new Set();
  for (const arg of argv) {
    if (typeof arg !== "string") return fail("Invalid argument type");
    if (arg === "--full-run") {
      if (seen.has("full-run")) return fail("Duplicate flag --full-run");
      seen.add("full-run");
      out.fullRun = true;
      continue;
    }
    const m = /^--(select-impacted|base|mandatory)(?:=([\s\S]*))?$/.exec(arg);
    if (!m) continue;
    const name = m[1];
    const value = m[2];
    if (seen.has(name)) return fail(`Duplicate flag --${name}`);
    seen.add(name);
    if (value === undefined) return fail(`--${name} requires a value (use --${name}=<value>)`);
    if (name === "select-impacted") {
      if (value === "" || value.length > 1024 || /[\x00-\x1f]/.test(value)) {
        return fail(`--select-impacted must be a non-empty path, got ${sanitize(value)}`);
      }
      out.select = value;
    } else if (name === "base") {
      if (!SHA40_RE.test(value)) {
        return fail(`--base must be a 40-hex git SHA, got ${sanitize(value)}`);
      }
      out.base = value;
    } else if (name === "mandatory") {
      if (value === "" || value.length > 4096) {
        return fail(`--mandatory must be a non-empty comma-separated id list, got ${sanitize(value)}`);
      }
      const ids = value.split(",");
      if (ids.length > MANDATORY_MAX_IDS) return fail(`--mandatory lists too many ids (max ${MANDATORY_MAX_IDS})`);
      for (const id of ids) {
        if (!MANDATORY_ID_RE.test(id)) return fail(`--mandatory id invalid: ${sanitize(id)}`);
      }
      out.mandatory = [...new Set(ids)];
    }
  }
  if (out.select && !out.base) return fail("--select-impacted requires --base=<40-hex sha>");
  if (out.base && !out.select) return fail("--base is only valid with --select-impacted");
  if (out.mandatory.length > 0 && !out.select) return fail("--mandatory is only valid with --select-impacted");
  return out;
}

const BUDGET_FLAGS = Object.freeze([
  ["max-wall-ms", "maxWallMs"],
  ["max-pages", "maxPages"],
  ["max-browsers", "maxBrowsers"],
  ["max-provider-attempts", "maxProviderAttempts"],
  ["max-tokens-per-step", "maxTokensPerStep"],
  ["max-tokens-run", "maxTokensRun"],
  ["max-retries-per-step", "maxRetriesPerStep"],
]);

function strictPositiveInt(text) {
  if (typeof text !== "string" || !/^[1-9][0-9]{0,9}$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * Parse #91 run-budget flags (design 3.2). Every `--max-*` flag is optional
 * (unset = unlimited, today's default behavior); when present it must be a
 * strictly positive integer — 0, negative, decimal, NaN/Infinity-shaped and
 * non-numeric values are all rejected. `--budget-global-cap` (no value)
 * marks that the caller wants a single real-time cap enforced as one shared
 * pool across shard processes, which this module cannot prove and must
 * refuse when combined with --shard (see RunBudget.refuseIfUnprovable).
 */
function parseBudgetArgs(argv) {
  const out = { ok: true, limits: {}, globalCapRequested: false, hasAny: false };
  if (!Array.isArray(argv)) return fail("argv must be an array");
  const seen = new Set();
  for (const arg of argv) {
    if (typeof arg !== "string") return fail("Invalid argument type");
    if (arg === "--budget-global-cap") {
      if (seen.has("budget-global-cap")) return fail("Duplicate flag --budget-global-cap");
      seen.add("budget-global-cap");
      out.globalCapRequested = true;
      out.hasAny = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const flagName = (eq === -1 ? arg : arg.slice(0, eq)).replace(/^--/, "");
    const entry = BUDGET_FLAGS.find(([flag]) => flag === flagName);
    if (!entry || !arg.startsWith("--")) continue;
    const [flag, limitKey] = entry;
    if (seen.has(flag)) return fail(`Duplicate flag --${flag}`);
    seen.add(flag);
    const value = eq === -1 ? undefined : arg.slice(eq + 1);
    if (value === undefined) return fail(`--${flag} requires a value (use --${flag}=<value>)`);
    const n = strictPositiveInt(value);
    if (n === null) return fail(`--${flag} must be a positive integer, got ${sanitize(value)}`);
    out.limits[limitKey] = n;
    out.hasAny = true;
  }
  return out;
}

module.exports = { parseParallelArgs, parseImpactArgs, parseBudgetArgs, RUN_ID_RE };
