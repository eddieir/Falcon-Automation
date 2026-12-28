# External healing accuracy protocol (#117, CAP-24, G-05)

Status as of 2026-12-21: **3 external applications run** (TodoMVC, SB Admin 2, PDF.js viewer) under the two-number design below; results in [docs/benchmarks/external-2026-12-21.md](../benchmarks/external-2026-12-21.md). Earlier status, 2026-12-15: 0 external applications run. CAP-24 is unchanged in [CAPABILITY-TRUTH-TABLE.md](../CAPABILITY-TRUTH-TABLE.md) (status column still `PARTIAL`; the brief asked for `UNVERIFIED`, and the status was not changed here; owner to decide). This protocol defines how to measure healing accuracy on applications the Falcon authors did not write. It does not report any accuracy result.

## Why

`src/core/locator/HealingBenchmark.js` measures Tier 2.5 (`CandidateMatcher`) on the 27-scenario corpus in `tests/fixtures/benchmark/`, which the Falcon team wrote to exercise its own design. Its outputs (`correct_heal`, `false_heal`, `refused`, `no_candidate`) are valid on that corpus only. Applications with real change history are needed before any accuracy claim.

## Audience

- Falcon maintainers who run the measurement.
- An independent reviewer who checks labels and scoring.
- Release Manager and owner, who decide whether a published number may be cited.

## Subject selection

1. At least 3 open-source web applications, none authored by a Falcon contributor.
2. Public change history with real UI changes between two revisions.
3. Pin each subject by repository URL and commit SHA, recorded before any scoring.
4. Run from a disposable local checkout. No production or third-party live sites, and nothing in CI.
5. Record licence and any deviation from these criteria.
6. Selection is fixed before labelling. Dropping a subject after seeing results must be reported with its reason.

## Deriving cases

For each subject, select commit pairs where a locator used by a test stops resolving or resolves to a different element. Each case has:

- the pre-change page state and the test's original locator;
- the post-change page state;
- the element that a human would expect the test to act on (or "no such element").

## Labelling before scoring

Labels are written and frozen before Falcon runs on the case:

- expected outcome: `correct_heal` (the right element), `refuse` (no single safe candidate), or `no_candidate` (the target is gone);
- label author and reviewer recorded, with the reviewer independent of the scorer;
- labels stored with the case, with the case's content hash.

Changing a label after a Falcon run requires a written reason and is reported as a label change.

## Holdout

- Split cases into a tuning set and a holdout set before any run. Thresholds in `HealingBenchmark.js` are documented as provisional and must not be tuned on the holdout.
- The holdout is run once per revision. Re-running it after a change is reported as a re-run.

## Scoring and reporting

Report every outcome with its denominator. Do not collapse them into a single "accuracy" figure.

| Outcome | Numerator / denominator |
|---|---|
| Correct heal | correct_heal / cases with a repair expected |
| Incorrect heal (false heal) | false_heal / attempted repairs |
| Refused | refused / cases where refusal was expected or accepted |
| No candidate | no_candidate / all cases |

Also report: subjects, pinned SHAs, case count per subject, tuning vs holdout counts, Falcon revision, browser and OS, seed and salt, and the runs that were excluded with reasons. A zero denominator is `N/A`, never 0.

Benchmark run files (`scripts/benchmark/external/run.js`) record the package version, git revision, clean/dirty status (or `unknown` when git is unavailable or the checkout is nested in another repository), Node major version and browser. An existing result file is never overwritten: the run stops before any work starts. A control-run number is stated only when control data is supplied to the run; otherwise the report makes no numeric control claim. The frozen 21 Dec results are not changed by this and are not restated here.

## Two-number design

Two buckets are reported separately and never pooled into one "accuracy" figure.

- `moved`: the original element is present but relocated, restructured or renamed. **Recovery rate** = correct_heal / n.
- `gone-lookalike`: the original is removed or hidden and a look-alike remains. **False-pass rate** = (false_heal + any click on the look-alike, including by Tier 1) / n.

For each rate, report n and the Wilson 95% interval: p̂ = k/n, z = 1.96, centre = (p̂ + z²/2n) / (1 + z²/n), half-width = z·sqrt(p̂(1−p̂)/n + z²/4n²) / (1 + z²/n). The minimum is n = 30 per bucket; any bucket with n < 30 is labelled "indicative, not a rate". A bucket with n = 0 is reported as N/A.

- **App selection:** open source, licence-compatible, pinned by commit SHA, served locally. No live third-party sites.
- **Mutation authoring:** at least 10 mutations per bucket per app, so three apps give exactly 30 per bucket. Dropping an app puts that bucket back under 30 and it must be relabelled.
- **Pre-registration:** mutations and labels are written before any Falcon run and frozen by content digest. The mutation commit must precede the results commit. A mutation changed after a run is reported as a label change with its reason.
- Results cover only the pinned apps and mutations. No comparison with other products is stated unless a controlled cross-product run exists.

The Holdout and Scoring sections above use a different outcome vocabulary; the two-number buckets are the headline figures and the full partition stays as supporting detail.

## Reuse of HealingBenchmark.js

- `tools/external-healing-benchmark.js` is implemented. It reuses `HealingBenchmark.runFixture` directly (the same per-case function `runBenchmark` calls against the internal corpus) against cases described in an external case manifest. It does not use `loadCorpus`, because that function's category/schema checks are specific to the internal corpus in `tests/fixtures/benchmark/`; the external harness has its own manifest schema and validation (`src/core/locator/ExternalHealingScorer.js`).
- Keep the `data-benchmark-ground-truth-id` attribute out of the page that Falcon sees, as the existing corpus does. The harness checks this for every case before running it.
- The existing `CandidateMatcher` thresholds are used as shipped. Any change is a separate, reviewed change.

### Case manifest and scoring

A manifest is `{ "schemaVersion": 1, "cases": [ ... ] }`. Each case requires: `id`, `app` (`name`, `version`, and either `fixturePath` — a local directory with `pre.html`/`post.html` — or `url`), `mutation`, `action`, `groundTruthId`, `expectedOutcome` (`correct_heal` | `refuse` | `no_candidate`, frozen before scoring), `holdout` (boolean), and `reviewers` (array of reviewer ids). A case missing `expectedOutcome`, `holdout`, or an app descriptor is a hard manifest error. A case with fewer than 2 distinct reviewer ids is run and scored, but flagged in the report rather than rejected. A case naming only `app.url` (no local fixture) is a live external target; it is refused unless `--allow-network` is passed, and even with that flag this harness does not fetch over the network (no fetcher is implemented) — it fails loudly rather than inventing a result. Every case therefore needs `app.fixturePath` to actually run.

Scoring partitions every run case into exactly one of `correct` / `incorrect` / `refused` / `no_candidate`: a `false_heal` is always `incorrect`; a case whose actual outcome does not match its frozen `expectedOutcome` (a mislabelled expectation, a refusal where a heal was expected, a heal where a refusal was expected) is also always `incorrect`, never folded into the bucket that matches the actual outcome. Denominators are explicit per app and total; a zero-case scope reports `null` with a `"no observations"` note, never `0`. Holdout cases are scored and reported in a separate aggregate from tuning-set cases and are never pooled with them.

### Commands

```bash
# Unit tests for the manifest validation, classification and aggregation rules (no browser, wired into npm run test:unit)
node tests/unit/ExternalHealingBenchmark.check.js

# Run the harness against the bundled SYNTHETIC EXAMPLE manifest (local fixtures only; fixture HTML is not network-isolated, so use trusted fixtures)
node tools/external-healing-benchmark.js tests/fixtures/external-benchmark/manifest.json

# Run against a real external-case manifest once one exists, writing the report to a file
node tools/external-healing-benchmark.js path/to/manifest.json --out reports/external-healing-report.json
```

Run on this revision: the commands above were executed against the bundled synthetic example manifest only (`tests/fixtures/external-benchmark/manifest.json`, clearly marked as a synthetic example, not an external result). **No external application has been run.** Subject selection, label freezing with an independent reviewer, and a holdout run against a real pinned external subject remain NOT STARTED, as the status table below still states.

## Reviewer independence

- Labels are reviewed by someone who did not write the Falcon matcher or the case.
- The reviewer records the label decision and any disagreement; disagreements are resolved by the owner, not by the maintainer who ran Falcon.
- No reviewer named here has signed off. Reviewer identity: NOT RECORDED.

## Limits

- Open-source applications may differ from paying customer applications.
- Case counts from a few subjects give wide uncertainty; publish the counts with the rates.
- Results apply only to the pinned subjects and changes, not to all web applications.

## Status and next steps

| Step | Status |
|---|---|
| Subject selection (3+ pinned apps) | NOT STARTED |
| Labels frozen | NOT STARTED |
| Holdout run | NOT STARTED |
| Independent label review | NOT STARTED |
| CAP-24 row | Pointer added; status column unchanged (PARTIAL) |

Related: [competitive-benchmark-protocol.md](competitive-benchmark-protocol.md), [cross-product-benchmark-status.md](cross-product-benchmark-status.md).
