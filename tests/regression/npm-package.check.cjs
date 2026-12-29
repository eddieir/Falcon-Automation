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

test("B4.3: the rollback leg passes on every step against the real RunLedger", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const { rollbackLeg } = require("../../scripts/release/consumer-smoke");
  const root = path.resolve(__dirname, "../..");
  // Stand-in for `npm install`: every "version" is this checkout's source.
  const cells = await rollbackLeg("candidate.tgz", (dir) => {
    for (const d of ["src", "utils"]) {
      fs.cpSync(path.join(root, d), path.join(dir, "node_modules", "falcon-automation", d), { recursive: true });
    }
  });
  assert.deepEqual(cells.map((c) => c.status), ["PASS", "PASS", "PASS", "PASS"], JSON.stringify(cells));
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
