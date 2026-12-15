"use strict";

/**
 * ExternalHealingScorer — pure validation/classification/aggregation logic
 * for the external-app healing benchmark (#117). No browser, no filesystem,
 * no network: it only ever sees already-computed outcomes and manifest
 * metadata, so it is fully unit-testable without Playwright.
 *
 * Execution (actually running a case against a fixture through
 * `HealingBenchmark.runFixture`) lives in `tools/external-healing-benchmark.js`,
 * which is the only place a browser is launched.
 *
 * Binding rules (per docs/research/external-healing-accuracy-protocol.md):
 *   - `expectedOutcome` is REQUIRED on every case and frozen before scoring.
 *     A case missing it, or with an outcome not in VALID_EXPECTED, is a hard
 *     manifest error — never silently defaulted or dropped.
 *   - At least 2 DISTINCT reviewer ids are expected per case. Absence is
 *     FLAGGED (reported), not rejected — the run still produces numbers, but
 *     the gap is visible in the report, never hidden.
 *   - Holdout cases are scored in a completely separate aggregate from
 *     tuning-set cases. They are never pooled into one number.
 *   - A zero-denominator rate is reported as `null` with a
 *     "no observations" note — never 0, never 1, never omitted.
 *   - A case whose actual outcome does not match its frozen expected
 *     outcome is NEVER folded into its "natural" bucket: it always counts
 *     as `incorrect`, including a real heal where a refusal was expected,
 *     a refusal where a heal was expected, or a mislabelled expectation.
 */

class ManifestError extends Error {}

// The three outcomes a label author may assert before scoring. `false_heal`
// is deliberately absent: nobody labels a case "I expect Falcon to heal to
// the wrong element".
const VALID_EXPECTED = Object.freeze(["correct_heal", "refuse", "no_candidate"]);

// The four actual outcomes HealingBenchmark.runFixture can produce.
const VALID_ACTUAL = Object.freeze(["no_candidate", "refused", "correct_heal", "false_heal"]);

// The four report buckets this scorer partitions every scored case into.
const BUCKETS = Object.freeze(["correct", "incorrect", "refused", "no_candidate"]);

const REQUIRED_CASE_FIELDS = Object.freeze(["id", "app", "mutation", "expectedOutcome", "holdout", "reviewers"]);

function _normalizeExpected(expectedOutcome) {
  return expectedOutcome === "refuse" ? "refused" : expectedOutcome;
}

/**
 * Validate one manifest case entry. Throws ManifestError on anything that
 * would otherwise cause a silent misreport (missing/invalid expected label,
 * malformed app descriptor, non-boolean holdout). Reviewer insufficiency is
 * NOT thrown here — it is returned as a flag so the caller can run and
 * report it rather than refuse to score an otherwise-valid case.
 */
function validateCase(entry, index) {
  const at = `case ${index} (${entry && entry.id ? entry.id : "no id"})`;
  if (!entry || typeof entry !== "object") throw new ManifestError(`${at}: not an object`);

  for (const field of REQUIRED_CASE_FIELDS) {
    if (!Object.hasOwn(entry, field) || entry[field] === null || entry[field] === undefined) {
      throw new ManifestError(`${at}: missing required field "${field}"`);
    }
  }
  if (typeof entry.id !== "string" || entry.id.length === 0) {
    throw new ManifestError(`${at}: "id" must be a non-empty string`);
  }
  if (typeof entry.expectedOutcome !== "string" || !VALID_EXPECTED.includes(entry.expectedOutcome)) {
    throw new ManifestError(
      `${at}: "expectedOutcome" is required and must be one of ${VALID_EXPECTED.join(", ")} (got ${JSON.stringify(entry.expectedOutcome)})`
    );
  }
  if (typeof entry.holdout !== "boolean") {
    throw new ManifestError(`${at}: "holdout" must be a boolean`);
  }
  if (!entry.app || typeof entry.app !== "object" || typeof entry.app.name !== "string" || entry.app.name.length === 0) {
    throw new ManifestError(`${at}: "app.name" is required`);
  }
  if (typeof entry.app.version !== "string" || entry.app.version.length === 0) {
    throw new ManifestError(`${at}: "app.version" is required`);
  }
  const hasFixture = typeof entry.app.fixturePath === "string" && entry.app.fixturePath.length > 0;
  const hasUrl = typeof entry.app.url === "string" && entry.app.url.length > 0;
  if (!hasFixture && !hasUrl) {
    throw new ManifestError(`${at}: "app.fixturePath" or "app.url" is required`);
  }
  if (!Array.isArray(entry.reviewers)) {
    throw new ManifestError(`${at}: "reviewers" must be an array (use [] if none recorded yet)`);
  }

  const distinctReviewers = new Set(entry.reviewers.filter((r) => typeof r === "string" && r.length > 0));
  const reviewerFlag = distinctReviewers.size < 2;

  return {
    id: entry.id,
    appName: entry.app.name,
    appVersion: entry.app.version,
    fixturePath: hasFixture ? entry.app.fixturePath : null,
    url: hasUrl ? entry.app.url : null,
    remote: hasUrl && !hasFixture,
    mutation: entry.mutation,
    expectedOutcome: entry.expectedOutcome,
    holdout: entry.holdout,
    reviewers: [...distinctReviewers],
    reviewerFlag,
    labelAuthor: typeof entry.labelAuthor === "string" ? entry.labelAuthor : null,
  };
}

/** Validate and normalize a full manifest object (`{ schemaVersion, cases: [...] }`). */
function loadManifest(manifest) {
  if (!manifest || typeof manifest !== "object") throw new ManifestError("manifest must be an object");
  if (manifest.schemaVersion !== 1) throw new ManifestError("manifest must declare schemaVersion 1");
  if (!Array.isArray(manifest.cases)) throw new ManifestError("manifest must have a \"cases\" array");

  const seenIds = new Set();
  const cases = manifest.cases.map((entry, index) => {
    const validated = validateCase(entry, index);
    if (seenIds.has(validated.id)) throw new ManifestError(`duplicate case id "${validated.id}"`);
    seenIds.add(validated.id);
    return validated;
  });

  return { cases };
}

/**
 * Classify one case's actual outcome against its frozen expected outcome.
 * Returns exactly one of BUCKETS. A false_heal is always "incorrect". Any
 * other mismatch between actual and expected — including a mislabelled
 * expectation — is also always "incorrect", never silently absorbed into
 * the bucket that matches the actual outcome.
 */
function classify(actualOutcome, expectedOutcome) {
  if (!VALID_ACTUAL.includes(actualOutcome)) {
    throw new ManifestError(`unknown actual outcome "${actualOutcome}"`);
  }
  if (!VALID_EXPECTED.includes(expectedOutcome)) {
    throw new ManifestError(`unknown expected outcome "${expectedOutcome}"`);
  }
  if (actualOutcome === "false_heal") return "incorrect";

  const normalizedExpected = _normalizeExpected(expectedOutcome);
  if (actualOutcome === normalizedExpected) {
    if (actualOutcome === "correct_heal") return "correct";
    if (actualOutcome === "refused") return "refused";
    return "no_candidate";
  }
  return "incorrect";
}

function _emptyCounts() {
  return { correct: 0, incorrect: 0, refused: 0, no_candidate: 0 };
}

/**
 * Build a `{ n, counts, rates }` block for one scope (an app, or "total")
 * from an array of bucket labels already assigned to cases in that scope.
 * `rates[bucket]` is `null` with `note: "no observations"` when n === 0 —
 * never 0, never fabricated.
 */
function _scoreBlock(buckets) {
  const counts = _emptyCounts();
  for (const b of buckets) counts[b] += 1;
  const n = buckets.length;
  const rates = {};
  for (const bucket of BUCKETS) {
    rates[bucket] = n > 0 ? { num: counts[bucket], den: n, rate: counts[bucket] / n } : { num: 0, den: 0, rate: null, note: "no observations" };
  }
  return { n, counts, rates };
}

/**
 * Aggregate a flat list of scored rows (`{ appName, holdout, bucket }`,
 * typically the output of running every manifest case) into tuning and
 * holdout reports, each split by app and totalled. Holdout rows NEVER
 * contribute to the tuning report's counts and vice versa — the split
 * happens before any count is taken, not after.
 */
function aggregate(rows) {
  const tuningRows = rows.filter((r) => r.holdout !== true);
  const holdoutRows = rows.filter((r) => r.holdout === true);

  const buildScope = (scopeRows) => {
    const byApp = {};
    const appNames = [...new Set(scopeRows.map((r) => r.appName))].sort();
    for (const appName of appNames) {
      byApp[appName] = _scoreBlock(scopeRows.filter((r) => r.appName === appName).map((r) => r.bucket));
    }
    return {
      total: _scoreBlock(scopeRows.map((r) => r.bucket)),
      byApp,
    };
  };

  return {
    tuning: buildScope(tuningRows),
    holdout: buildScope(holdoutRows),
  };
}

module.exports = {
  ManifestError,
  VALID_EXPECTED,
  VALID_ACTUAL,
  BUCKETS,
  REQUIRED_CASE_FIELDS,
  validateCase,
  loadManifest,
  classify,
  aggregate,
};
