"use strict";

/**
 * FalconObserverReporter — a passive Playwright reporter for a
 * consumer-owned suite (`reporter: [["falcon-automation/reporter"]]`). It
 * only reads lifecycle hooks and already-collected attachments: no page
 * access, no rerun, no model call, and `onEnd` never returns a value (a
 * non-undefined return from `onEnd` can override the process exit code in
 * newer Playwright versions — this reporter must never do that).
 *
 * Every hook is wrapped in try/catch. A write failure only logs a warning;
 * it can never turn a failing run green, and it can never throw out of a
 * reporter hook (which would abort the host run).
 *
 * Lazy imports only: nothing in this file's top-level scope requires
 * AIHealer, the dashboard, `openai`, or `pg`. A lean `npm install` of this
 * package must be able to load this reporter without any of those.
 */

const EXPECTED_EVIDENCE_KEYS = Object.freeze(["accessibleNameHash", "attrNames", "origin", "role", "tag"]);
const MESSAGE_MAX_BYTES = 2048;
const MAX_STACK_FRAMES = 10;
const MAX_EVIDENCE_ENTRIES = 5;
const MAX_ATTACHMENT_READ_BYTES = 4096;
const DEFAULT_OUTPUT_DIR = ".falcon/observer";
const LOCATOR_PATTERN = /locator\(\s*(['"])([\s\S]*?)\1\s*\)/;

// Beyond Schemas.redactText: the report can end up in CI artifacts. Kept here so
// stored selectors in the parallel journals are not rewritten by these.
const EXTRA_SECRETS = [
  [/\b(Set-Cookie|Cookie)\s*:[^\n]*/gi, "$1: [redacted]"],
  // Quoted or prefixed values (JSON bodies, PGPASSWORD=...). Bounded, so it stays linear.
  [/((?:token|password|passwd|secret|api[_-]?key)(?:\\?["'])?\s{0,8}[=:]\s{0,8})(?:\\?"[^"\n]{0,512}"|'[^'\n]{0,512}'|[^\s&;,"'[\\]{1,512})/gi, "$1[redacted]"],
  [/\bBasic\s{1,8}[A-Za-z0-9+/=]{8,}/g, "Basic [redacted]"],
  [/\b(?:gh[pousr]_\w{16,}|github_pat_\w{20,}|npm_\w{20,}|AKIA[0-9A-Z]{16}|sk-[\w-]{8,}|xox[abprs]-[\w-]{8,})/g, "[redacted]"],
  [/[\w.%+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){0,8}\.[a-z]{2,24}/gi, "[redacted]"],
];

// Error text is attacker-sized and only its first few KB are stored: bound it before matching.
const REDACT_INPUT_MAX = 16384;

function redact(text) {
  let s = cut(String(text ?? ""), REDACT_INPUT_MAX);
  const { redactText, URL_USERINFO } = require("../parallel/Schemas");
  // Login details first: the email pattern would otherwise eat "password@host" and leave the rest.
  s = s.replace(URL_USERINFO, "$1[redacted]@");
  for (const [re, to] of EXTRA_SECRETS) s = s.replace(re, to);
  return redactText(s);
}

/** slice() that never ends on half of a surrogate pair. */
function cut(s, n) {
  return s.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");
}

/** True when a folder between `base` and `dir` is a symlink that would redirect the write. */
async function hasSymlink(fs, path, base, dir) {
  const inside = path.relative(base, dir);
  const outside = inside.startsWith("..") || path.isAbsolute(inside);
  // An absolute folder elsewhere was chosen by the config: check it and its parent only, since
  // higher links (macOS /var, /tmp) are normal.
  let current = outside ? path.dirname(path.dirname(dir)) : base;
  for (const part of path.relative(current, dir).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      if ((await fs.promises.lstat(current)).isSymbolicLink()) return true;
    } catch {
      return false; // does not exist yet — mkdir below creates it
    }
  }
  return false;
}

/** A small regular file only: never follows a symlink, never blocks, never reads past the cap. */
function readSmall(file) {
  const fs = require("node:fs");
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { size: null, buffer: null };
    if (stat.size > MAX_ATTACHMENT_READ_BYTES) return { size: stat.size, buffer: null };
    const buffer = Buffer.alloc(stat.size);
    const read = fs.readSync(fd, buffer, 0, stat.size, 0);
    return { size: stat.size, buffer: buffer.subarray(0, read) };
  } catch {
    return { size: null, buffer: null };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const _short = (v) => v === null || (typeof v === "string" && v.length <= 128);

// Fixed text only: error detail can carry secrets, and Logger would write a
// log file into the consumer's project.
// `why` is always a literal from this file.
function _warn(hook, why = "error") {
  try {
    process.stderr.write(`FalconObserverReporter: ${hook} failed (${why}); observer evidence may be incomplete.\n`);
  } catch {
    // Warning must never throw out of a reporter hook.
  }
}

class FalconObserverReporter {
  constructor(options = {}) {
    this._options = options && typeof options === "object" ? options : {};
    this._allowedOrigins = Array.isArray(this._options.allowedOrigins) ? this._options.allowedOrigins : [];
    this._outputDir = typeof this._options.outputDir === "string" ? this._options.outputDir : DEFAULT_OUTPUT_DIR;
    this._memoryPath = typeof this._options.memoryPath === "string" ? this._options.memoryPath : null;
    this._tests = new Map(); // test.id -> test (same object Playwright mutates across retries)
    this._failures = [];
    this._truncated = false;
    this._proposalsRead = undefined; // sentinel: loaded at most once per run, lazily
    this._runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    this._playwrightVersion = "unknown";
  }

  // Tells Playwright this reporter prints no results; its only output is a
  // fixed warning, so test detail never reaches a CI console through it.
  printsToStdio() {
    return false;
  }

  // `config` is the host's own FullConfig, public in both Playwright 1.65 and
  // 1.66 — this is the runner's real version, never Falcon's own resolved
  // `playwright` package (which can differ from the consumer's runner).
  onBegin(config) {
    this._playwrightVersion = "unknown";
    try {
      const v = config && config.version;
      if (typeof v === "string" && v.length <= 32 && /^\d+\.\d+\.\d+[\w.-]*$/.test(v)) this._playwrightVersion = v;
    } catch {
      _warn("onBegin");
    }
  }

  onTestEnd(test, result) {
    try {
      this._record(test, result);
    } catch {
      _warn("onTestEnd");
    }
  }

  async onEnd() {
    try {
      await this._write();
    } catch {
      _warn("onEnd");
    }
    return undefined;
  }

  _record(test, result) {
    if (test && typeof test.id === "string") this._tests.set(test.id, test);
    const status = result && result.status;
    // test.fail() that passes fails the run, so it is listed too.
    const unexpectedPass = status === "passed" && Boolean(test) && test.expectedStatus === "failed";
    if (!unexpectedPass && status !== "failed" && status !== "timedOut" && status !== "interrupted") return;
    // test.fail() that fails exactly as expected is not a failure to report.
    if (test && status === test.expectedStatus) return;
    if (this._failures.length >= 500) {
      this._truncated = true; // bounded output, same posture as other journals
      return;
    }

    const errors = Array.isArray(result && result.errors) ? result.errors : [];
    const primary = errors[0] || (result && result.error) || {};
    const rawMessage = unexpectedPass ? "Expected to fail, but passed."
      : typeof primary.message === "string" ? primary.message : "";
    const message = cut(redact(rawMessage), MESSAGE_MAX_BYTES);
    const rawStack = typeof primary.stack === "string" ? primary.stack : "";
    const stack = redact(rawStack).split("\n").slice(0, MAX_STACK_FRAMES).join("\n").toWellFormed();

    // Bound the input the same way redact() does before a regex runs on it:
    // an unbounded attacker-sized message makes LOCATOR_PATTERN quadratic.
    const locatorMatch = LOCATOR_PATTERN.exec(rawMessage.slice(0, REDACT_INPUT_MAX));
    const locatorText = locatorMatch ? cut(redact(locatorMatch[2]), 300) : null;

    let project = "";
    try {
      if (test && test.parent && typeof test.parent.project === "function") {
        const p = test.parent.project();
        project = p && typeof p.name === "string" ? p.name : "";
      }
    } catch { /* leave project blank rather than guess */ }

    const evidence = this._foldEvidence(result);

    this._failures.push({
      testId: test && typeof test.id === "string" ? test.id : "",
      title: cut(redact(test && typeof test.title === "string" ? test.title : ""), 300),
      project,
      retry: Number.isInteger(result && result.retry) ? result.retry : 0,
      errorClass: status === "timedOut" || /TimeoutError|Timeout \d+ms exceeded/.test(rawMessage) ? "timeout" : "assertion",
      message,
      stack,
      locatorText,
      expectedAction: null,
      domContext: evidence.length > 0 ? "captured" : "unavailable",
      evidence,
      proposal: this._propose(result),
      attachments: this._attachmentMetadata(result),
    });
  }

  /** Per-TEST counts (not per-attempt): each test counted once, by its final
   * `test.outcome()` — 'expected'→passed, 'unexpected'→failed, 'flaky'→flaky,
   * 'skipped'→skipped. A test object whose outcome can't be read is dropped
   * rather than guessed. */
  _summary() {
    const counts = { passed: 0, failed: 0, skipped: 0, flaky: 0 };
    for (const test of this._tests.values()) {
      let outcome;
      try { outcome = typeof test.outcome === "function" ? test.outcome() : null; } catch { outcome = null; }
      if (outcome === "expected") counts.passed++;
      else if (outcome === "unexpected") counts.failed++;
      else if (outcome === "flaky") counts.flaky++;
      else if (outcome === "skipped") counts.skipped++;
    }
    return counts;
  }

  /** Attachment metadata only: {name, contentType, size, sha256} — never bytes, never a raw path. */
  _attachmentMetadata(result) {
    const attachments = Array.isArray(result && result.attachments) ? result.attachments : [];
    const out = [];
    const crypto = require("node:crypto");
    for (const a of attachments) {
      if (!a || typeof a.name !== "string") continue;
      let size = null;
      let sha256 = null;
      try {
        if (Buffer.isBuffer(a.body)) {
          size = a.body.length;
          sha256 = crypto.createHash("sha256").update(a.body).digest("hex");
        } else if (typeof a.path === "string") {
          const file = readSmall(a.path);
          size = file.size;
          if (file.buffer) sha256 = crypto.createHash("sha256").update(file.buffer).digest("hex");
        }
      } catch { /* metadata best-effort only; never surfaces bytes or the path either way */ }
      out.push({ name: redact(a.name).slice(0, 200), contentType: redact(a.contentType).slice(0, 100), size, sha256 });
      if (out.length >= 20) break;
    }
    return out;
  }

  /** Folds a `falcon-target-evidence` attachment into evidence[] only when its
   * key set matches the declared set exactly and its origin is allowed. */
  _foldEvidence(result) {
    const attachments = Array.isArray(result && result.attachments) ? result.attachments : [];
    const out = [];
    const { ATTRIBUTE_ALLOW_LIST } = require("../locator/ElementSignature");
    for (const a of attachments) {
      if (!a || a.name !== "falcon-target-evidence") continue;
      let text = null;
      if (Buffer.isBuffer(a.body)) {
        if (a.body.length <= MAX_ATTACHMENT_READ_BYTES) text = a.body.toString("utf8");
      } else if (typeof a.path === "string") {
        text = readSmall(a.path).buffer?.toString("utf8") ?? null;
      }
      if (!text) continue;

      let record;
      try { record = JSON.parse(text); } catch { continue; }
      if (!record || typeof record !== "object" || Array.isArray(record)) continue;

      const keys = Object.keys(record).sort();
      if (keys.length !== EXPECTED_EVIDENCE_KEYS.length || keys.some((k, i) => k !== EXPECTED_EVIDENCE_KEYS[i])) continue;
      if (typeof record.origin !== "string" || !this._allowedOrigins.includes(record.origin)) continue;

      if (![record.tag, record.role, record.accessibleNameHash].every(_short)) continue;
      if (!Array.isArray(record.attrNames) || !record.attrNames.every((n) => ATTRIBUTE_ALLOW_LIST.includes(n))) continue;

      out.push(record);
      if (out.length >= MAX_EVIDENCE_ENTRIES) break;
    }
    return out;
  }

  /** The identity key comes only from the opt-in fixture; without it the state is "none". */
  _identityKey(result) {
    const attachments = Array.isArray(result && result.attachments) ? result.attachments : [];
    let key = null;
    for (const a of attachments) {
      if (a?.name !== "falcon-target-identity" || !Buffer.isBuffer(a.body) || a.body.length > MAX_ATTACHMENT_READ_BYTES) continue;
      try {
        const candidate = JSON.parse(a.body.toString("utf8")).key;
        // Layout of LocatorIdentity.serialiseIdentity: index 2 is the origin.
        if (this._allowedOrigins.includes(JSON.parse(candidate)[2])) key = candidate;
      } catch { /* malformed: ignored */ }
    }
    return key;
  }

  _propose(result) {
    const Observation = require("./Observation");
    const none = { state: "none", key: null, proposedSelector: null, revision: null, source: "memory" };
    const unavailable = { state: "unavailable", key: null, proposedSelector: null, revision: null, source: "memory" };
    let identityKey = null;
    try {
      identityKey = this._identityKey(result);
      if (!identityKey) return none;
      const Review = require("./ReviewCli");
      // Loaded at most once per run: every failure in this run shares the
      // same read, taken under the same sentinel check.
      if (this._proposalsRead === undefined) {
        this._proposalsRead = Review.loadProposalsReadOnly(this._memoryPath || Review.locatorMemoryPath());
      }
      const read = this._proposalsRead;
      if (!read.ok) return unavailable; // symlink, oversize, bad JSON or unsupported schemaVersion — distinct from "none"
      const ttlDays = Review.ttlDaysFromEnv();
      const proposal = Observation.project({ identityKey }, read, (seenAt) => Review.isProposalExpired(seenAt, ttlDays));
      return { ...proposal, key: redact(proposal.key), proposedSelector: proposal.proposedSelector && redact(proposal.proposedSelector).slice(0, 300) };
    } catch {
      _warn("proposal");
      return identityKey ? unavailable : none;
    }
  }

  async _write() {
    const path = require("node:path");
    const fs = require("node:fs");
    const SafeFs = require("../parallel/SafeFs");

    const absDir = path.isAbsolute(this._outputDir) ? this._outputDir : path.join(process.cwd(), this._outputDir);

    if (await hasSymlink(fs, path, process.cwd(), absDir)) {
      _warn("onEnd", "output directory is a symlink; refusing to write");
      return;
    }

    let falconVersion = "unknown";
    try { falconVersion = require("../../../package.json").version; } catch { /* leave unknown */ }
    const envelope = {
      schema: "falcon.observer/1",
      falconVersion,
      playwrightVersion: this._playwrightVersion,
      generatedAt: new Date().toISOString(),
      summary: this._summary(),
      ...(this._truncated ? { truncated: true } : {}),
      failures: this._failures,
    };
    const json = JSON.stringify(envelope);

    try {
      await fs.promises.mkdir(absDir, { recursive: true, mode: 0o700 });
      const target = SafeFs.resolveUnder(absDir, `run-${this._runId}.json`);
      const written = await SafeFs.writeAtomicPrivate(target, json);
      if (!written.ok) _warn("onEnd", "write failed");
    } catch {
      _warn("onEnd");
    }
  }
}

module.exports = FalconObserverReporter;
module.exports.FalconObserverReporter = FalconObserverReporter;
module.exports.DECLARED_EVIDENCE_KEYS = EXPECTED_EVIDENCE_KEYS;
