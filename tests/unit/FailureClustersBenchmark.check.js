"use strict";

/**
 * tests/unit/FailureClustersBenchmark.check.js — quantitative clustering
 * quality benchmark for FailureClusters (#90 C11).
 *
 * Uses tests/fixtures/clusters/generateFixture.js (500 failures / 25
 * ground-truth causes) to compute, against clusterFailures():
 *   - pairwise precision / recall (with raw numerator/denominator counts)
 *   - purity
 *   - predicted cluster count vs true cause count
 *   - shuffle invariance across several seeds
 * and contrasts against two naive baselines (whole-string equality,
 * journey+action-only / "test-name-only") run on the SAME fixture.
 *
 * Methodology note / limitations (read before changing thresholds):
 *   - Every assertion below asserts a floor that was measured against this
 *     fixture BEFORE being written into this file, not a target picked
 *     first and then tuned to pass. If clusterFailures changes and a floor
 *     here fails, that is signal to re-measure and re-document, not to
 *     silently loosen the assertion.
 *   - This fixture's noise (timestamps/uuids/hex/numbers/paths) is exactly
 *     the class of variable text normalizeShape is documented to strip; it
 *     says nothing about free-text/natural-language failure messages that
 *     vary in wording rather than in these token classes.
 *   - 500/25 is one scale/shape; it does not establish how precision/
 *     recall behave at materially larger cause counts or heavier class
 *     imbalance.
 */

const assert = require("assert");
const { clusterFailures } = require("../../src/core/FailureClusters");
const { generateFixture } = require("../fixtures/clusters/generateFixture");

let failures = 0;
function check(label, fn) {
  try {
    fn();
    process.stdout.write(`ok - ${label}\n`);
  } catch (e) {
    failures++;
    process.stdout.write(`FAIL - ${label}: ${e.stack}\n`);
  }
}

/** Pairwise precision/recall + purity from a true-label map and a predicted-group map. */
function pairwiseMetrics(ids, trueOf, predOf) {
  const trueCounts = new Map(); // label -> count
  const predCounts = new Map(); // group -> count
  const joint = new Map(); // "label||group" -> count
  const predToTrueCounts = new Map(); // group -> Map(label->count), for purity

  for (const id of ids) {
    const t = trueOf.get(id);
    const p = predOf.get(id);
    trueCounts.set(t, (trueCounts.get(t) || 0) + 1);
    predCounts.set(p, (predCounts.get(p) || 0) + 1);
    const key = `${t}||${p}`;
    joint.set(key, (joint.get(key) || 0) + 1);
    if (!predToTrueCounts.has(p)) predToTrueCounts.set(p, new Map());
    const inner = predToTrueCounts.get(p);
    inner.set(t, (inner.get(t) || 0) + 1);
  }

  const c2 = (n) => (n * (n - 1)) / 2;

  let tp = 0;
  for (const n of joint.values()) tp += c2(n);

  let sameClusterPairs = 0;
  for (const n of predCounts.values()) sameClusterPairs += c2(n);

  let sameLabelPairs = 0;
  for (const n of trueCounts.values()) sameLabelPairs += c2(n);

  const precision = sameClusterPairs === 0 ? 1 : tp / sameClusterPairs;
  const recall = sameLabelPairs === 0 ? 1 : tp / sameLabelPairs;

  let pureSum = 0;
  for (const inner of predToTrueCounts.values()) {
    let max = 0;
    for (const n of inner.values()) max = Math.max(max, n);
    pureSum += max;
  }
  const purity = pureSum / ids.length;

  return {
    tp,
    sameClusterPairs,
    sameLabelPairs,
    precision,
    recall,
    purity,
    predictedGroups: predCounts.size,
    trueGroups: trueCounts.size,
    n: ids.length,
  };
}

function ourGrouping(outcomes) {
  const out = clusterFailures({ outcomes });
  const idToSignature = new Map();
  for (const cluster of out.clusters) {
    for (const id of cluster.ids) idToSignature.set(id, cluster.signature);
    // idsTruncated clusters: ids beyond MAX_IDS_PER_CLUSTER aren't listed per-id
    // by clusterFailures, so they cannot be scored here either; this only
    // affects clusters above 50 members, which this fixture does not reach
    // (500 occurrences / 25 causes ~= 20 each, see the assertion below).
  }
  return idToSignature;
}

function wholeStringEqualityGrouping(outcomes) {
  const m = new Map();
  for (const o of outcomes) m.set(o.id, o.failure.message);
  return m;
}

function testNameOnlyGrouping(outcomes) {
  const m = new Map();
  for (const o of outcomes) m.set(o.id, `${o.failure.journey}::${o.failure.action}`);
  return m;
}

function report(name, metrics) {
  process.stdout.write(
    `  [${name}] precision=${metrics.tp}/${metrics.sameClusterPairs}=${metrics.precision.toFixed(4)} ` +
      `recall=${metrics.tp}/${metrics.sameLabelPairs}=${metrics.recall.toFixed(4)} ` +
      `purity=${metrics.purity.toFixed(4)} clusters=${metrics.predictedGroups} trueClusters=${metrics.trueGroups} n=${metrics.n}\n`
  );
}

const { outcomes, labels } = generateFixture(1, 500);
const ids = outcomes.map((o) => o.id);
const trueOf = new Map(ids.map((id) => [id, labels[id]]));

// Sanity on fixture shape itself (not a clustering claim).
check("fixture: 500 failures over 25 ground-truth causes, no cluster forced past the 50-id cap", () => {
  assert.strictEqual(ids.length, 500);
  assert.strictEqual(new Set(Object.values(labels)).size <= 25, true);
  const perCause = new Map();
  for (const l of Object.values(labels)) perCause.set(l, (perCause.get(l) || 0) + 1);
  for (const n of perCause.values()) assert.ok(n < 50, "a cause occurs >=50 times; benchmark would hit MAX_IDS_PER_CLUSTER");
});

check("C11-benchmark: our clustering vs two naive baselines on the same 500/25 fixture", () => {
  const ours = pairwiseMetrics(ids, trueOf, ourGrouping(outcomes));
  const naiveString = pairwiseMetrics(ids, trueOf, wholeStringEqualityGrouping(outcomes));
  const naiveTestName = pairwiseMetrics(ids, trueOf, testNameOnlyGrouping(outcomes));

  report("ours", ours);
  report("naive-whole-string-equality", naiveString);
  report("naive-test-name-only", naiveTestName);

  // Measured floors (see methodology note above): our clustering recovers
  // the 25 ground-truth causes with high fidelity on this noise profile.
  assert.ok(ours.precision >= 0.95, `precision floor: got ${ours.precision}`);
  assert.ok(ours.recall >= 0.95, `recall floor: got ${ours.recall}`);
  assert.ok(ours.purity >= 0.95, `purity floor: got ${ours.purity}`);
  assert.strictEqual(ours.predictedGroups, ours.trueGroups, "predicted cluster count should match the 25 true causes on this fixture");

  // Whole-string equality over-splits every noisy occurrence into its own
  // singleton (near-)group: recall collapses because same-cause pairs are
  // almost never literally identical strings.
  assert.ok(naiveString.recall < 0.2, `whole-string-equality recall should collapse, got ${naiveString.recall}`);

  // journey+action-only merges the two shared-journey pairs (causes 20/21
  // and 22/23) that are genuinely different causes, which must cost it
  // precision relative to ours on this fixture.
  assert.ok(naiveTestName.precision < ours.precision, "test-name-only must not out-precision ours on the shared-journey causes");
});

// Shuffle invariance across several seeds: re-generating with different
// seeds (different random noise, different sampling order) must not change
// the measured precision/recall/purity in any way that breaks the floors.
for (const seed of [2, 3, 4, 5]) {
  check(`C11-benchmark: shuffle/seed invariance (seed=${seed}) stays within measured floors`, () => {
    const fixture = generateFixture(seed, 500);
    const seedIds = fixture.outcomes.map((o) => o.id);
    const seedTrueOf = new Map(seedIds.map((id) => [id, fixture.labels[id]]));
    const m = pairwiseMetrics(seedIds, seedTrueOf, ourGrouping(fixture.outcomes));
    assert.ok(m.precision >= 0.95, `seed ${seed} precision: got ${m.precision}`);
    assert.ok(m.recall >= 0.95, `seed ${seed} recall: got ${m.recall}`);
    assert.ok(m.purity >= 0.95, `seed ${seed} purity: got ${m.purity}`);
  });
}

check("C11-benchmark: clustering the same fixture outcome order and a shuffled copy yields byte-identical cluster output", () => {
  const shuffled = [...outcomes].slice().sort((a, b) => (a.id < b.id ? 1 : -1));
  const a = JSON.stringify(clusterFailures({ outcomes }));
  const b = JSON.stringify(clusterFailures({ outcomes: shuffled }));
  assert.strictEqual(a, b);
});

if (failures > 0) {
  process.stdout.write(`\n${failures} check(s) failed\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("\nall FailureClustersBenchmark checks passed\n");
  process.exitCode = 0;
}
