"use strict";

/**
 * Preflight — `falcon preflight [--example]`.
 *
 * A fast, local, read-mostly check of whether this machine can run Falcon:
 * Node version, the `playwright` peer's installed version against this
 * package's declared range, whether a Chromium binary is present, whether
 * the project-private directory is writable, and whether the target
 * interaction policy has been customized. Prints presence/booleans only —
 * never an env value, a key fragment, or a provider host — and makes no
 * network call. Optional integrations (LLM providers, the dashboard) are
 * never touched.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { projectRoot } = require("../util/projectRoot");

const MIN_NODE_MAJOR = 22;

function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || ""));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function cmp(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/**
 * Minimal support for the one range shape this repo's own peerDependencies
 * use (">=X.Y.Z <A.B.C", space-separated comparators) — no new dependency is
 * added just to parse semver ranges generically.
 */
function versionSatisfies(version, range) {
  const v = parseVersion(version);
  if (!v) return false;
  return String(range).trim().split(/\s+/).every((clause) => {
    const m = /^(>=|<=|>|<|=)(\d+\.\d+\.\d+)/.exec(clause);
    if (!m) return true;
    const bound = parseVersion(m[2]);
    const c = cmp(v, bound);
    switch (m[1]) {
      case ">=": return c >= 0;
      case "<=": return c <= 0;
      case ">": return c > 0;
      case "<": return c < 0;
      default: return c === 0;
    }
  });
}

function nodeCheck() {
  const v = parseVersion(process.version);
  return { version: process.version, ok: Boolean(v && v[0] >= MIN_NODE_MAJOR) };
}

/** Resolve "playwright" the way the consumer's own code would — from their
 * cwd first — falling back to Falcon's own install only so a global/npx
 * install of Falcon with no local playwright peer still reports something.
 * Never resolves Falcon's own bundled copy ahead of the consumer's. */
function _resolvePlaywrightPackageJson(cwd) {
  try {
    return require(require.resolve("playwright/package.json", { paths: [cwd] }));
  } catch { /* not resolvable from cwd */ }
  try {
    return require("playwright/package.json");
  } catch {
    return null;
  }
}
function _resolvePlaywright(cwd) {
  try {
    return require(require.resolve("playwright", { paths: [cwd] }));
  } catch { /* not resolvable from cwd */ }
  try {
    return require("playwright");
  } catch {
    return null;
  }
}

/** Peer is "playwright" (this package's declared peerDependencies entry),
 * read from the installed copy's own package.json — never over the network. */
function peerCheck(cwd = process.cwd()) {
  let declaredRange = null;
  try {
    declaredRange = require("../../../package.json").peerDependencies.playwright;
  } catch { /* unreadable: treated as unknown, never fatal */ }
  const pkg = _resolvePlaywrightPackageJson(cwd);
  const installedVersion = pkg && typeof pkg.version === "string" ? pkg.version : null;
  if (!installedVersion) return { installed: false, ok: true };
  const ok = declaredRange ? versionSatisfies(installedVersion, declaredRange) : true;
  return { installed: true, version: installedVersion, ok };
}

/** Whether a Chromium binary is on disk. Never launches it, never downloads it. */
function browserCheck(cwd = process.cwd()) {
  try {
    const playwright = _resolvePlaywright(cwd);
    const exe = playwright && playwright.chromium ? playwright.chromium.executablePath() : null;
    return { installed: Boolean(exe && fs.existsSync(exe)) };
  } catch {
    return { installed: false };
  }
}

const WRITABLE_MAX_RETRIES = 2;

/** Maps a thrown fs error to a truthful, distinct reason string — never a
 * blanket "permission denied" for something that wasn't one. */
function _errnoReason(err) {
  if (err && (err.code === "EACCES" || err.code === "EPERM")) return "permission denied";
  if (err && err.code === "EROFS") return "read-only filesystem";
  return `unexpected error (${(err && err.code) || "unknown"})`;
}

async function _lstatOrNull(p) {
  try {
    return await fs.promises.lstat(p);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

/** A unique mkdtemp probe inside an already-confirmed real directory,
 * removed again — never a recursive delete of anything but that probe. */
async function _probeInsideDir(dir) {
  let probe = null;
  try {
    probe = await fs.promises.mkdtemp(path.join(dir, ".preflight-"));
  } catch (err) {
    if (err && err.code === "ENOENT") return null; // dir vanished mid-probe: let the caller retry
    return { writable: false, dir, reason: _errnoReason(err) };
  }
  try {
    await fs.promises.rmdir(probe);
  } catch (err) {
    return { writable: false, dir, reason: `created a probe but could not remove it afterward (${_errnoReason(err)})` };
  }
  return { writable: true, dir };
}

/**
 * Never creates data/ itself. If it already exists as a real directory, the
 * probe is a unique mkdtemp *inside* it, removed again — concurrent
 * `falcon preflight` runs each use their own probe name, so they agree
 * instead of racing each other's mkdir/rmdir of the shared directory. If it
 * is confirmed absent, the probe is a unique sibling under the project
 * root; afterward data/ is re-checked in case a concurrent run created it
 * while we were probing — a directory found there is looped back through
 * the same in-directory probe (bounded, below) rather than trusted on
 * sight, and anything else (symlink, file) is rejected. Bounded retries
 * only (no infinite loop) cover data/ being removed or created in the
 * instant between the check and the probe.
 */
async function writableCheck() {
  const root = projectRoot();
  const dir = path.join(root, "data");
  for (let attempt = 0; attempt <= WRITABLE_MAX_RETRIES; attempt++) {
    let st;
    try {
      st = await _lstatOrNull(dir);
    } catch (err) {
      return { writable: false, dir, reason: _errnoReason(err) };
    }
    if (st) {
      if (st.isSymbolicLink()) return { writable: false, dir, reason: "is a symlink" };
      if (!st.isDirectory()) return { writable: false, dir, reason: "is a file, not a directory" };
      const result = await _probeInsideDir(dir);
      if (result) return result;
      continue; // dir disappeared between lstat and the probe — retry
    }

    // data/ is confirmed absent — probe a disposable sibling instead.
    let sibling = null;
    try {
      sibling = await fs.promises.mkdtemp(path.join(root, ".falcon-preflight-"));
    } catch (err) {
      return { writable: false, dir, reason: _errnoReason(err) };
    }
    try {
      await fs.promises.rmdir(sibling);
    } catch (err) {
      return { writable: false, dir, reason: `created a probe but could not remove it afterward (${_errnoReason(err)})` };
    }

    // Re-check: a concurrent run may have created (or removed-and-recreated
    // as something else) data/ while we were probing the sibling.
    let after;
    try {
      after = await _lstatOrNull(dir);
    } catch (err) {
      return { writable: false, dir, reason: _errnoReason(err) };
    }
    if (!after) return { writable: true, dir }; // still absent — root itself is writable
    if (after.isSymbolicLink()) return { writable: false, dir, reason: "is a symlink" };
    if (!after.isDirectory()) return { writable: false, dir, reason: "is a file, not a directory" };
    continue; // a real directory appeared concurrently — verify it with the in-directory probe, not on sight
  }
  return { writable: false, dir, reason: `gave up after ${WRITABLE_MAX_RETRIES + 1} attempts: data/ kept changing underneath this check` };
}

/** Presence only — never the configured value itself. */
function policyCheck(args, env) {
  const customized = args.some((a) => a.startsWith("--interaction=") || a.startsWith("--allow-action="))
    || Boolean(env.FALCON_INTERACTION) || Boolean(env.FALCON_ALLOW_ACTIONS);
  return { customized };
}

/** --example: a disposable example plan, created and removed, in the OS
 * temp directory — never inside the project. */
async function exampleCheck() {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "falcon-preflight-example-"));
  try {
    await fs.promises.writeFile(
      path.join(dir, "example-plan.json"),
      JSON.stringify({ url: "https://example.test", test_scenarios: [] }),
    );
    return { created: true };
  } catch {
    return { created: false };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * @param {string[]} args - argv after the "preflight" token (e.g. ["--example"])
 * @param {object} env
 * @returns {Promise<{ok:boolean, exitCode:number, lines:string[]}>}
 */
async function run(args = [], env = process.env) {
  const unknown = args.filter((a) => a !== "--example");
  if (unknown.length) {
    return { ok: false, exitCode: 2, lines: [`Unknown preflight option(s): ${unknown.join(", ")}. Usage: falcon preflight [--example]`] };
  }

  const node = nodeCheck();
  const peer = peerCheck(process.cwd());
  const browser = browserCheck(process.cwd());
  const writable = await writableCheck();
  const policy = policyCheck(args, env);
  const example = args.includes("--example") ? await exampleCheck() : null;

  const unsupportedPeer = peer.installed && !peer.ok;
  // One next-step line when a browser or the playwright peer is missing —
  // does not change the exit code, just points at the fix.
  const nextStep = !peer.installed || unsupportedPeer
    ? "  next step: run `npm install playwright` (or a version matching this package's peerDependencies)."
    : !browser.installed
      ? "  next step: run `npx playwright install chromium`."
      : null;
  const lines = [
    "Falcon preflight:",
    `  node: ${node.version} (${node.ok ? "ok" : "unsupported — Node >= 22 required"})`,
    `  playwright peer: ${peer.installed ? (peer.ok ? "ok" : "unsupported version") : "not installed"}`,
    `  browser installed: ${browser.installed ? "yes" : "no"}`,
    `  private directory writable: ${writable.writable ? "yes" : "no"}`,
    `  target policy customized: ${policy.customized ? "yes" : "no"}`,
    ...(example ? [`  example: ${example.created ? "created and removed" : "could not be created"}`] : []),
    ...(nextStep ? [nextStep] : []),
  ];

  if (!node.ok) return { ok: false, exitCode: 2, lines: [...lines, "Unsupported Node version."] };
  if (unsupportedPeer) return { ok: false, exitCode: 2, lines: [...lines, "Unsupported playwright peer version."] };
  if (!writable.writable) return { ok: false, exitCode: 1, lines: [...lines, `The project-private directory (${writable.dir}) is not writable${writable.reason ? ` (${writable.reason})` : ""}. Check permissions on it.`] };
  if (example && !example.created) return { ok: false, exitCode: 1, lines: [...lines, "Could not create the disposable example."] };
  return { ok: true, exitCode: 0, lines };
}

module.exports = { run, versionSatisfies, parseVersion, writableCheckForTest: writableCheck };
