"use strict";

/**
 * PlaywrightExport — deterministic, idiomatic TypeScript generation from a
 * PlaywrightImport plan (schemaVersion 1), with optional human-approved
 * locator repairs looked up from a real `LocatorMemory` instance.
 *
 * Every value taken from the plan (names, URLs, locator args, step values)
 * is emitted through `JSON.stringify`, never string-interpolated into code.
 * Only assertions and steps already present in the plan are written; this
 * module creates no new ones.
 *
 * A repair is applied to a step only when ALL of the following hold:
 *   - the step's locator is `page.locator("<one literal string>")` —
 *     exactly one string argument, nothing else;
 *   - the step's action is `click`, `fill` or `selectOption` (never `check`,
 *     never an `expect`);
 *   - the page URL is statically certain at that point in the test: it was
 *     set by the most recent `page.goto(...)` (resolved against the
 *     caller's `baseUrl` if the goto URL is relative) and no `click`,
 *     `check` or `selectOption` has executed since — any of those three can
 *     navigate, so the URL is no longer certain once one of them has run;
 *   - `LocatorIdentity.buildIdentity()` for that exact
 *     `{url, action, originalSelector}` matches a `LocatorMemory` entry
 *     with `getApprovedAlternatives()` returning a usable alternative.
 * Anything else is left out of the generated file and recorded in the diff
 * as skipped.
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const LocatorIdentity = require("../locator/LocatorIdentity");
const { stepShapeOk } = require("./PlaywrightImport");

const SCHEMA_VERSION = 1;

// Plan action -> LocatorIdentity action. `check` is deliberately absent:
// LocatorIdentity.ALLOWED_ACTIONS has no "check", and a repair must never be
// attempted for it.
const REPAIRABLE_ACTIONS = { click: "click", fill: "type", selectOption: "select" };

// Every action can change which page the test is on (a click or Enter can
// navigate, a fill can run script), so none of them leaves the URL certain.
const URL_INVALIDATING_ACTIONS = new Set(["click", "fill", "check", "selectOption"]);

class ExportError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "ExportError";
    this.code = code;
  }
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Load a `LocatorMemory` instance from `memoryPath` without ever mutating
 * the caller's own file: the bytes are copied into a throwaway temp file
 * first, and the store is pointed at that copy. `LocatorMemory` can persist
 * on load (quarantining rows, rotating the rejections ledger, generating a
 * salt), so loading it directly against the real path would risk writing to
 * a file this process has no business modifying.
 *
 * Throws if `memoryPath` cannot be read at all (ENOENT or any other access
 * failure) — a missing/unreadable memory file must fail the export loudly,
 * never fall back to a silent no-repair pass.
 */
async function loadApprovalsMemory(memoryPath, env) {
  const LocatorMemory = require("../locator/LocatorMemory");
  const original = await fs.promises.readFile(memoryPath); // throws if unreadable
  try {
    JSON.parse(original.toString("utf8")); // LocatorMemory would treat bad JSON as an empty store
  } catch {
    throw new ExportError(`${memoryPath}: memory file is not valid JSON`, "EXP007");
  }
  // The returned store outlives this copy: read it only, never record or decide. Everything it needs is
  // loaded into memory by `await memory._queue` below; a test (M87-3) applies a repair after this directory is gone.
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "falcon-approvals-"));
  try {
    const copy = path.join(tmpDir, "locator_memory.json");
    await fs.promises.writeFile(copy, original, { mode: 0o600 });
    const memory = new LocatorMemory({ memoryPath: copy, env });
    await memory._queue;
    const status = memory.envelopeStatus();
    if (status.blocked) throw new ExportError(`${memoryPath}: ${status.reason}`, "EXP007");
    return memory;
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * A plan file is untrusted input: method, action and check names are written
 * as code, so each must be one the importer can produce.
 */
function assertValidPlan(plan) {
  for (const t of plan.plan) {
    if (!t || typeof t.name !== "string" || typeof t.file !== "string" || !Array.isArray(t.steps) || !t.steps.every(stepShapeOk)) {
      throw new ExportError("plan contains a test or step the importer cannot produce", "EXP001");
    }
  }
  if (plan.mode === "tests") {
    if (!Array.isArray(plan.omitted)) throw new ExportError("plan is missing the list of tests that were not migrated", "EXP001");
    if (plan.plan.length === 0) throw new ExportError("plan has no importable test", "EXP001");
  } else if (plan.mode !== undefined && plan.mode !== "file") {
    throw new ExportError("unknown plan mode", "EXP001");
  }
}

/** A deterministic, filesystem-safe slug derived only from the test id (never from free text). */
function slugFromId(id) {
  if (!/^t\d{4,}$/.test(id)) throw new ExportError(`invalid test id: ${id}`, "EXP002");
  return `${id}.spec.ts`;
}

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/**
 * Emit an object literal whose values all come from the plan. Keys that are
 * valid JS identifiers are left unquoted for idiomatic output; anything else
 * (and every value) goes through `JSON.stringify`, so a key or value can
 * never be used to break out of the literal.
 */
function emitObjectLiteral(obj) {
  const parts = Object.keys(obj)
    .sort()
    .map((k) => {
      const keyText = IDENTIFIER_RE.test(k) ? k : JSON.stringify(k);
      return `${keyText}: ${JSON.stringify(obj[k])}`;
    });
  return `{ ${parts.join(", ")} }`;
}

function emitLocator(locator) {
  const argsText = locator.args
    .map((a) => (a.type === "object" ? emitObjectLiteral(a.value) : JSON.stringify(a.value)))
    .join(", ");
  return `page.${locator.method}(${argsText})`;
}

function emitStep(step, repair, lines) {
  if (step.kind === "goto") {
    lines.push(`  await page.goto(${JSON.stringify(step.url)});`);
    return;
  }
  if (step.kind === "action") {
    const argsText = step.args.map((v) => JSON.stringify(v)).join(", ");
    // The repair is used only if the page really is the approved scope when the step runs; a requested
    // URL is not proof of the page (redirects, scripts), so any other page falls back to the source locator.
    const locatorText = repair
      ? `(new URL(page.url()).origin + new URL(page.url()).pathname === ${JSON.stringify(repair.scope)} ? ${emitLocator(repair.locator)} : ${emitLocator(step.locator)})`
      : emitLocator(step.locator);
    lines.push(`  await ${locatorText}.${step.action}(${argsText});`);
    return;
  }
  const locatorText = emitLocator(step.locator);
  if (step.kind === "expect") {
    const argsText = step.args.map((v) => JSON.stringify(v)).join(", ");
    lines.push(`  await expect(${locatorText}).${step.check}(${argsText});`);
  }
}

/** Resolve `goto`'s URL to an absolute http(s) URL, or null if it can't be. */
function resolveGotoUrl(url, baseUrl) {
  try {
    return new URL(url).toString();
  } catch {
    // relative — only resolvable with an explicit base.
  }
  if (!baseUrl) return null;
  try {
    return new URL(url, baseUrl).toString();
  } catch {
    return null;
  }
}

/**
 * Resolve a repair for one action step, or null. Always records exactly one
 * diff entry for the step: `source` (no repair attempted or available),
 * `skipped-repair:<reason>` (a repair was attempted but refused), or
 * `approved-repair` (applied).
 */
function resolveRepair(step, approvals, currentUrl, diff, test) {
  const record = (reason) => diff.push({ file: test.file, line: step.line, reason });

  if (!approvals || step.kind !== "action" || !Object.hasOwn(REPAIRABLE_ACTIONS, step.action)) {
    record("source");
    return null;
  }
  const locator = step.locator;
  if (locator.method !== "locator" || locator.args.length !== 1 || locator.args[0].type !== "string") {
    record("source");
    return null;
  }
  if (!currentUrl) {
    record("skipped-repair:url-unknown");
    return null;
  }
  const built = LocatorIdentity.buildIdentity({
    url: currentUrl,
    action: REPAIRABLE_ACTIONS[step.action],
    originalSelector: locator.args[0].value,
  });
  if (built.status !== "built") {
    record(`skipped-repair:${built.reason}`);
    return null;
  }
  const alternatives = approvals.getApprovedAlternatives(built.identity);
  const approvedAlternative = Array.isArray(alternatives) ? alternatives[0] : null;
  if (!approvedAlternative || typeof approvedAlternative.selector !== "string" || approvedAlternative.selector.length === 0) {
    record("source");
    return null;
  }
  const entry = approvals.getEntry(LocatorIdentity.serialiseIdentity(built.identity));
  if (!entry) {
    record("source");
    return null;
  }
  record(`approved-repair:${entry.revision}`);
  return {
    locator: { method: "locator", args: [{ type: "string", value: approvedAlternative.selector }] },
    scope: `${built.identity.origin}${built.identity.pathname}`,
  };
}

function renderTest(test, approvals, baseUrl, diff) {
  const lines = [];
  lines.push(`test(${JSON.stringify(test.name)}, async ({ page }) => {`);
  let currentUrl = null; // null = the page's URL is not statically certain here
  for (const step of test.steps) {
    if (step.kind === "goto") {
      currentUrl = resolveGotoUrl(step.url, baseUrl);
      diff.push({ file: test.file, line: step.line, reason: "source" });
      emitStep(step, null, lines);
      continue;
    }
    const repair = resolveRepair(step, approvals, currentUrl, diff, test);
    emitStep(step, repair, lines);
    if (step.kind === "action" && URL_INVALIDATING_ACTIONS.has(step.action)) currentUrl = null;
  }
  lines.push("});");
  return lines.join("\n");
}

function renderFile(test, approvals, baseUrl, diff) {
  const header = ['import { test, expect } from "@playwright/test";', ""];
  const body = renderTest(test, approvals, baseUrl, diff);
  return header.concat(body, "").join("\n");
}

/**
 * @param {object} plan - a PlaywrightImport plan document (`{schemaVersion, plan}`)
 * @param {{approvals?: {getApprovedAlternatives(identity:object):Array<object>}, baseUrl?: string}} approvalOpts
 * @param {{outDir: string, root: string, force?: boolean}} writeOpts
 */
async function exportSpecs(plan, { approvals, baseUrl } = {}, { outDir, root, force = false } = {}) {
  if (!plan || plan.schemaVersion !== SCHEMA_VERSION || !Array.isArray(plan.plan)) {
    throw new ExportError("unknown or missing plan schema", "EXP001");
  }
  if (plan.warningCount !== 0 && plan.mode !== "tests") {
    throw new ExportError("plan has unsupported constructs; exporting it would silently drop steps", "EXP008");
  }
  if (!outDir || !root) throw new ExportError("outDir and root are required", "EXP003");
  assertValidPlan(plan);

  const resolvedRoot = path.resolve(root);
  const resolvedOut = path.resolve(resolvedRoot, outDir);
  // Compare real paths so a symlinked parent cannot lead outside the root.
  let rel;
  try {
    const realParent = await fs.promises.realpath(path.dirname(resolvedOut));
    rel = path.relative(await fs.promises.realpath(resolvedRoot), path.join(realParent, path.basename(resolvedOut)));
  } catch {
    throw new ExportError(`${outDir}: parent directory does not exist`, "EXP004");
  }
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new ExportError(`${outDir}: must be a directory inside root`, "EXP004");
  }

  const existing = await fs.promises.lstat(resolvedOut).catch(() => null);
  const exists = existing !== null;
  if (exists && !force) throw new ExportError(`${outDir} already exists (use force to overwrite)`, "EXP005");
  const isPreviousExport = async () => {
    try {
      const diff = JSON.parse(await fs.promises.readFile(path.join(resolvedOut, "diff.json"), "utf8"));
      return diff.schemaVersion === SCHEMA_VERSION && Array.isArray(diff.entries);
    } catch {
      return false;
    }
  };
  if (exists && !(existing.isDirectory() && await isPreviousExport())) {
    throw new ExportError(`${outDir}: not a previous export; refusing to replace it`, "EXP005");
  }

  const tmpDir = `${resolvedOut}.${process.pid}.${Date.now()}.tmp`;
  const files = [];
  const diff = [];
  try {
    await fs.promises.mkdir(tmpDir, { recursive: false });
    const sortedTests = [...plan.plan].sort((a, b) => a.id.localeCompare(b.id));
    for (const test of sortedTests) {
      const name = slugFromId(test.id);
      const text = renderFile(test, approvals, baseUrl, diff);
      const target = path.join(tmpDir, name);
      await fs.promises.writeFile(target, text, { mode: 0o600, flag: "wx" });
      files.push({ path: name, sha256: sha256(Buffer.from(text, "utf8")) });
    }
    diff.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));
    const diffDocument = buildDiffDoc(diff, plan);
    await fs.promises.writeFile(path.join(tmpDir, "diff.json"), JSON.stringify(diffDocument, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    files.push({ path: "diff.json", sha256: sha256(Buffer.from(JSON.stringify(diffDocument, null, 2) + "\n", "utf8")) });

    // Keep the previous export until the new one is in place.
    const previous = exists ? `${tmpDir}.old` : null;
    if (previous) await fs.promises.rename(resolvedOut, previous);
    try {
      await fs.promises.rename(tmpDir, resolvedOut);
    } catch (e) {
      if (previous) await fs.promises.rename(previous, resolvedOut);
      throw e;
    }
    if (previous) await fs.promises.rm(previous, { recursive: true, force: true });
  } catch (e) {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    if (e instanceof ExportError) throw e;
    throw new ExportError(`export failed: ${e.message}`, "EXP006");
  }

  return { files: files.sort((a, b) => a.path.localeCompare(b.path)), diff: buildDiffDoc(diff, plan) };
}

function buildDiffDoc(diff, plan) {
  const doc = { schemaVersion: SCHEMA_VERSION, entries: diff };
  if (plan && plan.mode === "tests") {
    doc.mode = "tests";
    doc.omitted = plan.omitted; // tests the importer could not migrate; written so the export never reads as complete
  }
  return doc;
}

module.exports = {
  SCHEMA_VERSION,
  ExportError,
  exportSpecs,
  loadApprovalsMemory,
  slugFromId,
};
