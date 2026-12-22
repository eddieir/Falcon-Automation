"use strict";
/**
 * One command for the external two-number benchmark:
 *   npm run benchmark:external
 * Builds the corpus from the frozen snapshots and mutations, runs
 * HealingBenchmark on it, and writes docs/benchmarks/external-<date>.{json,md}.
 */
const fs = require("node:fs");
const path = require("node:path");
const HB = require("../../../src/core/locator/HealingBenchmark.js");
const { build } = require("./build-corpus.js");

const root = path.join(__dirname, "..", "..", "..");
const dir = path.join(root, "tests", "fixtures", "external-benchmark");
const pct = (r) => (r === null || r === undefined ? "n/a" : `${(r * 100).toFixed(1)}%`);
const ci = (c) => (c ? `${pct(c.low)}–${pct(c.high)}` : "n/a");

(async () => {
  const date = process.argv.includes("--date") ? process.argv[process.argv.indexOf("--date") + 1] : new Date().toISOString().slice(0, 10);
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
  const result = {
    date, nodeMajor: Number(process.versions.node.split(".")[0]), browserVersion: report.browserVersion,
    frozenDigests: frozen, tier: "Tier 2.5 (CandidateMatcher) only; Tier 1 click-through not measured",
    perApp: Object.fromEntries(apps.map((a) => [a, slice([a])])),
    pooledCounted: slice(apps.filter((a) => counted.has(a))),
    ownerAuthored: Object.keys(ownerSpec.apps),
    refusals: report.perCase.filter((r) => r.outcome !== "correct_heal").map((r) => ({ id: r.id, scenario: r.scenario, mustRefuse: r.mustRefuse, outcome: r.outcome, reason: r.refusalReason || null })),
    falseHeals: report.perCase.filter((r) => r.outcome === "false_heal").map((r) => r.id),
  };
  const jsonPath = path.join(root, "docs", "benchmarks", `external-${date}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(result, null, 1) + "\n");

  const row = (name, s) => `| ${name} | ${s.moved.n} | ${s.moved.num} | ${pct(s.moved.rate)} | ${ci(s.moved.ci95)} | ${s.goneLookalike.n} | ${s.goneLookalike.num} | ${pct(s.goneLookalike.rate)} | ${ci(s.goneLookalike.ci95)} |`;
  const reasons = {};
  for (const r of result.refusals.filter((x) => x.scenario === "moved" && !x.mustRefuse && counted.has(appOf.get(x.id)))) reasons[r.reason] = (reasons[r.reason] || 0) + 1;
  const md = [
    `# External healing benchmark, ${date}`,
    "",
    "Two numbers, reported separately, on open-source applications written outside the Falcon project. Tier 2.5 (CandidateMatcher) only; the Tier 1 first-click check is not part of these rates. Mutations were authored by the Falcon team on the real pages and frozen by digest before the first run (`tests/fixtures/external-benchmark/FROZEN.json`). Reproduce with `npm run benchmark:external`.",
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
    "The matcher refuses when an element carries no stable identity attribute (for example a test id or name), and the elements in these apps mostly do not. A control on three of the same pages with a `data-testid` added to the target healed 3 of 3, so the harness can heal; these are real refusals, not a harness fault. The control was run once outside the frozen set and is not part of any rate above.",
    "",
    "## Limits",
    "",
    "- Mutations are authored operators applied to real page markup, not recorded upstream UI changes.",
    "- Pages are markup-only snapshots (no scripts or styles), checked at 1.2.1 on one Chromium build.",
    "- No comparison with other tools is made or implied.",
    "",
    "## Every healable moved case that was not healed",
    "",
    "| Fixture | Outcome | Reason |",
    "| --- | --- | --- |",
    ...result.refusals.filter((r) => r.scenario === "moved" && !r.mustRefuse).map((r) => `| ${r.id} | ${r.outcome} | ${r.reason} |`),
    "",
  ].join("\n");
  fs.writeFileSync(path.join(root, "docs", "benchmarks", `external-${date}.md`), md);
  console.log(md.split("\n").slice(4, 12).join("\n"));
})().catch((e) => { console.error(e.message); process.exit(1); });
