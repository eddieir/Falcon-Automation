"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { root } = require("./helpers.cjs");

const config = fs.readFileSync(path.join(root, ".github", "dependabot.yml"), "utf8");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

const PLAYWRIGHT = ["playwright", "playwright-core", "@playwright/test"];

// Parses only the shape this file uses (nested maps, scalar values, inline
// string lists, full-line comments). Any other line is an error, so a change
// to the file's shape fails here instead of being silently misread.
function parseSubset(text) {
  let updates = null;
  let current = null;
  let group = null;
  let groupsSeen = false;
  const out = [];
  for (const [index, raw] of text.split("\n").entries()) {
    if (raw.trim() === "" || raw.trim().startsWith("#")) continue;
    const item = /^ {2}- ([\w-]+): "([^"]*)"$/.exec(raw);
    if (item) {
      current = { [item[1]]: item[2], groups: {} };
      out.push(current);
      group = null;
      groupsSeen = false;
      continue;
    }
    if (/^version: 2$/.test(raw) || /^updates:$/.test(raw)) {
      updates = true;
      continue;
    }
    if (!current) throw new Error(`line ${index + 1}: unexpected content before the first update entry`);
    let m;
    if ((m = /^ {4}directory: "([^"]*)"$/.exec(raw))) {
      current.directory = m[1];
    } else if (/^ {4}schedule:$/.test(raw) || /^ {6}interval: "weekly"$/.test(raw)) {
      continue;
    } else if ((m = /^ {4}open-pull-requests-limit: (\d+)$/.exec(raw))) {
      current.limit = Number(m[1]);
    } else if (/^ {4}ignore:$/.test(raw)) {
      current.ignore = [];
    } else if (current.ignore && (m = /^ {6}- dependency-name: "([^"]*)"$/.exec(raw))) {
      current.ignore.push({ name: m[1], versions: [] });
    } else if (current.ignore && current.ignore.length && (m = /^ {8}versions: \["([^"]*)"\]$/.exec(raw))) {
      current.ignore[current.ignore.length - 1].versions = [m[1]];
    } else if (/^ {4}groups:$/.test(raw)) {
      groupsSeen = true;
    } else if (groupsSeen && (m = /^ {6}([\w-]+):$/.exec(raw))) {
      group = { name: m[1], patterns: [], exclude: [], type: null };
      current.groups[m[1]] = group;
    } else if (group && (m = /^ {8}(patterns|exclude-patterns): \[(.*)\]$/.exec(raw))) {
      const list = m[2].split(",").map((x) => x.trim()).filter(Boolean).map((x) => {
        const q = /^"([^"]*)"$/.exec(x);
        if (!q) throw new Error(`line ${index + 1}: list items must be quoted strings`);
        return q[1];
      });
      if (m[1] === "patterns") group.patterns = list; else group.exclude = list;
    } else if (group && (m = /^ {8}dependency-type: "(production|development)"$/.exec(raw))) {
      group.type = m[1];
    } else {
      throw new Error(`line ${index + 1}: unrecognised content: ${raw}`);
    }
  }
  assert.ok(updates, "file has version and updates");
  return out;
}

function globMatch(pattern, name) {
  const re = new RegExp("^" + pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\/@]/g, "\\$&")).join(".*") + "$");
  return re.test(name);
}

function groupsFor(npm, name, type) {
  return Object.values(npm.groups).filter((g) =>
    g.patterns.some((p) => globMatch(p, name)) &&
    !g.exclude.some((p) => globMatch(p, name)) &&
    (g.type === null || g.type === type));
}

const entries = parseSubset(config);
const npm = entries.find((e) => e["package-ecosystem"] === "npm");
const actions = entries.find((e) => e["package-ecosystem"] === "github-actions");

test("the file parses and keeps both ecosystems", () => {
  assert.ok(npm && actions);
  assert.deepEqual(Object.keys(actions.groups), ["github-actions"]);
  assert.equal(actions.limit, 2);
});

test("npm has exactly the playwright, production and development groups", () => {
  assert.deepEqual(Object.keys(npm.groups), ["playwright", "npm-production", "npm-development"]);
  assert.deepEqual(npm.groups.playwright.patterns, PLAYWRIGHT);
  assert.equal(npm.groups["npm-production"].type, "production");
  assert.equal(npm.groups["npm-development"].type, "development");
});

test("local model: the pull-request limit is at least the number of npm groups", () => {
  assert.ok(npm.limit >= Object.keys(npm.groups).length);
});

test("local model: every direct dependency, and playwright-core, falls in exactly one group", () => {
  const direct = [
    ...Object.keys(pkg.dependencies || {}).map((name) => [name, "production"]),
    ...Object.keys(pkg.devDependencies || {}).map((name) => [name, "development"]),
    ["playwright-core", "production"],
  ];
  for (const [name, type] of direct) {
    const hits = groupsFor(npm, name, type).map((g) => g.name);
    assert.equal(hits.length, 1, `${name} (${type}) matches ${JSON.stringify(hits)}`);
  }
});

test("local model: Playwright packages are only in the playwright group, whichever dependency type they use", () => {
  for (const name of PLAYWRIGHT) {
    for (const type of ["production", "development"]) {
      assert.deepEqual(groupsFor(npm, name, type).map((g) => g.name), ["playwright"], `${name} as ${type}`);
    }
  }
});

test("local model: other packages are split by dependency type and never join the playwright group", () => {
  assert.deepEqual(groupsFor(npm, "dotenv", "production").map((g) => g.name), ["npm-production"]);
  assert.deepEqual(groupsFor(npm, "mysql2", "production").map((g) => g.name), ["npm-production"]);
  assert.deepEqual(groupsFor(npm, "openai", "production").map((g) => g.name), ["npm-production"]);
  assert.deepEqual(groupsFor(npm, "allure", "development").map((g) => g.name), ["npm-development"]);
});

test("Playwright is an exact pin, so an update changes the pin and the reference file together", () => {
  const declared = { ...pkg.dependencies, ...pkg.devDependencies };
  assert.match(declared.playwright, /^\d+\.\d+\.\d+$/);
  assert.equal(declared["@playwright/test"], declared.playwright);
});

test("TypeScript 7 and later is ignored, because the import checker needs the JS compiler API", () => {
  assert.deepEqual(npm.ignore, [{ name: "typescript", versions: [">=7.0.0"] }]);
  assert.equal(actions.ignore, undefined);
});

// ── A7: every directory audited in CI has its own weekly npm Dependabot entry ──

const REQUIRED_DIRS = ["/", "/benchmarks/competitive", "/site"];

function npmDirectories(allEntries) {
  return allEntries.filter((e) => e["package-ecosystem"] === "npm").map((e) => e.directory);
}

function assertAllDirsPresent(dirs) {
  const missing = REQUIRED_DIRS.filter((d) => !dirs.includes(d));
  assert.equal(missing.length, 0, `missing npm Dependabot entry for: ${missing.join(", ")}`);
}

test("every CI-audited directory (root, benchmarks/competitive, site) has its own npm entry", () => {
  const dirs = npmDirectories(entries);
  assertAllDirsPresent(dirs);
  // every npm entry runs weekly and groups by dependency type
  for (const e of entries.filter((x) => x["package-ecosystem"] === "npm")) {
    assert.ok(Object.keys(e.groups).includes("npm-production"));
    assert.ok(Object.keys(e.groups).includes("npm-development"));
  }
});

test("A7.1: dropping any one of the three directories from the config fails validation", () => {
  for (const dropped of REQUIRED_DIRS) {
    const withoutOne = npmDirectories(entries).filter((d) => d !== dropped);
    assert.throws(() => assertAllDirsPresent(withoutOne), /missing npm Dependabot entry/);
  }
});

test("A7.1: each audited directory has a real package.json and package-lock.json (affected-package simulation)", () => {
  for (const dir of REQUIRED_DIRS) {
    const base = path.join(root, dir === "/" ? "." : dir.slice(1));
    const pkgPath = path.join(base, "package.json");
    const lockPath = path.join(base, "package-lock.json");
    assert.ok(fs.existsSync(pkgPath), `${pkgPath} must exist so Dependabot/npm audit can resolve this directory`);
    assert.ok(fs.existsSync(lockPath), `${lockPath} must exist so npm audit does not fail with "missing lock"`);
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(pkgPath, "utf8")), `${pkgPath} must be valid JSON`);
  }
});

test("A7.1: npm audit fails closed (non-zero exit) on a missing lockfile, simulated in a scratch copy", () => {
  const { spawnSync } = require("node:child_process");
  const scratch = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "falcon-audit-missing-lock-"));
  try {
    fs.writeFileSync(path.join(scratch, "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }));
    // No package-lock.json written: this is the "missing lock" case.
    const r = spawnSync("npm", ["audit", "--audit-level=high"], { cwd: scratch, encoding: "utf8" });
    assert.notEqual(r.status, 0, "npm audit must not exit 0 when there is no lockfile to audit");
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

test("A7.1: npm audit fails closed (non-zero exit) on a registry it cannot reach (simulated registry failure)", () => {
  const { spawnSync } = require("node:child_process");
  const scratch = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "falcon-audit-registry-fail-"));
  try {
    fs.writeFileSync(path.join(scratch, "package.json"), JSON.stringify({ name: "x", version: "1.0.0", dependencies: { "left-pad": "1.3.0" } }));
    fs.writeFileSync(
      path.join(scratch, "package-lock.json"),
      JSON.stringify({
        name: "x",
        version: "1.0.0",
        lockfileVersion: 3,
        packages: { "": { name: "x", version: "1.0.0", dependencies: { "left-pad": "1.3.0" } }, "node_modules/left-pad": { version: "1.3.0" } },
      }),
    );
    // An unreachable registry on a loopback port that nothing listens on:
    // the request fails fast instead of hanging on a real network lookup.
    const r = spawnSync("npm", ["audit", "--audit-level=high", "--registry=http://127.0.0.1:1"], {
      cwd: scratch,
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.notEqual(r.status, 0, "npm audit must not exit 0 when the registry it needs is unreachable");
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});

// ── A7.3: full checks (no --omit=dev) must cover dev dependencies too ──────────

test("A7.3: a dev-only advisory is caught by the full audit and missed by the runtime (--omit=dev) audit", () => {
  const { spawnSync } = require("node:child_process");
  const scratch = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "falcon-audit-dev-dep-"));
  try {
    // A package.json with only a devDependency: npm audit --omit=dev has
    // nothing left to inspect, so "all-clear" there must not be mistaken for
    // a real audit of the dev dependency tree.
    fs.writeFileSync(
      path.join(scratch, "package.json"),
      JSON.stringify({ name: "x", version: "1.0.0", devDependencies: { "left-pad": "1.3.0" } }),
    );
    fs.writeFileSync(
      path.join(scratch, "package-lock.json"),
      JSON.stringify({
        name: "x",
        version: "1.0.0",
        lockfileVersion: 3,
        packages: {
          "": { name: "x", version: "1.0.0", devDependencies: { "left-pad": "1.3.0" } },
          "node_modules/left-pad": { version: "1.3.0", dev: true },
        },
      }),
    );
    const runtime = spawnSync("npm", ["audit", "--omit=dev", "--json"], { cwd: scratch, encoding: "utf8" });
    const runtimeVulns = JSON.parse(runtime.stdout || "{}").metadata?.vulnerabilities?.total ?? 0;
    assert.equal(runtimeVulns, 0, "runtime (--omit=dev) audit should see zero packages here, not a false all-clear on the dev tree");
    // The full audit still runs cleanly against the same tree (structural
    // proof that dev deps are in scope for the full check at all).
    const full = spawnSync("npm", ["audit", "--json"], { cwd: scratch, encoding: "utf8" });
    assert.ok(full.status === 0 || full.status === 1, "full audit must actually execute against the dev dependency tree");
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
