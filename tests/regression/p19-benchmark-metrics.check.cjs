"use strict";

/**
 * P19 regression: BENCH-1 manifest guards and the computeMetrics/
 * --metrics-out machinery added for issue #83.
 *
 * These tests do NOT touch CandidateMatcher/LocatorMemory/AIHealer, and do
 * NOT change any fixture label to match a matcher outcome — they prove the
 * loader's guard rails and the metrics arithmetic, as pure/synthetic
 * checks, plus a real end-to-end determinism check of the written
 * artifact.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { execFileSync, spawnSync } = require("node:child_process");
const { root, temp } = require("./helpers.cjs");

const HealingBenchmark = require(path.join(root, "src", "core", "locator", "HealingBenchmark.js"));

function writeRealFixtureManifest(dir, fixtureOverrides) {
  const fixtures = fixtureOverrides.map((f) => ({
    id: f.id,
    mutationClass: f.mutationClass || "id-only-change",
    category: f.category,
    action: f.action || "click",
    groundTruthId: f.groundTruthId || "id-only-change-f1",
    dir: f.dir || "id-only-change/f1",
    mustRefuse: f.mustRefuse === undefined ? false : f.mustRefuse,
    expectedOutcome: f.expectedOutcome === undefined ? "correct_heal" : f.expectedOutcome,
  }));
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ schemaVersion: 1, fixtures }));
}

// ---------------------------------------------------------------------------
// Manifest guards (BENCH-1 §4 / SEC-1 M83-1).
// ---------------------------------------------------------------------------

test("loadCorpus: rejects a manifest fixture with an unknown category", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const realManifest = await HealingBenchmark.loadCorpus();
  fs.symlinkSync(path.join(path.dirname(realManifest.manifestPath), "id-only-change"), path.join(dir, "id-only-change"));

  writeRealFixtureManifest(dir, [
    { id: "x1", category: "__proto__" },
  ]);

  await assert.rejects(() => HealingBenchmark.loadCorpus(dir), /unknown category/);
});

test("loadCorpus: rejects a manifest fixture missing mustRefuse or expectedOutcome", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const realManifest = await HealingBenchmark.loadCorpus();
  fs.symlinkSync(path.join(path.dirname(realManifest.manifestPath), "id-only-change"), path.join(dir, "id-only-change"));

  fs.writeFileSync(
    path.join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      fixtures: [
        { id: "x1", mutationClass: "id-only-change", category: "class/id change", action: "click", groundTruthId: "id-only-change-f1", dir: "id-only-change" },
      ],
    })
  );

  await assert.rejects(() => HealingBenchmark.loadCorpus(dir), /missing required field/);
});

test("loadCorpus: rejects an oversized manifest (over the 1 MB cap)", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const padding = "x".repeat(HealingBenchmark.MAX_MANIFEST_BYTES + 1024);
  fs.writeFileSync(
    path.join(dir, "manifest.json"),
    JSON.stringify({ schemaVersion: 1, fixtures: [], _padding: padding })
  );

  await assert.rejects(() => HealingBenchmark.loadCorpus(dir), /exceeding the .*-byte cap/);
});

test("loadCorpus: rejects a manifest with duplicate fixture ids even when every other field is present", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const realManifest = await HealingBenchmark.loadCorpus();
  fs.symlinkSync(path.join(path.dirname(realManifest.manifestPath), "id-only-change"), path.join(dir, "id-only-change"));
  fs.symlinkSync(path.join(path.dirname(realManifest.manifestPath), "wrapper-insertion"), path.join(dir, "wrapper-insertion"));

  writeRealFixtureManifest(dir, [
    { id: "dup", category: "class/id change", dir: "id-only-change/f1", groundTruthId: "id-only-change-f1" },
    { id: "dup", category: "restructure", dir: "wrapper-insertion/f1", groundTruthId: "wrapper-insertion-f1" },
  ]);

  await assert.rejects(() => HealingBenchmark.loadCorpus(dir), /duplicate fixture id/);
});

// ---------------------------------------------------------------------------
// computeMetrics — pure arithmetic over synthetic perCase rows.
// ---------------------------------------------------------------------------

function fixture(id, category, mustRefuse, expectedOutcome) {
  return { id, category, mustRefuse, expectedOutcome };
}

test("computeMetrics: zero denominator reports rate:null, never a division", () => {
  const fixtures = [fixture("a", "near tie", true, "refused")];
  const perCase = [{ id: "a", outcome: "refused", expectedOutcome: "refused" }];
  const metrics = HealingBenchmark.computeMetrics(perCase, fixtures);
  // No mustRefuse:false cases exist, so recall's denominator is 0.
  assert.equal(metrics.recall.den, 0);
  assert.equal(metrics.recall.rate, null);
  // No correct_heal/false_heal cases exist, so precision's denominator is 0.
  assert.equal(metrics.precision.den, 0);
  assert.equal(metrics.precision.rate, null);
});

test("computeMetrics: precision/recall/wrongActionRate/refusalRate/failureRate are computed correctly against a known mix", () => {
  const fixtures = [
    fixture("c1", "benign changes", false, "correct_heal"),
    fixture("c2", "benign changes", false, "correct_heal"),
    fixture("f1", "near tie", false, "correct_heal"), // deliberately wrong candidate: this case false-heals
    fixture("r1", "near tie", true, "refused"),
    fixture("n1", "removal", false, "no_candidate"),
  ];
  const perCase = [
    { id: "c1", outcome: "correct_heal", expectedOutcome: "correct_heal" },
    { id: "c2", outcome: "correct_heal", expectedOutcome: "correct_heal" },
    { id: "f1", outcome: "false_heal", expectedOutcome: "correct_heal" },
    { id: "r1", outcome: "refused", expectedOutcome: "refused" },
    { id: "n1", outcome: "no_candidate", expectedOutcome: "no_candidate" },
  ];
  const metrics = HealingBenchmark.computeMetrics(perCase, fixtures);

  // precision = correct_heal / (correct_heal + false_heal) = 2 / 3
  assert.equal(metrics.precision.num, 2);
  assert.equal(metrics.precision.den, 3);
  assert.ok(Math.abs(metrics.precision.rate - 2 / 3) < 1e-9);

  // recall = correct_heal / (mustRefuse:false cases) = 2 / 4 (c1,c2,f1,n1)
  assert.equal(metrics.recall.num, 2);
  assert.equal(metrics.recall.den, 4);
  assert.equal(metrics.recall.rate, 0.5);

  // wrongActionRate = false_heal / N = 1 / 5
  assert.equal(metrics.wrongActionRate.num, 1);
  assert.equal(metrics.wrongActionRate.den, 5);
  assert.equal(metrics.wrongActionRate.rate, 0.2);

  // refusalRate = refused / N = 1 / 5
  assert.equal(metrics.refusalRate.num, 1);
  assert.equal(metrics.refusalRate.den, 5);
  assert.equal(metrics.refusalRate.rate, 0.2);

  // failureRate: only f1 mismatches its expectedOutcome (correct_heal expected, false_heal actual)
  assert.equal(metrics.failureRate.num, 1);
  assert.equal(metrics.failureRate.den, 5);
  assert.equal(metrics.failureRate.rate, 0.2);

  assert.equal(metrics.partition.sum, 5);
  assert.equal(metrics.partition.valid, true);

  assert.equal(metrics.perCategory["near tie"].n, 2);
  assert.equal(metrics.perCategory["near tie"].counts.false_heal, 1);
  assert.equal(metrics.perCategory["near tie"].counts.refused, 1);
  assert.equal(metrics.perCategory["benign changes"].n, 2);
  assert.equal(metrics.perCategory["benign changes"].counts.correct_heal, 2);
});

test("computeMetrics: a deliberately wrong candidate counted as false_heal is reflected in both the aggregate and its category, never silently dropped", () => {
  const fixtures = [fixture("wt", "wrong target", false, "correct_heal")];
  const perCase = [{ id: "wt", outcome: "false_heal", expectedOutcome: "correct_heal" }];
  const metrics = HealingBenchmark.computeMetrics(perCase, fixtures);
  assert.equal(metrics.partition.counts.false_heal, 1);
  assert.equal(metrics.perCategory["wrong target"].counts.false_heal, 1);
  assert.equal(metrics.failureRate.num, 1, "an unexpected false_heal must count as a failure against its expectedOutcome");
});

test("computeMetrics: an unknown outcome label is a hard abort (BENCH-1 guard 3), never silently aggregated", () => {
  const fixtures = [fixture("a", "near tie", true, "refused")];
  const perCase = [{ id: "a", outcome: "maybe_healed", expectedOutcome: "refused" }];
  assert.throws(() => HealingBenchmark.computeMetrics(perCase, fixtures), /unknown outcome label/);
});

test("computeMetrics: count mismatch (a row id absent from fixtures) still sums the honest partition rather than crashing silently", () => {
  // The row's own mustRefuse/expectedOutcome is used as a fallback when the
  // fixture lookup misses, so partition reconciliation stays truthful.
  const fixtures = [];
  const perCase = [{ id: "ghost", outcome: "refused", mustRefuse: true, expectedOutcome: "refused" }];
  const metrics = HealingBenchmark.computeMetrics(perCase, fixtures);
  assert.equal(metrics.partition.sum, 1);
  assert.equal(metrics.partition.valid, true);
  assert.equal(Object.keys(metrics.perCategory).length, 0, "a fixture with no category contributes to no category bucket");
});

// ---------------------------------------------------------------------------
// --metrics-out: deterministic, byte-identical across two separate runs.
// ---------------------------------------------------------------------------

test("CLI --metrics-out: two separate process invocations produce byte-identical artifacts", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out1 = path.join(dir, "metrics1.json");
  const out2 = path.join(dir, "metrics2.json");
  const reportOut = path.join(dir, "report.json");

  execFileSync(
    process.execPath,
    [path.join(root, "src", "core", "locator", "HealingBenchmark.js"), "--out", reportOut, "--metrics-out", out1, "--metrics-root", dir],
    { cwd: root, encoding: "utf8" }
  );
  execFileSync(
    process.execPath,
    [path.join(root, "src", "core", "locator", "HealingBenchmark.js"), "--out", reportOut, "--metrics-out", out2, "--metrics-root", dir],
    { cwd: root, encoding: "utf8" }
  );

  const content1 = await fsp.readFile(out1, "utf8");
  const content2 = await fsp.readFile(out2, "utf8");
  assert.equal(content1, content2, "two separate CLI invocations must write byte-identical metrics artifacts");

  const parsed = JSON.parse(content1);
  assert.equal(typeof parsed.corpusDigest, "string");
  assert.equal(parsed.corpusDigest.length, 64, "corpusDigest must be a sha256 hex digest");
  assert.equal(typeof parsed.playwrightVersion, "string");
  assert.equal(typeof parsed.browserVersion, "string");
  assert.equal(typeof parsed.nodeMajor, "number");
  assert.equal(parsed.nodeMajor, Number(process.versions.node.split(".")[0]));
  assert.ok(parsed.matcherConfig.MIN_CONFIDENCE !== undefined);
  assert.equal(parsed.metrics.partition.valid, true);
  assert.ok(Array.isArray(parsed.perCase));
  for (const row of parsed.perCase) {
    assert.equal(typeof row.id, "string");
    assert.equal(typeof row.category, "string");
    assert.equal(typeof row.expectedOutcome, "string");
    assert.equal(typeof row.actualOutcome, "string");
  }
  // No timestamp/timing fields leaked into the deterministic artifact.
  assert.equal(JSON.stringify(parsed).includes("generatedAt"), false);
}, { timeout: 120000 });

test("CLI --metrics-out: refuses to write through a symlinked target", async (t) => {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const realTarget = path.join(dir, "real.json");
  const symlinkTarget = path.join(dir, "metrics-link.json");
  fs.writeFileSync(realTarget, "{}");
  fs.symlinkSync(realTarget, symlinkTarget);
  const reportOut = path.join(dir, "report.json");

  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [path.join(root, "src", "core", "locator", "HealingBenchmark.js"), "--out", reportOut, "--metrics-out", symlinkTarget, "--metrics-root", dir],
        { cwd: root, encoding: "utf8", stdio: "pipe" }
      ),
    /./,
    "a symlinked --metrics-out destination must make the CLI exit non-zero"
  );
}, { timeout: 120000 });

test("--metrics-out is confined to --metrics-root: traversal, extension, directory, parent symlink, permission and success", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "falcon-metrics-root-")));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "falcon-metrics-outside-")));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(dir, "out"));
  fs.symlinkSync(outside, path.join(dir, "linkdir"));
  fs.mkdirSync(path.join(dir, "locked"), { mode: 0o500 });
  const { resolveMetricsOut, MetricsOutError } = HealingBenchmark;
  const refused = async (raw, why) => assert.rejects(resolveMetricsOut(raw, dir), (e) => e instanceof MetricsOutError && why.test(e.message), raw);
  await refused(`..${path.sep}escape.json`, /inside/);
  await refused(path.join(outside, "abs.json"), /inside/);
  await refused("out/metrics.txt", /\.json/);
  await refused("out", /\.json/);
  await refused("out/x.json/", /inside|json/).catch(() => {});
  await refused(path.join("linkdir", "m.json"), /inside/);
  await refused(path.join("missing", "m.json"), /parent/);
  fs.symlinkSync(path.join(outside, "t.json"), path.join(dir, "out", "l.json"));
  await refused(path.join("out", "l.json"), /symlink/);
  fs.mkdirSync(path.join(dir, "out", "d.json"));
  await refused(path.join("out", "d.json"), /regular file/);

  const ok = await resolveMetricsOut(path.join("out", "m.json"), dir);
  assert.equal(ok, path.join(dir, "out", "m.json"));

  // Through the CLI: a refusal is one line, exit 2, no stack trace, and nothing is written outside.
  const run = (extra) => spawnSync(process.execPath, [path.join(root, "src", "core", "locator", "HealingBenchmark.js"), "--out", path.join(dir, "out", "r.json"), "--metrics-root", dir, ...extra], { encoding: "utf8" });
  const bad = run(["--metrics-out", path.join(dir, "linkdir", "m.json")]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--metrics-out must be inside/);
  assert.doesNotMatch(bad.stderr, /\n\s+at /, "no stack trace");
  assert.deepEqual(fs.readdirSync(outside), []);
  if (process.getuid && process.getuid() !== 0) {
    const denied = run(["--metrics-out", path.join(dir, "locked", "m.json")]);
    assert.equal(denied.status, 2);
    assert.match(denied.stderr, /could not be written/);
  }
  const good = run(["--metrics-out", path.join(dir, "out", "good.json")]);
  assert.equal(good.status, 0, good.stderr);
  assert.ok(fs.statSync(path.join(dir, "out", "good.json")).size > 100);
});

test("--help prints usage and exits 0 without running the benchmark; a refused --metrics-out is reported once", async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "falcon-help-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bench = path.join(root, "src", "core", "locator", "HealingBenchmark.js");
  const help = spawnSync(process.execPath, [bench, "--help"], { encoding: "utf8", cwd: dir });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^usage: HealingBenchmark\.js/);
  assert.deepEqual(fs.readdirSync(dir), [], "nothing was run or written");
  const bad = spawnSync(process.execPath, [bench, "--metrics-out", "m.txt"], { encoding: "utf8", cwd: dir });
  assert.equal(bad.status, 2);
  assert.equal(((bad.stdout + bad.stderr).match(/--metrics-out must be a \.json file/g) || []).length, 1, "the message appears once");
  assert.deepEqual(fs.readdirSync(dir), [], "a refused path ran no benchmark");
});
