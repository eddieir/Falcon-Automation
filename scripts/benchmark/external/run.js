"use strict";
/**
 * One command for the external two-number benchmark:
 *   npm run benchmark:external
 * Builds the corpus from the frozen snapshots and mutations, runs
 * HealingBenchmark on it, and writes docs/benchmarks/external-<date>.{json,md}.
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const HB = require("../../../src/core/locator/HealingBenchmark.js");
const { build } = require("./build-corpus.js");

const root = path.join(__dirname, "..", "..", "..");
const dir = path.join(root, "tests", "fixtures", "external-benchmark");
const pct = (r) => (r === null || r === undefined ? "n/a" : `${(r * 100).toFixed(1)}%`);
const ci = (c) => (c ? `${pct(c.low)}–${pct(c.high)}` : "n/a");

// Reads the actual running checkout's package version and git revision/dirty
// status, instead of a hardcoded version string. Any piece that cannot be
// determined (no git, not a repo, git binary missing) is reported as the
// explicit string "unknown" rather than silently omitted or guessed.
function getPackageVersion(rootDir = root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8")).version || "unknown";
  } catch {
    return "unknown";
  }
}

const GIT_OPTS = (rootDir) => ({ cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

function getGitInfo(rootDir = root) {
  let revision = "unknown";
  let dirty = "unknown";
  try {
    // A copy of this tree nested inside another git repo (e.g. a scratch
    // checkout under someone's home repo) must not report that outer
    // repo's HEAD/dirty status as if it were this project's own. Only
    // trust the result when rootDir *is* the repo root git found.
    const toplevel = execFileSync("git", ["rev-parse", "--show-toplevel"], GIT_OPTS(rootDir)).trim();
    if (fs.realpathSync(toplevel) !== fs.realpathSync(rootDir)) {
      return { revision: "unknown", dirty: "unknown" };
    }
    revision = execFileSync("git", ["rev-parse", "HEAD"], GIT_OPTS(rootDir)).trim() || "unknown";
  } catch {
    return { revision: "unknown", dirty: "unknown" };
  }
  try {
    const status = execFileSync("git", ["status", "--porcelain"], GIT_OPTS(rootDir));
    dirty = status.trim().length > 0 ? "dirty" : "clean";
  } catch {
    dirty = "unknown";
  }
  return { revision, dirty };
}

// Refuses to overwrite an existing benchmark result file (in particular the
// frozen 21 Dec experiment's historic file names). Any run that would clobber
// a file already on disk must stop instead of silently replacing it.
function guardOverwrite(filePath) {
  if (fs.existsSync(filePath)) {
    throw new Error(`refusing to overwrite existing benchmark result: ${filePath}`);
  }
}

// The control-run sentence makes a numeric claim ("healed 3 of 3") only when
// backed by actual control data passed in; with none, it states that no
// control measurement is available for this run, without a numeric claim.
function controlNote(controlData) {
  if (controlData && typeof controlData.healed === "number" && typeof controlData.total === "number") {
    return `A control on ${controlData.total} of the same pages with a \`data-testid\` added to the target healed ${controlData.healed} of ${controlData.total}, so the harness can heal; these are real refusals, not a harness fault. The control was run once outside the frozen set and is not part of any rate above.`;
  }
  return "No control run was performed as part of this invocation, so this run makes no numeric claim about whether the harness can heal when an identity attribute is present; the refusal reasons above still show that these are refusals for missing identity evidence, not an unexplained failure.";
}

// --date must be YYYY-MM-DD so it slots straight into the fixed
// `external-<date>.{json,md}` naming the overwrite guard protects.
function validateDate(date) {
  // the round trip rejects impossible dates such as 2026-13-45 or 2026-02-30
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(`${date}T00:00:00Z`).toJSON()?.slice(0, 10) !== date) {
    throw new Error(`--date must be YYYY-MM-DD, got: ${date}`);
  }
  return date;
}

module.exports = { getPackageVersion, getGitInfo, guardOverwrite, controlNote, validateDate };

if (require.main === module) {
(async () => {
  const date = validateDate(process.argv.includes("--date") ? process.argv[process.argv.indexOf("--date") + 1] : new Date().toISOString().slice(0, 10));
  const jsonPath = path.join(root, "docs", "benchmarks", `external-${date}.json`);
  const mdPath = path.join(root, "docs", "benchmarks", `external-${date}.md`);
  // Check before any corpus build or browser work so a doomed run fails
  // fast with a clear message, instead of burning minutes first.
  guardOverwrite(jsonPath);
  guardOverwrite(mdPath);
  const corpusDir = path.join(root, "reports", "external-benchmark-corpus");
  fs.rmSync(corpusDir, { recursive: true, force: true });
  await build(corpusDir);
  const report = await HB.runBenchmark({ corpusDir, headless: true, measurePerformance: false });
  const { fixtures } = await HB.loadCorpus(corpusDir);
  const spec = JSON.parse(fs.readFileSync(path.join(dir, "mutations.json"), "utf8"));
  const ownerSpec = fs.existsSync(path.join(dir, "mutations-owner.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "mutations-owner.json"), "utf8")) : { apps: {} };
  Object.assign(spec.apps, ownerSpec.apps);
  const subjects = JSON.parse(fs.readFileSync(path.join(dir, "subjects.json"), "utf8")).subjects;
  const frozen = JSON.parse(fs.readFileSync(path.join(dir, "FROZEN.json"), "utf8"));
  const appOf = new Map();
  for (const [app, list] of Object.entries(spec.apps)) for (const m of list) appOf.set(m.id, app);
  const counted = new Set(subjects.filter((s) => s.counted).map((s) => s.id));
  const ownerIds = new Set(Object.keys(ownerSpec.apps));

  const slice = (apps) => {
    const rows = report.perCase.filter((r) => apps.includes(appOf.get(r.id)));
    const ids = new Set(rows.map((r) => r.id));
    return HB.computeMetrics(rows, fixtures.filter((f) => ids.has(f.id))).byScenario;
  };
  const apps = [...new Set(appOf.values())];
  const gitInfo = getGitInfo();
  // One run object, describing the actual running checkout, feeds both the
  // JSON and the Markdown below -- no separately hand-maintained copies.
  const run = {
    packageVersion: getPackageVersion(),
    gitRevision: gitInfo.revision,
    gitStatus: gitInfo.dirty,
    nodeMajor: Number(process.versions.node.split(".")[0]),
    browserVersion: report.browserVersion,
  };
  const result = {
    date, run,
    frozenDigests: frozen, tier: "Tier 2.5 (CandidateMatcher) only; Tier 1 click-through not measured",
    perApp: Object.fromEntries(apps.map((a) => [a, slice([a])])),
    pooledCounted: slice(apps.filter((a) => counted.has(a))),
    ownerAuthored: Object.keys(ownerSpec.apps),
    refusals: report.perCase.filter((r) => r.outcome !== "correct_heal").map((r) => ({ id: r.id, scenario: r.scenario, mustRefuse: r.mustRefuse, outcome: r.outcome, reason: r.refusalReason || null })),
    falseHeals: report.perCase.filter((r) => r.outcome === "false_heal").map((r) => r.id),
  };
  fs.writeFileSync(jsonPath, JSON.stringify(result, null, 1) + "\n");

  const row = (name, s) => `| ${name} | ${s.moved.n} | ${s.moved.num} | ${pct(s.moved.rate)} | ${ci(s.moved.ci95)} | ${s.goneLookalike.n} | ${s.goneLookalike.num} | ${pct(s.goneLookalike.rate)} | ${ci(s.goneLookalike.ci95)} |`;
  const reasons = {};
  for (const r of result.refusals.filter((x) => x.scenario === "moved" && !x.mustRefuse && counted.has(appOf.get(x.id)))) reasons[r.reason] = (reasons[r.reason] || 0) + 1;
  const md = [
    `# External healing benchmark, ${date}`,
    "",
    "Two numbers, reported separately, on open-source applications written outside the Falcon project. Tier 2.5 (CandidateMatcher) only; the Tier 1 first-click check is not part of these rates. Mutations were authored by the Falcon team on the real pages and frozen by digest before the first run (`tests/fixtures/external-benchmark/FROZEN.json`). Reproduce with `npm run benchmark:external`.",
    "",
    `Run: Falcon ${run.packageVersion}, git ${run.gitRevision} (${run.gitStatus}), Node ${run.nodeMajor}, browser ${run.browserVersion}.`,
    "",
    "| Subject | Moved n (healable) | Healed | Recovery rate | 95% CI | Gone+look-alike n | False passes | False-pass rate | 95% CI |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...apps.filter((a) => !ownerIds.has(a)).map((a) => row(a, result.perApp[a])),
    row("Pooled (counted subjects)", result.pooledCounted),
    ...apps.filter((a) => ownerIds.has(a)).map((a) => row(`${a} (owner-authored, not pooled)`, result.perApp[a])),
    "",
    "The owner-authored row is the owner's own site (a snapshot of the deployed page); it is reported separately and is not part of the pooled external numbers. Counts are mutations, not independent elements: a few elements appear in more than one mutation. Rates below n = 30 are indicative, not settled rates. Moved counts only healable cases; three designed-ambiguous cases per subject (an indistinguishable twin) are labelled must-refuse and left out of the recovery denominator.",
    "",
    "## What the numbers say",
    "",
    `Refusals among the healable moved cases of the counted subjects, by reason: ${Object.entries(reasons).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}.`,
    result.falseHeals.length ? `False heals: ${result.falseHeals.join(", ")}.` : "False heals: none, so no look-alike was accepted and no wrong element was chosen in any of the runs.",
    "",
    `The matcher refuses when an element carries no stable identity attribute (for example a test id or name), and the elements in these apps mostly do not. ${controlNote()}`,
    "",
    "## Limits",
    "",
    "- Mutations are authored operators applied to real page markup, not recorded upstream UI changes.",
    `- Pages are markup-only snapshots (no scripts or styles), checked at Falcon ${run.packageVersion} on one Chromium build.`,
    "- No comparison with other tools is made or implied.",
    "",
    "## Every healable moved case that was not healed",
    "",
    "| Fixture | Outcome | Reason |",
    "| --- | --- | --- |",
    ...result.refusals.filter((r) => r.scenario === "moved" && !r.mustRefuse).map((r) => `| ${r.id} | ${r.outcome} | ${r.reason} |`),
    "",
  ].join("\n");
  fs.writeFileSync(mdPath, md);
  console.log(md.split("\n").slice(4, 12).join("\n"));
})().catch((e) => { console.error(e.message); process.exit(1); });
}
