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
