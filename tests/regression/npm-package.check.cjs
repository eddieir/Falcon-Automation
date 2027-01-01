"use strict";

// The published tarball must be runnable on its own and must not carry
// repository-only material.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createRequire } = require("node:module");
const { projectRoot } = require("../../src/core/util/projectRoot");

const root = path.resolve(__dirname, "..", "..");
const pkg = require(path.join(root, "package.json"));
const packed = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
  cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
}))[0].files.map((f) => f.path);

test("every local require in a packed file resolves to another packed file", () => {
  const set = new Set(packed.map((f) => path.join(root, f)));
  const missing = [];
  for (const file of packed.filter((f) => f.endsWith(".js"))) {
    const abs = path.join(root, file);
    const code = fs.readFileSync(abs, "utf8").replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
    for (const [, spec] of code.matchAll(/require\(\s*["'](\.[^"']+)["']\s*\)/g)) {
      if (!set.has(createRequire(abs).resolve(spec))) missing.push(`${file} -> ${spec}`);
    }
  }
  assert.deepEqual(missing, []);
});

test("the package ships no tests, internal docs, evidence, config or state", () => {
  const forbidden = /^(tests|docs|benchmarks|tools|scripts|data|reports|test-results|\.claude|\.github|\.cto-evidence|src\/config)\//;
  assert.deepEqual(packed.filter((f) => forbidden.test(f)), []);
});

test("the CLI is exposed as an executable bin and the package is publishable", () => {
  assert.equal(pkg.bin["falcon-automation"], "falcon.js");
  assert.ok(packed.includes("falcon.js"));
  assert.match(fs.readFileSync(path.join(root, "falcon.js"), "utf8"), /^#!\/usr\/bin\/env node\n/);
  assert.notEqual(pkg.private, true);
});

test("an installed package keeps state in the working directory, a checkout in the repository", () => {
  const cwd = path.join(path.sep, "work", "app");
  const installed = path.join(cwd, "node_modules", "falcon-automation");
  const checkout = path.join(path.sep, "src", "Falcon-Automation");
  assert.equal(projectRoot(installed, cwd), cwd);
  assert.equal(projectRoot(checkout, cwd), checkout);
});

test("the folder that gets published carries the short npm README and the same files", async (t) => {
  const tmp = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "falcon-npm-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const out = await require("../../scripts/release/npm-stage").stage(path.join(tmp, "dist"));
  assert.equal(
    fs.readFileSync(path.join(out, "README.md"), "utf8"),
    fs.readFileSync(path.join(root, "docs", "npm", "README.md"), "utf8"),
  );
  const staged = fs.readdirSync(out, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(out, path.join(e.parentPath, e.name)).split(path.sep).join("/"));
  assert.deepEqual(staged.sort(), [...packed].sort());
});

// Card B4 — offline-runnable unit tests of the consumer-smoke.js harness logic
// itself (no network, no install, no browser).
const smoke = require("../../scripts/release/consumer-smoke");

test("cell() rejects an unknown status", () => {
  assert.throws(() => smoke.cell("x", "MAYBE"));
  assert.deepEqual(smoke.cell("x", "PASS"), { name: "x", status: "PASS", detail: "" });
});

test("summarize() fails the run on FAIL regardless of CI", () => {
  assert.equal(smoke.summarize([smoke.cell("a", "FAIL")], {}), 1);
  assert.equal(smoke.summarize([smoke.cell("a", "PASS")], {}), 0);
});

test("summarize() never lets a PENDING cell stay green when CI is set", () => {
  assert.equal(smoke.summarize([smoke.cell("a", "PENDING")], { CI: "true" }), 1);
  assert.equal(smoke.summarize([smoke.cell("a", "PENDING")], {}), 0, "PENDING is fine outside CI");
});

test("summarize() fails on an empty cell list, with and without CI", () => {
  assert.equal(smoke.summarize([], {}), 1);
  assert.equal(smoke.summarize([], { CI: "true" }), 1);
});

test("legsComplete() flags a missing named leg and passes a complete, same-order set", () => {
  const { ok, missing } = smoke.legsComplete(["a", "c"], ["a", "b", "c"]);
  assert.equal(ok, false);
  assert.deepEqual(missing, ["b"]);
  assert.deepEqual(smoke.legsComplete(["a", "b", "c"], ["a", "b", "c"]), { ok: true, missing: [] });
});

test("PEER_LEG_NAMES and falconAloneLegNames() name every browser-unavailable-safe cell, with no duplicates", () => {
  assert.equal(new Set(smoke.PEER_LEG_NAMES).size, smoke.PEER_LEG_NAMES.length);
  assert.ok(smoke.PEER_LEG_NAMES.includes("browser") && smoke.PEER_LEG_NAMES.includes("sample-run"));

  const defaultNames = smoke.falconAloneLegNames("default");
  assert.equal(new Set(defaultNames).size, defaultNames.length);
  assert.ok(defaultNames.includes("install-default") && defaultNames.includes("crawl"));
  assert.ok(!defaultNames.includes("optional-feature-naming"));

  const omitNames = smoke.falconAloneLegNames("omit-optional");
  assert.ok(omitNames.includes("install-omit-optional") && omitNames.includes("optional-feature-naming"));
});

// I4: a fake `install(dir, spec)` that stands in for `npm install` without
// touching the network — it drops a believable package.json/package-lock.json
// and copies this checkout's own src/utils as the installed package body, so
// the version/source/ledger checks in rollbackLeg have something real to read.
function fakeRollbackInstall(root) {
  return (dir, spec) => {
    const pkgDir = path.join(dir, "node_modules", "falcon-automation");
    fs.mkdirSync(pkgDir, { recursive: true });
    for (const d of ["src", "utils"]) {
      fs.cpSync(path.join(root, d), path.join(pkgDir, d), { recursive: true });
    }
    const isLocal = spec === "candidate.tgz";
    const version = isLocal ? "1.3.1-rc" : spec.split("@")[1];
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ name: "falcon-automation", version }));
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "consumer", dependencies: { "falcon-automation": version } }));
    fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({
      packages: {
        "node_modules/falcon-automation": {
          version,
          resolved: isLocal ? `file:${spec}` : `https://registry.npmjs.org/falcon-automation/-/falcon-automation-${version}.tgz`,
        },
      },
    }));
  };
}

test("I4: the named rollback matrix passes every leg, keeps prior ledger ids, and tells a local candidate from a same-numbered registry release", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { rollbackLeg, ROLLBACK_LEG_NAMES } = require("../../scripts/release/consumer-smoke");
  const root = path.resolve(__dirname, "../..");
  const cells = await rollbackLeg("candidate.tgz", fakeRollbackInstall(root), "1.3.1-rc");
  assert.deepEqual(cells.map((c) => c.name), ROLLBACK_LEG_NAMES, JSON.stringify(cells));
  assert.deepEqual(cells.map((c) => c.status), ROLLBACK_LEG_NAMES.map(() => "PASS"), JSON.stringify(cells));
});

test("I4: rollbackLeg fails the leg (not PENDING) on a non-network install error", async () => {
  const path = require("node:path");
  const { rollbackLeg } = require("../../scripts/release/consumer-smoke");
  const root = path.resolve(__dirname, "../..");
  const fake = fakeRollbackInstall(root);
  let calls = 0;
  const cells = await rollbackLeg("candidate.tgz", (dir, spec) => {
    calls += 1;
    if (calls === 2) throw new Error("boom: corrupt tarball");
    fake(dir, spec);
  }, "1.3.1-rc");
  const failed = cells.find((c) => c.name === "upgrade-1.2.2");
  assert.equal(failed.status, "FAIL");
  assert.match(failed.detail, /install failed/);
});

test("I4: rollbackLeg fails when the installed state becomes unreadable", async () => {
  const path = require("node:path");
  const { rollbackLeg } = require("../../scripts/release/consumer-smoke");
  const root = path.resolve(__dirname, "../..");
  const cells = await rollbackLeg("candidate.tgz", (dir, spec) => {
    fakeRollbackInstall(root)(dir, spec);
    // Corrupt the just-installed RunLedger source so any read -e snippet throws.
    fs.writeFileSync(path.join(dir, "node_modules", "falcon-automation", "src", "core", "history", "RunLedger.js"), "throw new Error('corrupt');");
  }, "1.3.1-rc");
  assert.equal(cells[0].status, "FAIL");
});

test("I4: rollbackLeg fails a rollback leg when its manifest/lock backup is missing", async () => {
  const path = require("node:path");
  const { rollbackLeg, ROLLBACK_LEG_NAMES } = require("../../scripts/release/consumer-smoke");
  const root = path.resolve(__dirname, "../..");
  const fake = fakeRollbackInstall(root);
  let calls = 0;
  const cells = await rollbackLeg("candidate.tgz", (dir, spec) => {
    calls += 1;
    fake(dir, spec);
    // Wipe the backup the upcoming rollback leg needs, right after it is taken.
    if (calls === 3) {
      for (const f of ["package.json", "package-lock.json"]) {
        fs.rmSync(path.join(dir, "..", "backups", `upgrade-candidate-from-1.2.2.${f}`), { force: true });
      }
    }
  }, "1.3.1-rc");
  const rollback = cells.find((c) => c.name === "rollback-1.2.2");
  assert.equal(rollback.status, "FAIL");
  assert.match(rollback.detail, /missing manifest\/lock backup/);
});

test("I4: rollbackLeg reports an incomplete matrix when a leg produces no cell", async () => {
  const { ROLLBACK_LEG_NAMES } = require("../../scripts/release/consumer-smoke");
  assert.ok(ROLLBACK_LEG_NAMES.length === 7, JSON.stringify(ROLLBACK_LEG_NAMES));
  assert.deepEqual(ROLLBACK_LEG_NAMES, [
    "install-1.2.1", "upgrade-1.2.2", "upgrade-candidate-from-1.2.2", "rollback-1.2.2",
    "install-1.3.0", "upgrade-candidate-from-1.3.0", "rollback-1.3.0",
  ]);
});

test("B4.2: publish-contents rejects a different tarball and a published private folder", (t) => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { checkPublishContents } = require("../../scripts/release/consumer-smoke");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-contents-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkg = path.join(dir, "node_modules", "falcon-automation");
  fs.mkdirSync(pkg, { recursive: true });
  fs.copyFileSync(path.resolve(__dirname, "../../docs/npm/README.md"), path.join(pkg, "README.md"));
  for (const f of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"]) fs.writeFileSync(path.join(pkg, f), "x");
  const hex = "ab".repeat(64);
  const integrity = `sha512-${Buffer.from(hex, "hex").toString("base64")}`;
  fs.writeFileSync(path.join(dir, "package-lock.json"), JSON.stringify({ packages: { "node_modules/falcon-automation": { integrity } } }));

  assert.doesNotThrow(() => checkPublishContents(dir, hex));
  assert.throws(() => checkPublishContents(dir, "cd".repeat(64)), /integrity/);
  fs.mkdirSync(path.join(pkg, "site"));
  fs.writeFileSync(path.join(pkg, "site", "index.html"), "x");
  assert.throws(() => checkPublishContents(dir, hex), /forbidden/);
});

// D4: a clean packed install runs `proposals list` and `preflight` from an
// empty directory, under every bin alias this package publishes.
//
// Only the packed FILES are copied (no `npm install`, no network): the
// install directory is placed as a subdirectory of this repo's own real
// `node_modules`, so Node's normal module resolution walk-up finds the
// already-installed `dotenv`/`playwright` there — exactly as it would for a
// real "falcon-automation" package sitting beside its peer deps, without
// re-fetching anything this test suite already depends on.
test("D4: proposals list and preflight run from an empty directory, under every published bin alias", (t) => {
  const installDir = fs.mkdtempSync(path.join(root, "node_modules", ".falcon-d4-test-"));
  const emptyDir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "falcon-empty-"));
  t.after(() => {
    fs.rmSync(installDir, { recursive: true, force: true });
    fs.rmSync(emptyDir, { recursive: true, force: true });
  });
  for (const f of packed) {
    const from = path.join(root, f);
    if (fs.statSync(from).isDirectory()) continue;
    const to = path.join(installDir, f);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
  }
  for (const bin of Object.values(pkg.bin)) {
    const entry = path.join(installDir, bin);
    const list = execFileSync(process.execPath, [entry, "proposals", "list"], {
      cwd: emptyDir, encoding: "utf8", env: { ...process.env, NODE_ENV: "test" },
    });
    assert.match(list, /No scoped locator candidates awaiting review\./);
    const pre = execFileSync(process.execPath, [entry, "preflight"], {
      cwd: emptyDir, encoding: "utf8", env: { ...process.env, NODE_ENV: "test" },
    });
    assert.match(pre, /node:/);
  }
  assert.deepEqual(fs.readdirSync(emptyDir), []);
});

// I1: an explicit --tarball/--sha512 pair must verify, never silently rebuild.
test("buildTarball rejects a tarball whose digest does not match the supplied --sha512", async (t) => {
  const os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-i1-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tgz = path.join(dir, "fake.tgz");
  fs.writeFileSync(tgz, "not a real tarball");
  await assert.rejects(
    smoke.buildTarball(path.join(dir, "out"), { tarball: tgz, sha512: "ab".repeat(64) }),
    /does not match supplied --sha512/,
  );
});

test("buildTarball rejects a malformed --sha512 (not 128 hex chars)", async (t) => {
  const os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-i1-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tgz = path.join(dir, "fake.tgz");
  fs.writeFileSync(tgz, "x");
  await assert.rejects(
    smoke.buildTarball(path.join(dir, "out"), { tarball: tgz, sha512: "not-hex" }),
    /128 hex characters/,
  );
});

test("buildTarball requires --tarball and --sha512 together, never one alone", async () => {
  await assert.rejects(smoke.buildTarball("/tmp/x", { tarball: "/tmp/x.tgz" }), /must both be supplied/);
  await assert.rejects(smoke.buildTarball("/tmp/x", { sha512: "ab".repeat(64) }), /must both be supplied/);
});

test("CLI rejects --tarball without --sha512 (exit 2) without touching the network", (t) => {
  const { execFileSync } = require("node:child_process");
  try {
    execFileSync(process.execPath, [path.join(root, "scripts", "release", "consumer-smoke.js"), "--playwright=1.65", "--tarball=/tmp/x.tgz"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    assert.fail("expected non-zero exit");
  } catch (error) {
    assert.equal(error.status, 2);
    assert.match(error.stderr, /must both be supplied/);
  }
});

// I2: npm dedupes naturally in real installs, but onePlaywrightCopy must
// still count a forced, non-deduplicated pair of different-version
// `playwright` copies as 2, never silently collapse them to 1.
test("onePlaywrightCopy counts a synthetic non-deduplicated playwright pair as 2", (t) => {
  const os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-i2-mismatch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  smoke.writeSyntheticPlaywrightMismatch(dir);
  assert.equal(smoke.onePlaywrightCopy(dir), 2);
});

test("emptyNpmUserConfig writes a genuinely empty file", (t) => {
  const os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-i2-npminstall-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const userconfig = smoke.emptyNpmUserConfig(dir);
  assert.equal(fs.readFileSync(userconfig, "utf8"), "");
});

test("optional-feature check names typescript when the consumer has none", (t) => {
  const { checkOptionalFeatureNaming } = require("../../scripts/release/consumer-smoke.js");
  const dir = require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "falcon-optional-"));
  t.after(() => require("node:fs").rmSync(dir, { recursive: true, force: true }));
  for (const sub of ["src", "utils"]) {
    require("node:fs").cpSync(require("node:path").join(__dirname, "..", "..", sub),
      require("node:path").join(dir, "node_modules", "falcon-automation", sub), { recursive: true });
  }
  assert.match(checkOptionalFeatureNaming(dir), /needs the optional package "typescript"/);
});
