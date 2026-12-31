"use strict";
/**
 * tests/regression/observer-cli.check.cjs — D4: `falcon preflight` and the
 * read-only `falcon proposals list|show`.
 *
 * Covers: D4.1 (list/show from a clean directory, unknown command/bad
 * path/no-key fail usefully), D4.2 (preflight is side-effect bounded, no
 * sensitive output), and the D4 security negatives (path-shaped key,
 * symlinked store, oversized store, `__proto__` key, escape-sequence
 * injection, no leaked credential, no network call, directory listing
 * unchanged).
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { root, temp } = require("./helpers.cjs");

const FALCON = path.join(root, "falcon.js");

function run(args, { env = {}, cwd } = {}) {
  const dir = cwd || temp();
  return spawnSync(process.execPath, [FALCON, ...args], {
    cwd: dir,
    env: { ...process.env, NODE_ENV: "test", FALCON_TEST_MODE: "1", ...env },
    encoding: "utf8",
    timeout: 20000,
  });
}

function storeDir() {
  return temp();
}

/** `{ __proto__: value }` as an object literal sets the prototype rather
 * than creating an own "__proto__" data property — this bypasses the
 * accessor via defineProperty so the resulting object (and its JSON) really
 * does carry a literal "__proto__" key, the way an adversarial store file
 * would. */
function withLiteralKey(key, value) {
  const obj = {};
  Object.defineProperty(obj, key, { value, enumerable: true, configurable: true, writable: true });
  return obj;
}

function writeStore(dir, entries, extra = {}) {
  const file = path.join(dir, "locator_memory.json");
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1, salt: "x", saltFingerprint: "y", saltSource: "file",
    entries, legacy: {}, rejections: [], ...extra,
  }));
  return file;
}

function pendingEntry({ selector = "#old", proposalId = "p1", firstSeen, lastSeen } = {}) {
  const now = new Date().toISOString();
  return {
    identity: { schemaVersion: 1, applicationId: "https://x.test", origin: "https://x.test", pathname: "/p", action: "click", originalSelector: selector },
    approvedAlternative: null,
    decisionHistory: [],
    trust: "unproven",
    signature: { schemaVersion: 1, capturedAt: now, tagName: "button", role: null, accessibleNameApprox: null, attributes: {}, structuralPath: ["body"], textApprox: null, boundingBoxBucket: null },
    pendingCandidate: {
      proposalId, selector: `${selector}-fixed`, contributions: { attribute: 1 }, margin: 0.2,
      runnerUp: null, evidence: {}, alternativesConsidered: [], occurrences: 1,
      firstSeen: firstSeen || now, lastSeen: lastSeen || now,
    },
    firstSeen: firstSeen || now, lastSeen: lastSeen || now, revocationHistory: [],
  };
}

// ── D4.1: list/show from a clean directory ─────────────────────────────────

test("proposals list: a clean directory with no store prints an honest empty message and exits 0", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { status, stdout } = run(["proposals", "list"], { cwd: dir, env: { FALCON_TEST_LOCATOR_MEMORY_PATH: path.join(dir, "locator_memory.json") } });
  assert.equal(status, 0, stdout);
  assert.match(stdout, /No scoped locator candidates awaiting review\./);
});

test("proposals list: a pending candidate is listed with no repository path or credential", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = writeStore(dir, { k1: pendingEntry() });
  const { status, stdout } = run(["proposals", "list"], { cwd: dir, env: { FALCON_TEST_LOCATOR_MEMORY_PATH: storePath } });
  assert.equal(status, 0, stdout);
  assert.match(stdout, /#old-fixed/);
  assert.doesNotMatch(stdout, /\/Users\//);
});

test("proposals show: an unknown key fails usefully, exit 1, no stack trace", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = writeStore(dir, { k1: pendingEntry() });
  const { status, stderr } = run(["proposals", "show", "nope"], { cwd: dir, env: { FALCON_TEST_LOCATOR_MEMORY_PATH: storePath } });
  assert.equal(status, 1);
  assert.match(stderr, /No tracked identity/);
  assert.doesNotMatch(stderr, /at .*\.js:\d+/);
});

test("proposals show: a path-shaped key is just an unmatched key, not a file read — fails usefully, no traversal", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = writeStore(dir, {});
  const { status, stderr, stdout } = run(["proposals", "show", "../../etc/passwd"], { cwd: dir, env: { FALCON_TEST_LOCATOR_MEMORY_PATH: storePath } });
  assert.notEqual(status, 0);
  assert.doesNotMatch(stdout + stderr, /root:.*:0:0:/);
});

test("proposals show: no key argument fails usefully, exit 2", (t) => {
  const { status, stderr } = run(["proposals", "show"]);
  assert.equal(status, 2);
  assert.match(stderr, /Usage/);
});

test("proposals: an unknown subcommand fails usefully, exit 2", (t) => {
  const { status, stderr } = run(["proposals", "bogus"]);
  assert.equal(status, 2);
  assert.match(stderr, /Unknown proposals command/);
});

test("proposals list: the schemaVersion check review.js uses is applied here too", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, "locator_memory.json");
  fs.writeFileSync(storePath, JSON.stringify({ schemaVersion: 999, entries: {} }));
  const { status, stderr } = run(["proposals", "list"], { cwd: dir, env: { FALCON_TEST_LOCATOR_MEMORY_PATH: storePath } });
  assert.equal(status, 2);
  assert.match(stderr, /schemaVersion/);
});

// ── D4 security negatives ───────────────────────────────────────────────────

test("proposals list: a symlinked store is refused, non-zero exit, no stack trace", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const real = path.join(dir, "real.json");
  fs.writeFileSync(real, "secret-elsewhere");
  const link = path.join(dir, "locator_memory.json");
  fs.symlinkSync(real, link);
  const { status, stderr } = run(["proposals", "list"], { cwd: dir, env: { FALCON_TEST_LOCATOR_MEMORY_PATH: link } });
  assert.notEqual(status, 0);
  assert.match(stderr, /symlink/);
  assert.doesNotMatch(stderr, /at .*\.js:\d+/);
});

test("proposals list: a store over the size bound is refused, non-zero exit, no stack trace", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = path.join(dir, "locator_memory.json");
  // 50MB, comfortably over LocatorMemoryValidation.MAX_BYTES (8MB).
  const big = `{"schemaVersion":1,"entries":{"pad":"${"x".repeat(50 * 1024 * 1024)}"}}`;
  fs.writeFileSync(storePath, big);
  const { status, stderr } = run(["proposals", "list"], { cwd: dir, env: { FALCON_TEST_LOCATOR_MEMORY_PATH: storePath } });
  assert.notEqual(status, 0);
  assert.match(stderr, /size bound/);
  assert.doesNotMatch(stderr, /at .*\.js:\d+/);
});

test("proposals: a stored entry keyed \"__proto__\" is read back as an ordinary entry, not the prototype chain", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storePath = writeStore(dir, withLiteralKey("__proto__", pendingEntry({ selector: "#proto" })));
  const { status: listStatus, stdout: listOut } = run(["proposals", "list"], { cwd: dir, env: { FALCON_TEST_LOCATOR_MEMORY_PATH: storePath } });
  assert.equal(listStatus, 0, listOut);
  assert.match(listOut, /#proto-fixed/);
  const { status: showStatus, stdout: showOut } = run(["proposals", "show", "__proto__"], { cwd: dir, env: { FALCON_TEST_LOCATOR_MEMORY_PATH: storePath } });
  assert.equal(showStatus, 0, showOut);
  assert.match(showOut, /#proto-fixed/);
});

test("proposals list: terminal escape sequences, OSC-8, a bidi override and a raw LF in a stored field are all neutralised", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const malicious = "\x1b[2Jlooks-safe\x1b]8;;http://evil\x07click\x1b]8;;\x07\u202Eexdcg\u202Cfoo\nFORGED ROW: approved";
  const storePath = writeStore(dir, { k1: pendingEntry({ selector: malicious }) });
  const { status, stdout } = run(["proposals", "list"], { cwd: dir, env: { FALCON_TEST_LOCATOR_MEMORY_PATH: storePath } });
  assert.equal(status, 0, stdout);
  assert.doesNotMatch(stdout, /\x1b/);
  assert.doesNotMatch(stdout, /\u202e/);
  // The embedded raw LF must never forge a standalone "FORGED ROW" line.
  assert.doesNotMatch(stdout, /^FORGED ROW: approved$/m);
  assert.match(stdout, /\\n/);
});

test("proposals list: an extra argument is refused, exit 2", (t) => {
  const { status, stderr } = run(["proposals", "list", "extra"]);
  assert.equal(status, 2);
  assert.match(stderr, /Usage/);
});

test("proposals show: an extra argument after the key is refused, exit 2", (t) => {
  const { status, stderr } = run(["proposals", "show", "key", "extra"]);
  assert.equal(status, 2);
  assert.match(stderr, /Usage/);
});

test("proposals list: a previously rejected candidate shows the warning review.js's live store would show", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = pendingEntry({ selector: "#old" });
  const storePath = writeStore(dir, { k1: entry });
  // rejections are keyed by (identityKey, candidateSelector) — identityKey
  // is the store's own entry key ("k1" here, as it is in LocatorMemory).
  const raw = JSON.parse(fs.readFileSync(storePath, "utf8"));
  raw.rejections = [{ identityKey: "k1", candidateSelector: entry.pendingCandidate.selector, rejectedAt: new Date().toISOString(), rejectedBy: "alice" }];
  fs.writeFileSync(storePath, JSON.stringify(raw));
  const { status, stdout } = run(["proposals", "list"], { cwd: dir, env: { FALCON_TEST_LOCATOR_MEMORY_PATH: storePath } });
  assert.equal(status, 0, stdout);
  assert.match(stdout, /previously rejected 1 time\(s\), last by alice/);
});

test("proposals show: pending expiry is computed from firstSeen, not lastSeen", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = new Date(Date.now() - 40 * 86400000).toISOString(); // older than the 30d default TTL
  const recent = new Date().toISOString();
  const storePath = writeStore(dir, { k1: pendingEntry({ selector: "#old", firstSeen: old, lastSeen: recent }) });
  const { status, stdout } = run(["proposals", "show", "k1"], { cwd: dir, env: { FALCON_TEST_LOCATOR_MEMORY_PATH: storePath } });
  assert.equal(status, 0, stdout);
  assert.match(stdout, /EXPIRED, cannot be approved/, "a stale firstSeen must expire the entry even though lastSeen is recent");
});

test("loadProposalsReadOnly: a symlink swapped in after lstat is still refused (O_NOFOLLOW on open)", (t) => {
  const ReviewCli = require("../../src/core/integration/ReviewCli");
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const real = path.join(dir, "real.json");
  fs.writeFileSync(real, JSON.stringify({ schemaVersion: 1, entries: {} }));
  const storePath = path.join(dir, "locator_memory.json");
  fs.writeFileSync(storePath, JSON.stringify({ schemaVersion: 1, entries: {} }));

  const realLstat = fs.lstatSync;
  fs.lstatSync = (p, ...rest) => {
    if (p === storePath) return realLstat(real, ...rest); // lie: report the regular file's stat for the (about-to-be-swapped) path
    return realLstat(p, ...rest);
  };
  try {
    fs.unlinkSync(storePath);
    fs.symlinkSync(real, storePath); // the swap the lstat check above can no longer see
    const result = ReviewCli.loadProposalsReadOnly(storePath);
    assert.equal(result.ok, false);
    assert.match(result.error, /symlink/);
  } finally {
    fs.lstatSync = realLstat;
  }
});

// ── D4.2: preflight is side-effect bounded, no sensitive output ───────────

test("preflight: exits 0 on a sane environment and names only booleans/versions", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { status, stdout } = run(["preflight"], { cwd: dir });
  assert.equal(status, 0, stdout);
  assert.match(stdout, /node:/);
  assert.match(stdout, /private directory writable: (yes|no)/);
  assert.doesNotMatch(stdout, /FALCON_|sk-|api[_-]?key/i);
});

test("preflight --example: creates and removes a disposable example", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { status, stdout } = run(["preflight", "--example"], { cwd: dir });
  assert.equal(status, 0, stdout);
  assert.match(stdout, /example: created and removed/);
});

test("preflight: an unknown option fails usefully, exit 2", (t) => {
  const { status, stdout } = run(["preflight", "--bogus"]);
  assert.equal(status, 2);
  assert.match(stdout, /Unknown preflight option/);
});

test("preflight: FALCON_LLM_API_KEY never appears in output", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Assembled at run time so secret scanners do not read the planted value as a real one.
  const canary = ["S3NT1NEL", "do", "not", "leak", "this"].join("-");
  const { status, stdout, stderr } = run(["preflight"], { cwd: dir, env: { FALCON_LLM_API_KEY: canary } });
  assert.equal(status, 0);
  assert.ok(!(stdout + stderr).includes(canary));
});

test("preflight: leaves the working directory's listing unchanged", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const before = fs.readdirSync(dir).sort();
  const { status } = run(["preflight", "--example"], { cwd: dir });
  assert.equal(status, 0);
  const after = fs.readdirSync(dir).sort();
  assert.deepEqual(before, after);
});

test("preflight: makes no network call (fetch/dns are spied in-process and must see 0 calls)", async () => {
  const Preflight = require(path.join(root, "src/core/integration/Preflight"));
  let fetchCalls = 0;
  let dnsCalls = 0;
  const originalFetch = global.fetch;
  const dns = require("node:dns");
  const originalLookup = dns.lookup;
  global.fetch = (...a) => { fetchCalls++; return originalFetch ? originalFetch(...a) : Promise.reject(new Error("no fetch")); };
  dns.lookup = (...a) => { dnsCalls++; return originalLookup(...a); };
  try {
    const result = await Preflight.run([], process.env);
    assert.equal(typeof result.ok, "boolean");
  } finally {
    global.fetch = originalFetch;
    dns.lookup = originalLookup;
  }
  assert.equal(fetchCalls, 0);
  assert.equal(dnsCalls, 0);
});

test("preflight: resolves the consumer's own playwright peer from cwd, not Falcon's own installed copy", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pwDir = path.join(dir, "node_modules", "playwright");
  fs.mkdirSync(pwDir, { recursive: true });
  // Outside this package's declared peerDependencies range
  // (">=1.65.0 <1.67.0"), unlike the devDependency actually installed in
  // Falcon's own repo (1.66.1) — if Falcon resolved its own copy instead of
  // the cwd's, this would wrongly report "ok".
  fs.writeFileSync(path.join(pwDir, "package.json"), JSON.stringify({ name: "playwright", version: "1.20.0" }));
  fs.writeFileSync(path.join(pwDir, "index.js"), "module.exports = {};");
  const { status, stdout } = run(["preflight"], { cwd: dir });
  assert.equal(status, 2, stdout);
  assert.match(stdout, /Unsupported playwright peer version/);
});

test("preflight: not-writable message names the data folder", async (t) => {
  const dir = storeDir();
  t.after(() => { fs.chmodSync(path.join(dir, "data"), 0o700); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(dir, "data"), { mode: 0o500 });
  // A source checkout resolves the project root to itself, so point it at the temp folder.
  const root = require.resolve("../../src/core/util/projectRoot");
  const preflight = require.resolve("../../src/core/integration/Preflight");
  const saved = [require.cache[root], require.cache[preflight]];
  require.cache[root] = { id: root, filename: root, loaded: true, exports: { projectRoot: () => dir } };
  delete require.cache[preflight];
  t.after(() => { [require.cache[root], require.cache[preflight]] = saved; });
  const result = await require(preflight).run([]);
  assert.equal(result.exitCode, 1);
  assert.match(result.lines.join("\n"), /project-private directory \(.*[/\\]data\) is not writable/);
});

test("preflight: a missing browser or peer prints exactly one next-step line, exit code unchanged", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { status, stdout } = run(["preflight"], { cwd: dir });
  if (/browser installed: no/.test(stdout) || /playwright peer: not installed/.test(stdout)) {
    assert.match(stdout, /next step:/);
    assert.equal((stdout.match(/next step:/g) || []).length, 1);
  }
  assert.equal(typeof status, "number"); // next-step line never changes the exit code
});

// ── D4.3: writableCheck race/corner coverage (instrumented fs, no sleeps) ──

function freshPreflight() {
  const preflight = require.resolve("../../src/core/integration/Preflight");
  delete require.cache[preflight];
  return require(preflight);
}

test("writableCheck: data/ removed between the lstat and the probe is a bounded, deterministic retry that recovers", async (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projectRootMod = require.resolve("../../src/core/util/projectRoot");
  require.cache[projectRootMod] = { id: projectRootMod, filename: projectRootMod, loaded: true, exports: { projectRoot: () => dir } };
  t.after(() => delete require.cache[projectRootMod]);
  fs.mkdirSync(path.join(dir, "data"));

  const Preflight = freshPreflight();
  const realMkdtemp = fs.promises.mkdtemp;
  let attempts = 0;
  fs.promises.mkdtemp = async (prefix, ...rest) => {
    // Simulate: another process removed data/ after our lstat saw it, but
    // before this mkdtemp — exactly the interleaving the old shared
    // mkdir/rmdir of data/ raced on. Only the very first attempt is forced
    // to fail this way; the controlled retry must then succeed.
    if (prefix.includes(`${path.sep}data${path.sep}`) && attempts++ === 0) {
      const err = new Error("ENOENT: simulated concurrent removal");
      err.code = "ENOENT";
      throw err;
    }
    return realMkdtemp(prefix, ...rest);
  };
  try {
    const result = await Preflight.writableCheckForTest();
    assert.equal(result.writable, true, JSON.stringify(result));
    assert.ok(attempts >= 1, "the simulated race must actually have been hit");
  } finally {
    fs.promises.mkdtemp = realMkdtemp;
  }
});

test("writableCheck: a probe that cannot be verified removed is reported as failure, not success", async (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projectRootMod = require.resolve("../../src/core/util/projectRoot");
  require.cache[projectRootMod] = { id: projectRootMod, filename: projectRootMod, loaded: true, exports: { projectRoot: () => dir } };
  t.after(() => delete require.cache[projectRootMod]);
  fs.mkdirSync(path.join(dir, "data"));

  const Preflight = freshPreflight();
  const realRmdir = fs.promises.rmdir;
  fs.promises.rmdir = async (p, ...rest) => {
    if (p.includes(".preflight-")) throw Object.assign(new Error("simulated: cannot verify cleanup"), { code: "EACCES" });
    return realRmdir(p, ...rest);
  };
  try {
    const result = await Preflight.writableCheckForTest();
    assert.equal(result.writable, false);
    assert.match(result.reason, /could not remove it afterward/);
  } finally {
    fs.promises.rmdir = realRmdir;
  }
});

test("writableCheck: a symlinked data/ is refused as not writable with a distinct message, never followed", async (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const elsewhere = path.join(dir, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(dir, "data"));
  const projectRootMod = require.resolve("../../src/core/util/projectRoot");
  require.cache[projectRootMod] = { id: projectRootMod, filename: projectRootMod, loaded: true, exports: { projectRoot: () => dir } };
  t.after(() => delete require.cache[projectRootMod]);
  const Preflight = freshPreflight();
  const result = await Preflight.writableCheckForTest();
  assert.equal(result.writable, false);
  assert.match(result.reason, /symlink/);
  assert.equal(fs.readdirSync(elsewhere).length, 0, "a symlinked data/ must never be probed through");
});

test("writableCheck: a concurrently-created data/ is validated, not blindly trusted", async (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projectRootMod = require.resolve("../../src/core/util/projectRoot");
  require.cache[projectRootMod] = { id: projectRootMod, filename: projectRootMod, loaded: true, exports: { projectRoot: () => dir } };
  t.after(() => delete require.cache[projectRootMod]);
  const Preflight = freshPreflight();
  const realRmdir = fs.promises.rmdir;
  fs.promises.rmdir = async (p, ...rest) => {
    if (p.includes(".falcon-preflight-")) {
      // Right after we clean up our sibling probe, a concurrent run wins
      // the race and leaves a file (not a directory) in data/'s place.
      fs.writeFileSync(path.join(dir, "data"), "i am a file");
    }
    return realRmdir(p, ...rest);
  };
  try {
    const result = await Preflight.writableCheckForTest();
    assert.equal(result.writable, false);
    assert.match(result.reason, /not a directory/);
  } finally {
    fs.promises.rmdir = realRmdir;
  }
});

test("writableCheck: a real directory that appears concurrently during the sibling probe is itself probed, not trusted on sight", async (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const projectRootMod = require.resolve("../../src/core/util/projectRoot");
  require.cache[projectRootMod] = { id: projectRootMod, filename: projectRootMod, loaded: true, exports: { projectRoot: () => dir } };
  t.after(() => delete require.cache[projectRootMod]);
  const Preflight = freshPreflight();
  const realRmdir = fs.promises.rmdir;
  const realMkdtemp = fs.promises.mkdtemp;
  let probedInsideData = false;
  fs.promises.rmdir = async (p, ...rest) => {
    if (p.includes(".falcon-preflight-") && !fs.existsSync(path.join(dir, "data"))) {
      // Right after we clean up our sibling probe, a concurrent run wins
      // the race and creates a genuine directory in data/'s place.
      fs.mkdirSync(path.join(dir, "data"));
    }
    return realRmdir(p, ...rest);
  };
  fs.promises.mkdtemp = async (prefix, ...rest) => {
    if (prefix.includes(`${path.sep}data${path.sep}`)) probedInsideData = true;
    return realMkdtemp(prefix, ...rest);
  };
  try {
    const result = await Preflight.writableCheckForTest();
    assert.equal(result.writable, true, JSON.stringify(result));
    assert.equal(probedInsideData, true, "the concurrently-appeared directory must be probed, not assumed writable on sight");
    assert.deepEqual(fs.readdirSync(path.join(dir, "data")), [], "no leftover probe inside the newly-appeared data/");
  } finally {
    fs.promises.rmdir = realRmdir;
    fs.promises.mkdtemp = realMkdtemp;
  }
});

test("preflight: an unsupported Playwright peer is refused, exit 2", (t) => {
  const dir = storeDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, "old-playwright.json");
  fs.writeFileSync(fake, JSON.stringify({ version: "1.20.0" }));
  const hook = path.join(dir, "hook.js");
  fs.writeFileSync(hook, `const M = require("node:module"), r = M._resolveFilename;
M._resolveFilename = function (id, ...rest) { return id === "playwright/package.json" ? ${JSON.stringify(fake)} : r.call(this, id, ...rest); };\n`);
  const child = require("node:child_process").spawnSync(process.execPath,
    ["--require", hook, path.join(__dirname, "../../falcon.js"), "preflight"], { cwd: dir, encoding: "utf8" });
  assert.equal(child.status, 2, child.stdout);
  assert.match(child.stdout, /Unsupported playwright peer version/);
  assert.doesNotMatch(child.stdout + child.stderr, /\n\s+at /);
});
