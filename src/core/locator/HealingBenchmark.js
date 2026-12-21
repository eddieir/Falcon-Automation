"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const os = require("node:os");
const LocatorMemory = require("./LocatorMemory");
const LocatorIdentity = require("./LocatorIdentity");
const { chromium } = require("playwright");

const CandidateMatcher = require("./CandidateMatcher");
const ElementSignature = require("./ElementSignature");
const ElementFactsCollector = require("./ElementFactsCollector");
const SelectorBuilder = require("./SelectorBuilder");
const Logger = require("../../../utils/Logger");

/**
 * HealingBenchmark — the reproducible mutation benchmark for Tier 2.5
 * (CandidateMatcher) self-healing, built against the fixture corpus in
 * `tests/fixtures/benchmark/`.
 *
 * PURPOSE: let an operator (or a customer evaluating Falcon's healing
 * claims) independently verify how often deterministic healing gets things
 * right — INCLUDING the cases it gets wrong. This module reports every
 * outcome Tier 2.5 can produce against the published corpus, never only the
 * favourable ones.
 *
 * STRUCTURAL ISOLATION: this module imports `CandidateMatcher` the same way
 * `AIHealer.js` does, but nothing under the runtime healing path (AIHealer,
 * Dashboard, HealingReport, falcon.js) ever imports THIS module. It is a
 * standalone, offline measurement tool — `require`d only by its own CLI
 * entry point and by its own regression test. Keeping that one-directional
 * is deliberate: a benchmark harness must never become a hidden runtime
 * dependency.
 *
 * ---------------------------------------------------------------------------
 * METRIC DEFINITIONS (binding — settled by a QA gate, not re-derived here):
 *
 * One denominator for all four rates: N = the number of mutation fixtures
 * attempted in a single run (one row per fixture in the manifest, not per
 * attempt/retry/candidate). The four outcomes below are a mutually
 * exclusive, EXHAUSTIVE partition of N:
 *
 *   - no_candidate : `ElementFactsCollector.collect()` itself returned zero
 *     raw candidates for the mutated page. This is a COLLECTION-level
 *     condition, not `CandidateMatcher.evaluate()`'s own `status` field.
 *   - refused      : collection produced at least one raw candidate, but
 *     Tier 2.5 declined to accept any of them. This covers BOTH of
 *     `CandidateMatcher`'s own possible non-accept outcomes when raw
 *     candidates existed: `status: "refused"` (below_threshold,
 *     insufficient_margin, action_incompatible, weak_evidence_only) AND
 *     the case where `evaluate()` itself reports `status: "no_candidate"`
 *     because every raw candidate was gated out for a reason OTHER than
 *     action-incompatibility (e.g. `contradictory_role`,
 *     `conflicting_identity`, `hidden`). That second case is a genuinely
 *     confusing naming collision: `CandidateMatcher.evaluate()` uses
 *     `"no_candidate"` to mean "nothing survived gating", which is NOT the
 *     same thing as this benchmark's `no_candidate` bucket ("collection
 *     found nothing to gate in the first place"). Collapsing the two would
 *     misreport a real, interesting refusal as if the DOM query had failed
 *     — this module keeps them distinct by classifying on
 *     `rawCandidateCount` first, before ever looking at `matcherStatus`.
 *   - correct_heal : Tier 2.5 accepted a candidate AND that candidate's
 *     selector resolves, via `page.locator(selector)`, to EXACTLY the
 *     fixture's ground-truth element (identity proven by the fixture's own
 *     fixed `data-benchmark-ground-truth-id` attribute — never by whether
 *     an action against it would have thrown).
 *   - false_heal   : Tier 2.5 accepted a candidate and it resolves to
 *     anything else (a different node, zero nodes, or more than one node —
 *     a selector that no longer resolves uniquely is not "the same DOM
 *     node" under any reading of that phrase).
 *
 * GROUND TRUTH, AND WHY THIS DEFINITION DOES NOT GENERALISE: correctness
 * here is a DOM-identity comparison against an attribute the fixture AUTHOR
 * wrote into both `pre.html` and `post.html` at fixture-authoring time, and
 * which `CandidateMatcher`/`ElementSignature` never read, hash, or score
 * (`data-benchmark-ground-truth-id` is not in `ATTRIBUTE_ALLOW_LIST`). That
 * is only possible because this corpus is synthetic and fully
 * author-controlled. It does NOT generalise to a scraped or real-world page,
 * where no author-declared ground truth exists — "correct" would be
 * unmeasurable under this definition on such a page, and must be redefined
 * or explicitly marked unmeasurable rather than quietly backed by
 * "the click did not throw", if this corpus is ever extended that way.
 * ---------------------------------------------------------------------------
 */

const DEFAULT_CORPUS_DIR = path.join(__dirname, "..", "..", "..", "tests", "fixtures", "benchmark");
const GROUND_TRUTH_ATTR = "data-benchmark-ground-truth-id";
const DEFAULT_SALT = "falcon-healing-benchmark-fixed-salt-v1";

// BENCH-1 §1: the complete, closed set of fixture families. A category not
// in this list is a manifest authoring error (typo, or a category the
// benchmark protocol has not yet defined a denominator rule for) — rejected
// at load time rather than silently aggregated as "unknown".
const ALLOWED_CATEGORIES = Object.freeze([
  "benign changes",
  "class/id change",
  "restructure",
  "hidden",
  "disabled",
  "wrong target",
  "near tie",
  "hostile markup",
  "role/action contradiction",
  "removal",
  "wrong destination",
]);

// BENCH-1 §4.1: a manifest fixture missing any of these is a hard abort, not
// a silently-defaulted field — a benchmark that quietly fills in a default
// for a missing `mustRefuse`/`expectedOutcome` could misreport a case.
const REQUIRED_FIXTURE_FIELDS = Object.freeze([
  "id",
  "mutationClass",
  "category",
  "action",
  "groundTruthId",
  "dir",
  "mustRefuse",
  "expectedOutcome",
]);

// SEC-1 M83-1: a manifest above this size is refused before it is even
// parsed — this bounds the work done on an attacker- or mistake-supplied
// corpus directory.
const MAX_MANIFEST_BYTES = 1024 * 1024;

const VALID_OUTCOMES = Object.freeze(["no_candidate", "refused", "correct_heal", "false_heal"]);

// T1b (F1): the closed set a fixture's `scenario` must declare. `moved` =
// the original ground-truth control is still present in post.html, just
// relocated/restructured/renamed. `gone-lookalike` = the original control is
// removed or hidden and a visually/semantically similar decoy is present
// instead. `other` covers a fixture that is neither (e.g. a true removal
// with no decoy at all) and is never merged into the two headline buckets.
// A fixture with no `scenario` field defaults to "other" rather than
// aborting, so older/synthetic manifests built before this field existed
// (e.g. the ones hand-built in test helpers) keep loading; an EXPLICIT but
// unrecognised value still aborts (AC-1b.1).
const SCENARIO_VALUES = Object.freeze(["moved", "gone-lookalike", "other"]);

function _percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0;
  const idx = Math.min(sortedValues.length - 1, Math.ceil((p / 100) * sortedValues.length) - 1);
  return sortedValues[Math.max(0, idx)];
}

function _mean(values) {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/**
 * Load and validate the fixture manifest. Throws on any structural problem
 * (missing fixture directory, missing pre/post HTML, duplicate id) rather
 * than silently skipping a broken fixture — a benchmark that quietly drops
 * a fixture would under-report N without anyone noticing.
 */
async function loadCorpus(corpusDir = DEFAULT_CORPUS_DIR) {
  const manifestPath = path.join(corpusDir, "manifest.json");

  // SEC-1 M83-1: size cap checked via stat, before the file is read into
  // memory or parsed.
  const manifestStat = await fs.stat(manifestPath);
  if (manifestStat.size > MAX_MANIFEST_BYTES) {
    throw new Error(
      `HealingBenchmark: manifest at ${manifestPath} is ${manifestStat.size} bytes, exceeding the ${MAX_MANIFEST_BYTES}-byte cap`
    );
  }

  const raw = await fs.readFile(manifestPath, "utf8");
  const manifest = JSON.parse(raw);
  if (!manifest || manifest.schemaVersion !== 1) {
    throw new Error(`HealingBenchmark: manifest at ${manifestPath} must declare schemaVersion 1`);
  }
  if (!Array.isArray(manifest.fixtures) || manifest.fixtures.length === 0) {
    throw new Error(`HealingBenchmark: manifest at ${manifestPath} has no fixtures`);
  }

  const seenIds = new Set();
  const fixtures = [];
  for (const entry of manifest.fixtures) {
    if (!entry || typeof entry !== "object") {
      throw new Error("HealingBenchmark: a manifest fixture entry is not an object");
    }
    for (const field of REQUIRED_FIXTURE_FIELDS) {
      if (!Object.hasOwn(entry, field) || entry[field] === null || entry[field] === undefined) {
        throw new Error(`HealingBenchmark: fixture "${entry.id || "(no id)"}" is missing required field "${field}"`);
      }
    }
    if (typeof entry.id !== "string" || entry.id.length === 0) {
      throw new Error("HealingBenchmark: a manifest fixture is missing a valid `id`");
    }
    if (seenIds.has(entry.id)) {
      throw new Error(`HealingBenchmark: duplicate fixture id "${entry.id}" in manifest`);
    }
    seenIds.add(entry.id);

    if (typeof entry.mustRefuse !== "boolean") {
      throw new Error(`HealingBenchmark: fixture "${entry.id}" has a non-boolean \`mustRefuse\``);
    }
    if (typeof entry.expectedOutcome !== "string" || !VALID_OUTCOMES.includes(entry.expectedOutcome)) {
      throw new Error(`HealingBenchmark: fixture "${entry.id}" has an invalid \`expectedOutcome\` "${entry.expectedOutcome}"`);
    }
    if (!ALLOWED_CATEGORIES.includes(entry.category)) {
      throw new Error(`HealingBenchmark: fixture "${entry.id}" has an unknown category "${entry.category}"`);
    }

    // T1b (F1) AC-1b.1: an explicit scenario value outside the closed set is
    // a hard abort — never silently aggregated as "other". Absent entirely,
    // it defaults to "other" (see SCENARIO_VALUES comment above).
    const scenario = entry.scenario === undefined ? "other" : entry.scenario;
    if (!SCENARIO_VALUES.includes(scenario)) {
      throw new Error(`HealingBenchmark: fixture "${entry.id}" has an unknown scenario "${entry.scenario}"`);
    }

    const dir = path.join(corpusDir, entry.dir);
    const prePath = path.join(dir, "pre.html");
    const postPath = path.join(dir, "post.html");
    const [preHtml, postHtml] = await Promise.all([
      fs.readFile(prePath, "utf8"),
      fs.readFile(postPath, "utf8"),
    ]);

    const groundTruthSelector = `[${GROUND_TRUTH_ATTR}="${entry.groundTruthId}"]`;
    if (!preHtml.includes(entry.groundTruthId) || !postHtml.includes(entry.groundTruthId)) {
      throw new Error(
        `HealingBenchmark: fixture "${entry.id}" must carry ${GROUND_TRUTH_ATTR}="${entry.groundTruthId}" in BOTH pre.html and post.html`
      );
    }

    fixtures.push({
      id: entry.id,
      mutationClass: entry.mutationClass,
      category: entry.category,
      scenario,
      action: entry.action,
      expectedSelectValue: entry.expectedSelectValue,
      expectedOutcome: entry.expectedOutcome,
      groundTruthId: entry.groundTruthId,
      groundTruthSelector,
      mustRefuse: entry.mustRefuse === true,
      description: typeof entry.description === "string" ? entry.description : "",
      preHtml,
      postHtml,
    });
  }

  // Deterministic order: fixture id, ascending. Never manifest file order
  // (which could change without affecting content) and never discovery
  // order from the filesystem (which is not guaranteed stable across
  // platforms) — this is what makes the per-case log order reproducible.
  fixtures.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { manifestPath, fixtures };
}

/**
 * Capture the stored (pre-mutation) signature for one fixture's ground-truth
 * element, via the SAME `ElementFactsCollector.collectOne` path the runtime
 * healing chain uses for Tier 1/Tier 2 evidence capture — this benchmark
 * does not maintain a second DOM-reading code path.
 */
async function _captureStoredSignature(page, fixture, salt) {
  await page.setContent(fixture.preHtml, { waitUntil: "load" });
  const facts = await ElementFactsCollector.collectOne(page, fixture.groundTruthSelector);
  if (!facts) {
    throw new Error(`HealingBenchmark: fixture "${fixture.id}" ground-truth element not found in pre.html`);
  }
  return ElementSignature.capture(
    {
      tagName: facts.tagName,
      role: facts.role,
      accessibleName: facts.accessibleName,
      attributes: facts.attributes,
      structuralPath: facts.structuralPath,
      ownText: facts.ownText,
      boundingBoxBucket: facts.boundingBoxBucket,
    },
    { salt }
  );
}

/** Hash every raw live candidate fact into the `{selector, signature, ...}` shape CandidateMatcher expects — mirrors AIHealer._tryLocatorMemory's own wiring exactly. */
function _toLiveCandidates(facts, salt) {
  return facts.map((f) => ({
    selector: f.selector,
    signature: ElementSignature.capture(
      {
        tagName: f.tagName,
        role: f.role,
        accessibleName: f.accessibleName,
        attributes: f.attributes,
        structuralPath: f.structuralPath,
        ownText: f.ownText,
        boundingBoxBucket: f.boundingBoxBucket,
      },
      { salt }
    ),
    state: f.state,
    contentEditable: f.contentEditable,
    selectOptionAbsent: f.selectOptionAbsent,
  }));
}

/**
 * Classify one fixture's result into the four-way partition. `rawCandidateCount`
 * is checked BEFORE `matcherResult.status` — see the header comment's
 * explanation of why those are not interchangeable.
 */
function classifyOutcome(rawCandidateCount, matcherResult) {
  if (rawCandidateCount === 0) return { outcome: "no_candidate", reason: null };
  if (matcherResult.status === "accepted") return { outcome: "accepted", reason: null };
  // status is "refused" (has a reason) or "no_candidate" (all raw candidates
  // were gated out for a non-action-incompatible reason, so evaluate() had
  // nothing left to score) — both are a benchmark-level refusal because at
  // least one raw candidate existed.
  const reason = matcherResult.reason || (matcherResult.status === "no_candidate" ? "all_candidates_gated" : "unknown");
  return { outcome: "refused", reason };
}

/**
 * Resolve whether an ACCEPTED winner selector is the fixture's true
 * ground-truth node, by DOM identity via `page.locator` + the fixture's own
 * author-declared `data-benchmark-ground-truth-id` — never by whether an
 * action against it would succeed.
 */
async function _resolvesToGroundTruth(page, winnerSelector, fixture) {
  let locator;
  try {
    locator = page.locator(winnerSelector);
  } catch {
    return false;
  }
  let count;
  try {
    count = await locator.count();
  } catch {
    return false;
  }
  if (count !== 1) return false;
  let actualId;
  try {
    actualId = await locator.getAttribute(GROUND_TRUTH_ATTR);
  } catch {
    return false;
  }
  return actualId === fixture.groundTruthId;
}

/**
 * Run exactly one fixture end to end: capture stored evidence from
 * `pre.html`, collect live candidates from `post.html`, score them, and
 * classify the outcome. Returns one per-case log row.
 */
async function runFixture(page, fixture, { salt = DEFAULT_SALT, config = {} } = {}) {
  const storedSignature = await _captureStoredSignature(page, fixture, salt);

  await page.setContent(fixture.postHtml, { waitUntil: "load" });

  const collectStart = process.hrtime.bigint();
  const facts = await ElementFactsCollector.collect(page, { action: fixture.action, expectedSelectValue: fixture.expectedSelectValue });
  const collectEnd = process.hrtime.bigint();

  const liveCandidates = _toLiveCandidates(facts, salt);

  const scoreStart = process.hrtime.bigint();
  const matcherResult = CandidateMatcher.evaluate({ storedSignature, liveCandidates, action: fixture.action }, config);
  const scoreEnd = process.hrtime.bigint();

  // In-process repeat, same captured inputs, immediately after — a per-case
  // diagnostic signal distinct from (and weaker than) the two-SEPARATE-
  // PROCESS determinism proof the harness's own regression test performs.
  // This only re-runs the pure `evaluate()` call, never a second DOM query,
  // so it cannot by itself catch state leaking through a module-level
  // cache shared across process boundaries.
  const repeatResult = CandidateMatcher.evaluate({ storedSignature, liveCandidates, action: fixture.action }, config);
  const deterministicRepeatAgreement = JSON.stringify(matcherResult) === JSON.stringify(repeatResult);

  const { outcome: gateOutcome, reason } = classifyOutcome(facts.length, matcherResult);
  let refusalReason = reason;
  let resolvedSelector = null;
  let actionSucceeded = false;

  let outcome = gateOutcome;
  let isCorrect = null;
  if (gateOutcome === "accepted") {
    const winnerFacts = facts.find((f) => f.selector === matcherResult.winner.selector);
    const built = SelectorBuilder.build({ ...winnerFacts, accessibleNameApprox: winnerFacts && winnerFacts.accessibleName });
    if (built.status !== "built") {
      outcome = "refused";
      refusalReason = built.reason || "selector_build_failed";
    } else if (await page.locator(built.selector).count() !== 1) {
      outcome = "refused";
      refusalReason = "non_unique_live_selector";
    } else {
      resolvedSelector = built.selector;
      isCorrect = await _resolvesToGroundTruth(page, resolvedSelector, fixture);
      try {
        const target = page.locator(resolvedSelector);
        if (fixture.action === "type") await target.fill("benchmark input", { timeout: 1000 });
        else if (fixture.action === "select") await target.selectOption(fixture.expectedSelectValue || "one", { timeout: 1000 });
        else await target.click({ timeout: 1000 });
        actionSucceeded = true;
        outcome = isCorrect ? "correct_heal" : "false_heal";
      } catch {
        outcome = "refused";
        refusalReason = "action_failed";
      }
    }
  }

  const collectMs = Number(collectEnd - collectStart) / 1e6;
  const scoreMs = Number(scoreEnd - scoreStart) / 1e6;

  return {
    id: fixture.id,
    mutationClass: fixture.mutationClass,
    category: fixture.category,
    scenario: fixture.scenario,
    action: fixture.action,
    mustRefuse: fixture.mustRefuse,
    description: fixture.description,
    expectedOutcome: fixture.expectedOutcome,
    expectationMet: fixture.expectedOutcome ? outcome === fixture.expectedOutcome : null,
    resolvedSelector,
    actionSucceeded,
    storedSignature,
    rawCandidateCount: facts.length,
    matcherStatus: matcherResult.status,
    matcherReason: matcherResult.reason || null,
    margin: matcherResult.margin,
    winnerSelector: matcherResult.winner ? matcherResult.winner.selector : null,
    // Full per-dimension contribution breakdowns (P14-23 round 3 addendum):
    // persisted so the published artifact alone is sufficient evidence for
    // the phase's full-output determinism claim (rankings AND explanations
    // identical, not just the accept/refuse verdict) — without this, that
    // property could only be verified by re-running CandidateMatcher
    // directly against the same inputs, outside the artifact itself.
    winnerContributions: matcherResult.winner ? matcherResult.winner.contributions : null,
    runnerUpContributions: matcherResult.runnerUp ? matcherResult.runnerUp.contributions : null,
    alternativesConsidered: matcherResult.alternativesConsidered,
    outcome,
    refusalReason: outcome === "refused" ? refusalReason : null,
    collectMs,
    scoreMs,
    totalMs: collectMs + scoreMs,
    deterministicRepeatAgreement,
  };
}

/**
 * Build a synthetic ~5,000-node / 200-interactive-element DOM in-browser and
 * measure collection + scoring time against it. This is a MEASUREMENT, not
 * an assertion — EP-3/EP-5 state only a hypothesis ("well under 500ms") that
 * this function exists to check empirically; it reports the real number
 * either way, including if it exceeds the hypothesis.
 */
async function measureLargeDomPerformance(page, { salt = DEFAULT_SALT, config = {}, totalNodes = 5000, interactiveElements = 200 } = {}) {
  await page.setContent("<!doctype html><html><body><div id=\"root\"></div></body></html>", { waitUntil: "load" });
  await page.evaluate(
    ({ totalNodes: total, interactiveElements: interactive }) => {
      const root = document.getElementById("root");
      const frag = document.createDocumentFragment();
      let placed = 0;
      for (let i = 0; i < total; i++) {
        let el;
        if (placed < interactive && i % Math.floor(total / interactive) === 0) {
          el = document.createElement("button");
          el.setAttribute("data-testid", "perf-btn-" + placed);
          el.textContent = "Action " + placed;
          placed++;
        } else {
          el = document.createElement("div");
          el.className = "filler-node-" + (i % 7);
          el.textContent = "node " + i;
        }
        frag.appendChild(el);
      }
      root.appendChild(frag);
    },
    { totalNodes, interactiveElements }
  );

  const groundTruthFacts = await ElementFactsCollector.collectOne(page, '[data-testid="perf-btn-0"]');
  const storedSignature = ElementSignature.capture(
    {
      tagName: groundTruthFacts.tagName,
      role: groundTruthFacts.role,
      accessibleName: groundTruthFacts.accessibleName,
      attributes: groundTruthFacts.attributes,
      structuralPath: groundTruthFacts.structuralPath,
      ownText: groundTruthFacts.ownText,
      boundingBoxBucket: groundTruthFacts.boundingBoxBucket,
    },
    { salt }
  );

  const collectStart = process.hrtime.bigint();
  const facts = await ElementFactsCollector.collect(page, { action: "click" });
  const collectEnd = process.hrtime.bigint();

  const liveCandidates = _toLiveCandidates(facts, salt);

  const scoreStart = process.hrtime.bigint();
  CandidateMatcher.evaluate({ storedSignature, liveCandidates, action: "click" }, config);
  const scoreEnd = process.hrtime.bigint();

  const collectMs = Number(collectEnd - collectStart) / 1e6;
  const scoreMs = Number(scoreEnd - scoreStart) / 1e6;

  return {
    totalNodes,
    interactiveElements,
    rawCandidateCount: facts.length,
    collectMs,
    scoreMs,
    totalMs: collectMs + scoreMs,
  };
}

/**
 * Run the full published corpus once and return the aggregate report. Each
 * fixture gets its own fresh browser page (new `context`/`page` per
 * fixture) so nothing about one fixture's DOM, console state, or timers can
 * leak into the next one's measurement.
 */
async function runBenchmark({ corpusDir = DEFAULT_CORPUS_DIR, salt = DEFAULT_SALT, config = {}, headless = true, measurePerformance = true } = {}) {
  const { fixtures } = await loadCorpus(corpusDir);
  const browser = await chromium.launch({ headless });
  const browserVersion = browser.version();
  const perCase = [];
  try {
    for (const fixture of fixtures) {
      const context = await browser.newContext();
      const page = await context.newPage();
      try {
        const row = await runFixture(page, fixture, { salt, config });
        perCase.push(row);
      } finally {
        await context.close();
      }
    }

    let performance = null;
    if (measurePerformance) {
      const perfContext = await browser.newContext();
      const perfPage = await perfContext.newPage();
      try {
        performance = await measureLargeDomPerformance(perfPage, { salt, config });
      } finally {
        await perfContext.close();
      }
    }

    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "falcon-benchmark-"));
    let storageBytes;
    try {
      const memoryPath = path.join(directory, "memory.json");
      const memory = new LocatorMemory({ memoryPath, env: { FALCON_LOCATOR_SALT: salt } });
      for (const row of perCase) {
        const { identity } = LocatorIdentity.buildIdentity({ url: `https://benchmark.invalid/${row.id}`, action: row.action, originalSelector: `[${GROUND_TRUTH_ATTR}="${row.id}"]`, env: {} });
        memory.recordEvidence(identity, row.storedSignature);
      }
      await memory._queue;
      if (memory.hasUnpersistedWriteFailure()) throw new Error("benchmark evidence snapshot failed to persist");
      storageBytes = (await fs.stat(memoryPath)).size;
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
    return _buildReport({ fixtures, perCase, salt, performance, storageBytes, browserVersion, corpusDir });
  } finally {
    await browser.close();
  }
}

function _buildReport({ fixtures, perCase, salt, performance, storageBytes, browserVersion, corpusDir }) {
  const N = perCase.length;
  const counts = { no_candidate: 0, refused: 0, correct_heal: 0, false_heal: 0 };
  for (const row of perCase) counts[row.outcome] += 1;

  const partitionSum = counts.no_candidate + counts.refused + counts.correct_heal + counts.false_heal;

  const totalTimes = perCase.map((r) => r.totalMs).sort((a, b) => a - b);
  const deterministicAgreementCount = perCase.filter((r) => r.deterministicRepeatAgreement).length;


  const rates = {};
  for (const key of Object.keys(counts)) {
    rates[key] = N > 0 ? counts[key] / N : 0;
  }

  return {
    generatedAt: new Date().toISOString(),
    salt,
    N,
    perCase,
    counts,
    rates,
    partitionSum,
    partitionValid: partitionSum === N,
    tier3FallbackCount: counts.no_candidate + counts.refused,
    timing: {
      meanMatchTimeMs: _mean(totalTimes),
      p95MatchTimeMs: _percentile(totalTimes, 95),
    },
    storageBytes,
    storageMeasurement: "actual LocatorMemory file bytes for captured scoped evidence; no proposal/decision history",
    executionPath: "collector → matcher → selector builder → live uniqueness → browser action → ground-truth identity",
    deterministicRepeatAgreement: {
      agreedCount: deterministicAgreementCount,
      total: N,
      rate: N > 0 ? deterministicAgreementCount / N : 0,
    },
    largeDomPerformance: performance,
    browserVersion,
  };
}

/**
 * computeMetrics — BENCH-1 §3 metric definitions, as a pure function over
 * one run's per-case rows and the loaded fixture list. Every rate is
 * returned as `{ num, den, rate }` with `rate: null` (never a divide, per
 * BENCH-1 guard 5) when `den === 0`. Also returns the outcome-partition
 * reconciliation (BENCH-1 guard 4) and per-category counts, so a caller
 * never has to re-derive these from `perCase` by hand.
 */
function computeMetrics(perCase, fixtures) {
  const N = perCase.length;
  const counts = { no_candidate: 0, refused: 0, correct_heal: 0, false_heal: 0 };
  for (const row of perCase) {
    if (!VALID_OUTCOMES.includes(row.outcome)) {
      throw new Error(`computeMetrics: unknown outcome label "${row.outcome}" for case "${row.id}"`);
    }
    counts[row.outcome] += 1;
  }

  const partitionSum = counts.no_candidate + counts.refused + counts.correct_heal + counts.false_heal;
  const partitionValid = partitionSum === N;

  const fixtureById = new Map(fixtures.map((f) => [f.id, f]));
  // Recall's denominator (BENCH-1 §3): cases where mustRefuse is false.
  // Looked up from the fixture manifest, not the per-case row, so a case
  // that never resolved `mustRefuse` on the row itself still reconciles.
  let mustRefuseFalseCount = 0;
  for (const row of perCase) {
    const fixture = fixtureById.get(row.id);
    const mustRefuse = fixture ? fixture.mustRefuse : row.mustRefuse;
    if (mustRefuse === false) mustRefuseFalseCount += 1;
  }

  let failureCount = 0;
  for (const row of perCase) {
    const fixture = fixtureById.get(row.id);
    const expected = fixture ? fixture.expectedOutcome : row.expectedOutcome;
    if (expected && row.outcome !== expected) failureCount += 1;
  }

  const ratio = (num, den) => ({ num, den, rate: den > 0 ? num / den : null });

  // T1b (F1): Wilson 95% score interval, never a plain normal-approximation
  // interval — well-behaved at the small n a per-scenario bucket can have,
  // including n as low as a handful of fixtures. Returns null when den is 0
  // (nothing to bound) rather than dividing by zero.
  const wilson95 = (num, den) => {
    if (den <= 0) return null;
    const z = 1.959963984540054; // 95% two-sided
    const phat = num / den;
    const z2 = z * z;
    const denom = 1 + z2 / den;
    const center = (phat + z2 / (2 * den)) / denom;
    const margin = (z / denom) * Math.sqrt((phat * (1 - phat)) / den + z2 / (4 * den * den));
    return { low: Math.max(0, center - margin), high: Math.min(1, center + margin) };
  };

  const perCategory = {};
  const categories = [...new Set(fixtures.map((f) => f.category))].sort();
  for (const category of categories) {
    const categoryIds = new Set(fixtures.filter((f) => f.category === category).map((f) => f.id));
    const categoryCounts = { no_candidate: 0, refused: 0, correct_heal: 0, false_heal: 0 };
    let categoryN = 0;
    for (const row of perCase) {
      if (!categoryIds.has(row.id)) continue;
      categoryCounts[row.outcome] += 1;
      categoryN += 1;
    }
    perCategory[category] = { n: categoryN, counts: categoryCounts };
  }

  // T1b (F1): the two-number scenario partition — `moved` (recovery rate =
  // correct_heal/n within fixtures whose original control is still present,
  // just relocated) and `gone-lookalike` (false-pass rate =
  // false_heal/n within fixtures whose original control is removed/hidden
  // and a decoy is present). This benchmark module only drives Tier 2.5
  // (CandidateMatcher); it never clicks through Tier 1, so the
  // gone-lookalike rate here is scoped to Tier 2.5 only — Tier 1's own
  // look-alike check is measured separately (see
  // tests/regression/removed-control-decoy.check.cjs). Any bucket with
  // n < 30 is indicative only, never reported as a settled rate.
  let movedN = 0;
  let movedCorrect = 0;
  let goneLookalikeN = 0;
  let goneLookalikeFalseHeal = 0;
  for (const row of perCase) {
    const fixture = fixtureById.get(row.id);
    const scenario = fixture ? fixture.scenario : row.scenario;
    if (scenario === "moved") {
      // Cases that must be refused by design are not recovery attempts;
      // counting them would understate recall (see review 2026-12-21).
      if (fixture && fixture.mustRefuse) continue;
      movedN += 1;
      if (row.outcome === "correct_heal") movedCorrect += 1;
    } else if (scenario === "gone-lookalike") {
      goneLookalikeN += 1;
      if (row.outcome === "false_heal") goneLookalikeFalseHeal += 1;
    }
  }

  const byScenario = {
    moved: {
      n: movedN,
      ...ratio(movedCorrect, movedN),
      ci95: wilson95(movedCorrect, movedN),
      indicative: movedN < 30,
      label: "recovery rate (correct_heal / healable moved cases; must-refuse cases excluded)",
    },
    goneLookalike: {
      n: goneLookalikeN,
      ...ratio(goneLookalikeFalseHeal, goneLookalikeN),
      ci95: wilson95(goneLookalikeFalseHeal, goneLookalikeN),
      indicative: goneLookalikeN < 30,
      label: "false-pass rate (false_heal / n), Tier 2.5 (CandidateMatcher) only — does not include Tier 1 click-through",
    },
  };

  return {
    precision: ratio(counts.correct_heal, counts.correct_heal + counts.false_heal),
    recall: ratio(counts.correct_heal, mustRefuseFalseCount),
    wrongActionRate: ratio(counts.false_heal, N),
    refusalRate: ratio(counts.refused, N),
    failureRate: ratio(failureCount, N),
    perCategory,
    byScenario,
    partition: { n: N, counts, sum: partitionSum, valid: partitionValid },
  };
}

/** sha256 over the manifest file and every fixture's pre/post HTML, hashed
 * in deterministic ascending-id order — a single digest that changes if
 * and only if the corpus content changes (never affected by file-system
 * discovery order, mtimes, or the manifest's own key order). */
async function computeCorpusDigest(corpusDir, fixtures) {
  const manifestRaw = await fs.readFile(path.join(corpusDir, "manifest.json"), "utf8");
  const hash = crypto.createHash("sha256");
  hash.update(manifestRaw);
  const sorted = [...fixtures].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const fixture of sorted) {
    hash.update(fixture.id);
    hash.update(fixture.preHtml);
    hash.update(fixture.postHtml);
  }
  return hash.digest("hex");
}

/** Recursively sort object keys (arrays keep their element order) so two
 * equivalent objects always serialize byte-identically, independent of
 * property insertion order. */
function _sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(_sortKeysDeep);
  if (value && typeof value === "object") {
    const sortedKeys = Object.keys(value).sort();
    const out = {};
    for (const key of sortedKeys) out[key] = _sortKeysDeep(value[key]);
    return out;
  }
  return value;
}

function stableStringify(value) {
  return JSON.stringify(_sortKeysDeep(value), null, 2);
}

/**
 * Build the deterministic `--metrics-out` artifact: no timestamps, no
 * timing numbers, stable key order. Contains only what is needed to
 * reproduce/audit the published metrics — the corpus digest, the exact
 * environment (Playwright/browser/Node versions), the matcher thresholds
 * actually in effect, the computed metrics, and a compact per-case log.
 */
async function buildMetricsArtifact({ corpusDir, fixtures, perCase, browserVersion, config = {} }) {
  const corpusDigest = await computeCorpusDigest(corpusDir, fixtures);
  const metrics = computeMetrics(perCase, fixtures);
  const playwrightVersion = require("playwright/package.json").version;
  const matcherConfig = { ...CandidateMatcher.DEFAULTS, ...config };

  const fixtureById = new Map(fixtures.map((f) => [f.id, f]));
  const perCaseLog = [...perCase]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((row) => {
      const fixture = fixtureById.get(row.id);
      return {
        id: row.id,
        category: fixture ? fixture.category : row.category,
        scenario: fixture ? fixture.scenario : row.scenario,
        expectedOutcome: fixture ? fixture.expectedOutcome : row.expectedOutcome,
        actualOutcome: row.outcome,
      };
    });

  return {
    corpusDigest,
    playwrightVersion,
    browserVersion,
    nodeMajor: Number(process.versions.node.split(".")[0]),
    matcherConfig,
    metrics,
    perCase: perCaseLog,
  };
}

class MetricsOutError extends Error {}

/**
 * Resolve `--metrics-out` to a path that is safe to write: a `.json` file inside `rootRaw`
 * (default: the current directory), reached through no symlink and with no `..` escape.
 * The returned path has a real directory as its parent, checked now and again just before
 * the write (see `writeMetricsOut`).
 */
async function resolveMetricsOut(raw, rootRaw) {
  const fail = (why) => new MetricsOutError(`--metrics-out ${why}: ${raw}`);
  const root = await fs.realpath(path.resolve(rootRaw || process.cwd())).catch(() => { throw fail("root does not exist"); });
  if (path.extname(raw) !== ".json") throw fail("must be a .json file");
  const target = path.resolve(root, raw);
  const inside = (p) => { const rel = path.relative(root, p); return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };
  const parent = await fs.realpath(path.dirname(target)).catch(() => null);
  if (parent === null) throw fail("needs an existing parent directory");
  // Judge the real location of the parent, so /var -> /private/var style prefixes are fine and a symlinked directory is not.
  const real = path.join(parent, path.basename(target));
  if (!inside(real)) throw fail(`must be inside ${root}`);
  const st = await fs.lstat(real).catch(() => null);
  if (st && st.isSymbolicLink()) throw fail("is a symlink");
  if (st && !st.isFile()) throw fail("is not a regular file");
  return real;
}

/** Write through a temp file and rename, so a symlink put at the destination after the check is replaced, never followed. */
async function writeMetricsOut(real, text, rootRaw) {
  const again = await resolveMetricsOut(real, rootRaw);
  const tmp = `${again}.${process.pid}.tmp`;
  try {
    await fs.writeFile(tmp, text, { encoding: "utf8", flag: "wx", mode: 0o644 });
    await fs.rename(tmp, again);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw new MetricsOutError(`--metrics-out could not be written (${e.code || "error"}): ${real}`);
  }
}

/**
 * CLI entry point: `node src/core/locator/HealingBenchmark.js [--out <path>] [--corpus <dir>] [--headed]`.
 * Writes the full report (aggregates + per-case log) to a gitignored path
 * under `reports/` by default. Prints a human-readable summary to stdout —
 * this is the one context where a `console.log`-style CLI print is
 * appropriate for this module (mirrors the existing `scripts/**` tools),
 * since `Logger` writes to `reports/execution.log`, not the terminal the
 * operator is reading the benchmark summary from.
 */
async function _main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    // eslint-disable-next-line no-console
    console.log("usage: HealingBenchmark.js [--out <report.json>] [--corpus <dir>] [--headed] [--metrics-out <file.json>] [--metrics-root <dir>]");
    return;
  }
  const getFlag = (name, fallback) => {
    const idx = args.indexOf(name);
    return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback;
  };
  const outPath = getFlag("--out", path.join(process.cwd(), "reports", "healing_benchmark.json"));
  const corpusDir = getFlag("--corpus", DEFAULT_CORPUS_DIR);
  const headless = !args.includes("--headed");
  // Additive, opt-in only: `--providers=mock` appends the AC11 provider
  // dimension (protocol rows only, never a healing-quality claim) to the
  // written artifact. Default behavior (no flag) is unchanged.
  const providersFlag = getFlag("--providers", null);
  const metricsOutPath = getFlag("--metrics-out", null);
  const metricsRoot = getFlag("--metrics-root", null);
  let metricsTarget = null;
  if (metricsOutPath) metricsTarget = await resolveMetricsOut(metricsOutPath, metricsRoot);

  Logger.info(`HealingBenchmark: running corpus at ${corpusDir}`);
  const report = await runBenchmark({ corpusDir, headless });

  if (providersFlag === "mock") {
    const mockRows = await runProviderProtocolRows({ providers: ["openai-compatible"], corpusSample: 5 });
    report.providerDimension = buildProviderDimension({ report, mockRows });
    // eslint-disable-next-line no-console
    console.log(`\nProvider dimension (${CLAIM_SCOPE}):`);
    // eslint-disable-next-line no-console
    console.log(formatProviderDimensionText(report.providerDimension));
  }

  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, JSON.stringify(report, null, 2), "utf8");

  if (metricsOutPath) {
    const { fixtures } = await loadCorpus(corpusDir);
    const artifact = await buildMetricsArtifact({
      corpusDir,
      fixtures,
      perCase: report.perCase,
      browserVersion: report.browserVersion,
    });
    // The gone-lookalike bucket lives in the removed-control corpus. Fold it
    // into byScenario only; the partition above stays the 29-case run.
    if (path.resolve(corpusDir) === path.resolve(DEFAULT_CORPUS_DIR) && artifact.metrics) {
      const rcDir = path.join(path.dirname(DEFAULT_CORPUS_DIR), "benchmark-removed-control");
      const rcReport = await runBenchmark({ corpusDir: rcDir, headless, measurePerformance: false });
      const { fixtures: rcFixtures } = await loadCorpus(rcDir);
      const combined = computeMetrics([...report.perCase, ...rcReport.perCase], [...fixtures, ...rcFixtures]);
      artifact.metrics.byScenario = combined.byScenario;
      artifact.combinedCorpusNote = "byScenario folds in tests/fixtures/benchmark-removed-control; all other metrics are the main corpus only.";
    }
    await writeMetricsOut(metricsTarget, stableStringify(artifact), metricsRoot);
    // eslint-disable-next-line no-console
    console.log(`Deterministic metrics artifact written to ${metricsTarget}`);
    Logger.info(`HealingBenchmark: wrote metrics artifact to ${metricsTarget}`);
  }

  // eslint-disable-next-line no-console
  console.log(`\nHealingBenchmark: N=${report.N}  partitionValid=${report.partitionValid}`);
  // eslint-disable-next-line no-console
  console.log(
    `  no_candidate=${report.counts.no_candidate} (${(report.rates.no_candidate * 100).toFixed(1)}%)  `
    + `refused=${report.counts.refused} (${(report.rates.refused * 100).toFixed(1)}%)  `
    + `correct_heal=${report.counts.correct_heal} (${(report.rates.correct_heal * 100).toFixed(1)}%)  `
    + `false_heal=${report.counts.false_heal} (${(report.rates.false_heal * 100).toFixed(1)}%)`
  );
  // eslint-disable-next-line no-console
  console.log(`  tier3FallbackCount=${report.tier3FallbackCount}`);
  // eslint-disable-next-line no-console
  console.log(`  mean match time=${report.timing.meanMatchTimeMs.toFixed(3)}ms  p95=${report.timing.p95MatchTimeMs.toFixed(3)}ms`);
  if (report.largeDomPerformance) {
    // eslint-disable-next-line no-console
    console.log(
      `  large-DOM perf: ${report.largeDomPerformance.totalNodes} nodes / `
      + `${report.largeDomPerformance.interactiveElements} interactive -> `
      + `${report.largeDomPerformance.totalMs.toFixed(3)}ms (collect=${report.largeDomPerformance.collectMs.toFixed(3)}ms, `
      + `score=${report.largeDomPerformance.scoreMs.toFixed(3)}ms)`
    );
  }
  // eslint-disable-next-line no-console
  console.log(`  deterministic repeat agreement=${report.deterministicRepeatAgreement.agreedCount}/${report.deterministicRepeatAgreement.total}`);
  // eslint-disable-next-line no-console
  console.log(`  storageBytes=${report.storageBytes}`);
  // eslint-disable-next-line no-console
  console.log(`\nPer-case log:`);
  for (const row of report.perCase) {
    // eslint-disable-next-line no-console
    console.log(
      `  [${row.outcome.padEnd(13)}] ${row.id} (${row.mutationClass}, action=${row.action}) `
      + `raw=${row.rawCandidateCount} status=${row.matcherStatus}${row.matcherReason ? "/" + row.matcherReason : ""} `
      + `margin=${row.margin}`
    );
  }
  // eslint-disable-next-line no-console
  console.log(`\nFull report written to ${outPath}`);

  Logger.info(`HealingBenchmark: wrote report to ${outPath}`);
  await Logger.flush();
}

if (require.main === module) {
  _main().catch((err) => {
    // A bad --metrics-out is an operator mistake: one line, no stack trace, no second log line.
    if (!(err instanceof MetricsOutError)) Logger.error(`HealingBenchmark: run failed - ${err.message}`);
    // eslint-disable-next-line no-console
    console.error(err instanceof MetricsOutError ? err.message : err);
    process.exitCode = err instanceof MetricsOutError ? 2 : 1;
  });
}

module.exports = {
  resolveMetricsOut,
  MetricsOutError,
  DEFAULT_CORPUS_DIR,
  GROUND_TRUTH_ATTR,
  DEFAULT_SALT,
  ALLOWED_CATEGORIES,
  SCENARIO_VALUES,
  VALID_OUTCOMES,
  MAX_MANIFEST_BYTES,
  loadCorpus,
  runFixture,
  runBenchmark,
  measureLargeDomPerformance,
  classifyOutcome,
  computeMetrics,
  computeCorpusDigest,
  buildMetricsArtifact,
  stableStringify,
};

/* -----------------------------------------------------------------------
 * P17-AC11 additive extension: a provider dimension on top of the existing
 * no-key Tier 2.5 report. Nothing above this point is modified — the
 * no-key numbers this benchmark already produces are untouched. These
 * additions are strictly ADDITIVE and MUST stay structurally isolated from
 * the runtime healing path and from src/core/llm at module load time: the
 * `require("../llm/...")` call below lives INSIDE runProviderProtocolRows,
 * not at the top of this file, specifically so that simply requiring
 * HealingBenchmark.js never pulls in the provider registry.
 * ----------------------------------------------------------------------- */

const CLAIM_SCOPE = "protocol compatibility only, not healing quality";

/**
 * Build the provider dimension for a report: one `no-key` row (the
 * existing Tier 2.5 numbers, byte-for-byte what `_buildReport` already
 * produced) plus zero or more `provider:<id>@mock` protocol rows. The
 * healing-quality rates are ALWAYS taken from the no-key row alone —
 * passing mock rows never changes `qualityRates`.
 */
function buildProviderDimension({ report, mockRows = [] } = {}) {
  const noKeyRow = {
    provider: "no-key",
    N: report.N,
    rates: { ...report.rates },
    counts: { ...report.counts },
  };
  const rows = [noKeyRow];
  for (const r of mockRows) {
    rows.push({
      provider: `provider:${r.id}@mock`,
      claimScope: CLAIM_SCOPE,
      protocol: {
        attempted: r.attempted,
        requestAccepted: r.requestAccepted,
        replyParsed: r.replyParsed,
        indexInRange: r.indexInRange,
        hits: typeof r.hits === "number" ? r.hits : null,
      },
      error: r.error || null,
      modelLabel: r.modelLabel || null,
      deployment: r.deployment || null,
      runDate: r.runDate || null,
    });
  }
  return {
    rows,
    qualityRates: { ...report.rates },
    qualitySource: "no-key",
  };
}

/** Render the provider dimension as plain text (CLI/Markdown). Never emits comparative/superiority wording. */
function formatProviderDimensionText(dimension) {
  const lines = [];
  for (const row of dimension.rows) {
    if (row.provider === "no-key") {
      lines.push(
        `no-key (N=${row.N}): correct_heal=${(row.rates.correct_heal * 100).toFixed(1)}% `
        + `false_heal=${(row.rates.false_heal * 100).toFixed(1)}% refused=${(row.rates.refused * 100).toFixed(1)}% `
        + `no_candidate=${(row.rates.no_candidate * 100).toFixed(1)}%`
      );
    } else {
      lines.push(
        `${row.provider} [claimScope: ${row.claimScope}]: `
        + `requestAccepted=${row.protocol.requestAccepted}/${row.protocol.attempted} `
        + `replyParsed=${row.protocol.replyParsed}/${row.protocol.attempted} `
        + `indexInRange=${row.protocol.indexInRange}/${row.protocol.attempted}`
        + `${row.modelLabel ? ` model=${row.modelLabel}` : ""}`
        + `${row.deployment ? ` deployment=${row.deployment}` : ""}`
        + `${row.runDate ? ` runDate=${row.runDate}` : ""}`
      );
    }
  }
  return lines.join("\n");
}

/**
 * Drive real provider objects from src/core/llm against LOCAL loopback mock
 * HTTP servers created here (no real network, no real keys). Records ONLY
 * protocol outcomes (request accepted, reply parsed, index in range) —
 * never a healing-quality judgement. Provider modules are required lazily,
 * inside this function only, so `require("./HealingBenchmark")` alone
 * never loads src/core/llm.
 */
async function runProviderProtocolRows({ providers = ["openai-compatible"], corpusSample = 5, forceConfigError = false } = {}) {
  const http = require("node:http");
  const dns = require("node:dns");
  const https = require("node:https");
  const OpenAICompatibleProvider = require("../llm/providers/OpenAICompatibleProvider");

  const rows = [];
  for (const providerId of providers) {
    if (providerId !== "openai-compatible") {
      throw new Error(`runProviderProtocolRows: unsupported mock provider id "${providerId}"`);
    }

    let requestAccepted = 0;
    let replyParsed = 0;
    let indexInRange = 0;
    let hits = 0;
    const attempted = corpusSample;
    const errors = [];

    const server = http.createServer((req, res) => {
      hits += 1;
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          id: "mock-completion",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "3" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
        }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    try {
      // Resolved-config shape (camelCase), the same shape the provider
      // contract/isolation suites use — NOT the raw FALCON_LLM_* strings.
      // deps.baseUrl + deps.policyOpts stand in for the operator-configured
      // endpoint/allow-lists, same pattern as p17-provider-contract.check.cjs.
      const config = {
        provider: "openai-compatible",
        model: "mock-model",
        apiKey: "mock-key",
        endpoint: forceConfigError ? null : baseUrl,
        allowCustomEndpoint: !forceConfigError,
        allowHttpLoopback: true,
        timeoutMs: 5000,
        maxAttempts: 1,
        runBudget: corpusSample + 1,
        maxResponseBytes: 65536,
        concurrency: 1,
      };
      const deps = {
        baseUrl,
        policyOpts: { allowLoopback: true, allowHttpLoopback: true, extraAllowedPorts: [port] },
        transportDeps: { lookup: dns.lookup, httpRequest: http.request, httpsRequest: https.request },
      };

      const provider = new OpenAICompatibleProvider(config, deps);

      for (let i = 0; i < corpusSample; i++) {
        const gate = typeof provider.canSend === "function" ? provider.canSend() : { ok: true };
        if (!gate.ok) {
          errors.push(gate.errorCode);
          continue;
        }
        const result = await provider.complete({ prompt: `pick candidate index ${i}`, maxOutputTokens: 80, temperature: 0 });
        if (result.ok) {
          requestAccepted += 1;
          const match = /^(\d{1,3})$/.exec(String(result.text).trim());
          if (match) {
            replyParsed += 1;
            const idx = Number(match[1]);
            if (idx >= 0 && idx < 20) indexInRange += 1;
          }
        } else {
          // A config/policy/transport failure is recorded as an explicit
          // error, never silently folded into a protocol-success count.
          errors.push(result.errorCode);
        }
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    const row = { id: providerId, requestAccepted, replyParsed, indexInRange, attempted, hits };
    if (errors.length > 0 && requestAccepted === 0) {
      row.error = errors[0];
      row.errors = errors;
    }
    rows.push(row);
  }
  return rows;
}

module.exports.CLAIM_SCOPE = CLAIM_SCOPE;
module.exports.buildProviderDimension = buildProviderDimension;
module.exports.formatProviderDimensionText = formatProviderDimensionText;
module.exports.runProviderProtocolRows = runProviderProtocolRows;
