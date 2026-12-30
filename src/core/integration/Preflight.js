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

/**
 * One mkdtemp probe inside the project-private directory, then removed. If
 * the directory itself doesn't exist yet, it is created only for the
 * probe and fully removed afterward — a preflight run must leave no trace
 * on a clean checkout/install.
 */
async function writableCheck() {
  const dir = path.join(projectRoot(), "data");
  let createdDir = false;
  try {
    await fs.promises.access(dir);
  } catch {
    try {
      await fs.promises.mkdir(dir);
      createdDir = true;
    } catch {
      return { writable: false, dir };
    }
  }
  let probe = null;
  try {
    probe = await fs.promises.mkdtemp(path.join(dir, ".preflight-"));
    return { writable: true, dir };
  } catch {
    return { writable: false, dir };
  } finally {
    if (probe) await fs.promises.rm(probe, { recursive: true, force: true }).catch(() => {});
    if (createdDir) await fs.promises.rmdir(dir).catch(() => {});
  }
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
  if (!writable.writable) return { ok: false, exitCode: 1, lines: [...lines, `The project-private directory (${writable.dir}) is not writable. Check permissions on it.`] };
  if (example && !example.created) return { ok: false, exitCode: 1, lines: [...lines, "Could not create the disposable example."] };
  return { ok: true, exitCode: 0, lines };
}

module.exports = { run, versionSatisfies, parseVersion };
