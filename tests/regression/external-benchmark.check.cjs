"use strict";
/**
 * T1c (F1): the external benchmark inputs are frozen, the corpus builds from
 * them, and each subject meets the protocol's minimums (at least 10 healable
 * moved and 10 gone-lookalike mutations).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { root, temp } = require("./helpers.cjs");
const HB = require(path.join(root, "src/core/locator/HealingBenchmark.js"));
const { build, verifyFrozen } = require(path.join(root, "scripts/benchmark/external/build-corpus.js"));
const { execFileSync } = require("node:child_process");
const run = require(path.join(root, "scripts/benchmark/external/run.js"));

const dir = path.join(root, "tests/fixtures/external-benchmark");
const spec = JSON.parse(fs.readFileSync(path.join(dir, "mutations.json"), "utf8"));
const ownerSpec = JSON.parse(fs.readFileSync(path.join(dir, "mutations-owner.json"), "utf8"));

test("frozen digests match the committed mutations, subjects and snapshots", () => {
  assert.doesNotThrow(() => verifyFrozen());
});

test("each subject has at least 10 healable moved and 10 gone-lookalike mutations", () => {
  for (const [app, list] of Object.entries({ ...spec.apps, ...ownerSpec.apps })) {
    assert.ok(list.filter((m) => m.bucket === "moved" && !m.mustRefuse).length >= 10, `${app} healable moved`);
    assert.ok(list.filter((m) => m.bucket === "gone-lookalike").length >= 10, `${app} gone-lookalike`);
  }
});

test("the corpus builds and loads through the benchmark loader", async (t) => {
  const out = temp();
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const n = await build(out);
  assert.equal(n, [...Object.values(spec.apps), ...Object.values(ownerSpec.apps)].reduce((s, l) => s + l.length, 0));
  const { fixtures } = await HB.loadCorpus(out);
  assert.equal(fixtures.length, n);
});

test("snapshot stripping leaves no active markup behind, whatever the nesting or end-tag spelling", () => {
  const { strip } = require("../../scripts/benchmark/external/strip-markup.js");
  const hostile = [
    "<script>a()</script >",
    "<script>a()</script\t\n bar>",
    "<scr<script></script>ipt>a()</script>",
    "<sty<style></style>le>b{}</style>",
    "<!<!-- x -->-- y -->",
    "<SCRIPT src=x></SCRIPT>",
    "<li<link>nk rel=x>",
    "<script>never closed",
  ];
  for (const html of hostile) {
    assert.doesNotMatch(strip(`<p>keep</p>${html}`), /<(script|style|link|noscript)[\s\/>]|<!--/i, html);
    assert.match(strip(`<p>keep</p>${html}`), /<p>keep<\/p>/);
  }
  assert.equal(strip("<scripts>x</scripts><linkage>"), "<scripts>x</scripts><linkage>");
});

test("A4.1: run metadata comes from the actual checkout, and is explicit when unavailable", () => {
  assert.equal(run.getPackageVersion(root), JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version);
  assert.equal(run.getPackageVersion("/nonexistent/path/does/not/exist"), "unknown");

  const realSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const info = run.getGitInfo(root);
  assert.equal(info.revision, realSha);
  assert.ok(info.dirty === "clean" || info.dirty === "dirty");

  const outside = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "falcon-no-git-"));
  const fakeHome = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "falcon-no-git-home-"));
  try {
    // Run outside any git work tree, with HOME/XDG config pointed at an
    // empty throwaway dir, so a parent repo or global git config can never
    // make this read "clean"/a real SHA instead of the required "unknown".
    const env = { ...process.env, HOME: fakeHome, XDG_CONFIG_HOME: fakeHome, GIT_CEILING_DIRECTORIES: outside };
    const prevCwd = process.cwd();
    // getGitInfo spawns git with cwd set explicitly, so no process.chdir is
    // needed; just confirm git itself reports no repo there.
    let isRepo = true;
    try {
      execFileSync("git", ["rev-parse", "HEAD"], { cwd: outside, encoding: "utf8", env });
    } catch {
      isRepo = false;
    }
    assert.equal(isRepo, false, "temp dir must not be inside a git work tree for this test to be meaningful");
    void prevCwd;
    const noGit = run.getGitInfo(outside);
    assert.equal(noGit.revision, "unknown");
    assert.equal(noGit.dirty, "unknown");
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("A4.1: getGitInfo reports unknown for a nested copy, not the outer repo's HEAD/dirty state", () => {
  const outerRepo = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "falcon-outer-repo-"));
  try {
    const git = (args, cwd = outerRepo) => execFileSync("git", args, { cwd, encoding: "utf8" });
    git(["init", "-q"]);
    git(["config", "user.email", "a@b.c"]);
    git(["config", "user.name", "t"]);
    fs.writeFileSync(path.join(outerRepo, "outer.txt"), "outer");
    git(["add", "."]);
    git(["commit", "-q", "-m", "outer commit"]);
    const outerSha = git(["rev-parse", "HEAD"]).trim();

    const nested = path.join(outerRepo, "nested-copy");
    fs.mkdirSync(nested);
    fs.writeFileSync(path.join(nested, "inner.txt"), "inner");

    const info = run.getGitInfo(nested);
    assert.equal(info.revision, "unknown");
    assert.notEqual(info.revision, outerSha);
    assert.equal(info.dirty, "unknown");

    // Dirty outer tree, still must not leak through to the nested path.
    fs.appendFileSync(path.join(outerRepo, "outer.txt"), "more");
    const infoDirtyOuter = run.getGitInfo(nested);
    assert.equal(infoDirtyOuter.revision, "unknown");
    assert.equal(infoDirtyOuter.dirty, "unknown");
  } finally {
    fs.rmSync(outerRepo, { recursive: true, force: true });
  }
});

test("A4.1: getGitInfo silences git's stderr", () => {
  const missing = path.join(fs.mkdtempSync(path.join(require("node:os").tmpdir(), "falcon-no-such-")), "gone");
  const origErr = process.stderr.write;
  let wrote = false;
  process.stderr.write = (...a) => { wrote = true; return origErr.apply(process.stderr, a); };
  try {
    run.getGitInfo(missing);
  } finally {
    process.stderr.write = origErr;
  }
  assert.equal(wrote, false, "git's stderr (e.g. 'fatal: not a git repository') must not reach the process's own stderr");
});

test("A4.4: an invalid --date is rejected", () => {
  assert.equal(run.validateDate("2026-12-27"), "2026-12-27");
  for (const bad of ["12-27-2026", "2026/12/27", "not-a-date", "2026-12-7", "2026-13-45", "2026-02-30"]) {
    assert.throws(() => run.validateDate(bad), /YYYY-MM-DD/);
  }
});

test("A4.2: with no control data, the control sentence makes no numeric claim", () => {
  const note = run.controlNote();
  assert.doesNotMatch(note, /\d+\s+of\s+\d+/, note);
  assert.match(note, /no control (run|measurement)/i);
});

test("A4.2: with control data supplied, the control sentence states it numerically", () => {
  const note = run.controlNote({ healed: 3, total: 3 });
  assert.match(note, /3 of 3/);
});

test("the benchmark result writer refuses to overwrite an existing result file, including the frozen 21 Dec experiment", () => {
  const out = temp();
  try {
    const target = path.join(out, "external-2026-12-21.json");
    fs.writeFileSync(target, "{}");
    assert.throws(() => run.guardOverwrite(target), /refusing to overwrite/);
    assert.doesNotThrow(() => run.guardOverwrite(path.join(out, "external-2026-12-22.json")));
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
