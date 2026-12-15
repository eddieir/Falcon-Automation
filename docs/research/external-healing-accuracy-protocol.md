# External healing accuracy protocol (#117, CAP-24, G-05)

Status as of 2026-12-15: **0 external applications run.** CAP-24 is unchanged in [CAPABILITY-TRUTH-TABLE.md](../CAPABILITY-TRUTH-TABLE.md) (status column still `PARTIAL`; the brief asked for `UNVERIFIED`, and the status was not changed here; owner to decide). This protocol defines how to measure healing accuracy on applications the Falcon authors did not write. It does not report any accuracy result.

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

## Reuse of HealingBenchmark.js

- Use `loadCorpus` and `runFixture` / `runBenchmark` with an external corpus directory (`corpusDir`). Do not edit the Falcon-authored corpus.
- Keep the `ground-truth` attribute out of the page that Falcon sees, as the existing corpus does, and check this for every external case.
- The existing `config` thresholds are used as shipped. Any change is a separate, reviewed change.

Commands: the existing script is `npm run healing:benchmark` (runs against the default corpus). An external-corpus command is not implemented; the exact invocation is NOT TESTED.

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
