#!/usr/bin/env node
"use strict";

/**
 * External-app healing benchmark harness (#117).
 *
 * Runs Falcon's Tier 2.5 healing (`CandidateMatcher`, via
 * `HealingBenchmark.runFixture`) against a JSON case manifest describing
 * mutations on applications Falcon's authors did not write, and reports
 * per-app and total correct/incorrect/refused/no-candidate counts with
 * explicit denominators.
 *
 * OFFLINE BY DEFAULT: every case must point at a local fixture directory
 * (`app.fixturePath`, containing `pre.html` and `post.html`) already on
 * disk. A case that instead names a live `app.url` (a real external
 * application) is refused unless `--allow-network` is passed — and even
 * then this harness does not fetch anything over the network: no fetcher
 * is implemented, so such a case fails loudly with a clear reason rather
 * than silently running against nothing or inventing a result. This keeps
 * "never run against uncontrolled third-party sites" true by construction.
 *
 * Usage:
 *   node tools/external-healing-benchmark.js <manifest.json> [--out report.json] [--allow-network] [--headed]
 *
 * Exit codes: 0 scored, 1 manifest/validation error, 2 a case failed to run.
 */

const fs = require("node:fs/promises");
const path = require("node:path");
const { chromium } = require("playwright");

const HealingBenchmark = require("../src/core/locator/HealingBenchmark");
const Scorer = require("../src/core/locator/ExternalHealingScorer");
const Logger = require("../utils/Logger");

/** Validate the execution-specific fields (action, groundTruthId) this CLI needs beyond what Scorer.validateCase checks. */
function _requireExecutionFields(rawEntry, index) {
  const at = `case ${index} (${rawEntry && rawEntry.id ? rawEntry.id : "no id"})`;
  if (typeof rawEntry.action !== "string" || rawEntry.action.length === 0) {
    throw new Scorer.ManifestError(`${at}: "action" is required to run the case`);
  }
  if (typeof rawEntry.groundTruthId !== "string" || rawEntry.groundTruthId.length === 0) {
    throw new Scorer.ManifestError(`${at}: "groundTruthId" is required to run the case`);
  }
}

/** Build a HealingBenchmark-shaped fixture object for one validated external case. */
async function _buildFixture(rawEntry, validatedCase, manifestDir) {
  const dir = path.resolve(manifestDir, validatedCase.fixturePath);
  const rel = path.relative(path.resolve(manifestDir), dir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`case "${validatedCase.id}" fixturePath escapes the manifest directory`);
  const [preHtml, postHtml] = await Promise.all([
    fs.readFile(path.join(dir, "pre.html"), "utf8"),
    fs.readFile(path.join(dir, "post.html"), "utf8"),
  ]);
  const groundTruthSelector = `[data-benchmark-ground-truth-id="${rawEntry.groundTruthId}"]`;
  if (!preHtml.includes(rawEntry.groundTruthId) || !postHtml.includes(rawEntry.groundTruthId)) {
    throw new Scorer.ManifestError(
      `case "${validatedCase.id}": fixture at ${dir} must carry data-benchmark-ground-truth-id="${rawEntry.groundTruthId}" in both pre.html and post.html`
    );
  }
  return {
    id: validatedCase.id,
    mutationClass: validatedCase.mutation,
    category: rawEntry.category || "external",
    action: rawEntry.action,
    expectedSelectValue: rawEntry.expectedSelectValue,
    expectedOutcome: validatedCase.expectedOutcome === "refuse" ? "refused" : validatedCase.expectedOutcome,
    groundTruthId: rawEntry.groundTruthId,
    groundTruthSelector,
    mustRefuse: validatedCase.expectedOutcome === "refuse",
    description: typeof rawEntry.description === "string" ? rawEntry.description : "",
    preHtml,
    postHtml,
  };
}

/**
 * Run every manifest case and return the raw `{ appName, holdout, bucket, caseId, actualOutcome }`
 * rows, plus reviewer-flag warnings, ready for `Scorer.aggregate`.
 */
async function runManifest({ manifestPath, allowNetwork = false, headless = true } = {}) {
  const manifestDir = path.dirname(path.resolve(manifestPath));
  const raw = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  const { cases } = Scorer.loadManifest(raw);

  if (cases.length === 0) {
    return { rows: [], reviewerWarnings: [], networkCasesSkipped: [] };
  }

  const networkCasesSkipped = [];
  const runnableCases = [];
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    if (c.remote) {
      if (!allowNetwork) {
        throw new Scorer.ManifestError(
          `case "${c.id}" targets a live URL (${c.url}) but --allow-network was not passed; this harness reads local fixtures only by default (fixture HTML is not network-isolated; use trusted fixtures)`
        );
      }
      // Opt-in was given, but no network fetcher exists in this harness by
      // design (project rule: avoid uncontrolled third-party sites). Fail
      // loudly rather than invent a result for a case we never ran.
      throw new Scorer.ManifestError(
        `case "${c.id}" targets a live URL (${c.url}); --allow-network only lifts the local-only guard, it does not enable network fetching, which is not implemented. Provide "app.fixturePath" with a captured local fixture instead.`
      );
    }
    runnableCases.push(c);
    _requireExecutionFields(raw.cases[i], i);
  }

  const reviewerWarnings = runnableCases.filter((c) => c.reviewerFlag).map((c) => ({
    caseId: c.id,
    reviewers: c.reviewers,
    reason: "fewer than 2 distinct reviewers recorded",
  }));

  const browser = await chromium.launch({ headless });
  const rows = [];
  try {
    for (let i = 0; i < cases.length; i++) {
      const validatedCase = cases[i];
      if (validatedCase.remote) continue;
      const fixture = await _buildFixture(raw.cases[i], validatedCase, manifestDir);
      const context = await browser.newContext();
      const page = await context.newPage();
      try {
        const result = await HealingBenchmark.runFixture(page, fixture, {});
        const bucket = Scorer.classify(result.outcome, validatedCase.expectedOutcome);
        rows.push({
          caseId: validatedCase.id,
          appName: validatedCase.appName,
          appVersion: validatedCase.appVersion,
          holdout: validatedCase.holdout,
          expectedOutcome: validatedCase.expectedOutcome,
          actualOutcome: result.outcome,
          bucket,
        });
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }

  return { rows, reviewerWarnings, networkCasesSkipped };
}

async function _main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    // eslint-disable-next-line no-console
    console.log("usage: external-healing-benchmark.js <manifest.json> [--out report.json] [--allow-network] [--headed]");
    process.exitCode = args.length === 0 ? 1 : 0;
    return;
  }
  const manifestPath = args[0];
  const getFlag = (name, fallback) => {
    const idx = args.indexOf(name);
    return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  const outPath = getFlag("--out", null);
  const allowNetwork = args.includes("--allow-network");
  const headless = !args.includes("--headed");

  let runResult;
  try {
    runResult = await runManifest({ manifestPath, allowNetwork, headless });
  } catch (err) {
    if (err instanceof Scorer.ManifestError) {
      // eslint-disable-next-line no-console
      console.error(`external-healing-benchmark: ${err.message}`);
      process.exitCode = 1;
      return;
    }
    Logger.error(`external-healing-benchmark: run failed - ${err.message}`);
    // eslint-disable-next-line no-console
    console.error(err);
    process.exitCode = 2;
    return;
  }

  const report = Scorer.aggregate(runResult.rows);
  const output = {
    generatedAt: new Date().toISOString(),
    manifestPath: path.resolve(manifestPath),
    caseCount: runResult.rows.length,
    reviewerWarnings: runResult.reviewerWarnings,
    report,
  };

  // eslint-disable-next-line no-console
  console.log(JSON.stringify(output, null, 2));
  if (outPath) {
    await fs.writeFile(outPath, JSON.stringify(output, null, 2), "utf8");
    // eslint-disable-next-line no-console
    console.log(`\nWritten to ${outPath}`);
  }
  if (runResult.reviewerWarnings.length > 0) {
    // eslint-disable-next-line no-console
    console.error(`\n${runResult.reviewerWarnings.length} case(s) flagged for insufficient reviewer coverage.`);
  }
  Logger.info(`external-healing-benchmark: scored ${runResult.rows.length} case(s) from ${manifestPath}`);
  await Logger.flush();
}

if (require.main === module) {
  _main();
}

module.exports = { runManifest, _buildFixture };
