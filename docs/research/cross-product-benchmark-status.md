# Cross-product benchmark status (#102)

Status as of 2026-12-15, revision `9afa3ad` (branch `feat/close-open-issues-m6-m9`, not yet merged). Issue #102 remains **open**. This page is a status and scorecard template. It does not add a new run.

Method and rules: [competitive-benchmark-protocol.md](competitive-benchmark-protocol.md). Evidence method: [competitive-evidence-method.md](competitive-evidence-method.md). Run manifest: [competitive-benchmark-runs/README.md](competitive-benchmark-runs/README.md).

## What exists

| Item | Location | Status |
|---|---|---|
| Protocol v1.0.0 | `docs/research/competitive-benchmark-protocol.md` | Written |
| Workloads W1 to W6 and corpus cases | `docs/research/competitive-benchmark-workloads.json`, `tests/fixtures/benchmark/` | Implemented per protocol |
| Local comparison runner | `benchmarks/competitive/run.js` (Falcon, Playwright, Selenium, Cypress) | Implemented |
| Scorer | `scripts/benchmark/competitive-score.js` | Implemented; exit 0 scored, 2 invalid input |
| Scorer regression test | `tests/regression/m0-75-benchmark-protocol.check.cjs` | Exists; uses synthetic records |
| Cross-product scorecard renderer | `tools/cross-product-scorecard.js` | Implemented; ingests disclosed per-tool result JSON, renders JSON + markdown |
| Scorecard unit tests | `tests/unit/CrossProductScorecard.check.js` | Exists; wired into `npm run test:unit`; uses synthetic records only |
| Historical local run | `docs/research/competitive-benchmark-runs/d11c9e2-results.md` | Historical, see below |

## Scorecard tool (#102)

`tools/cross-product-scorecard.js` takes a JSON input of the shape `{ "tools": [ { "tool", "toolVersion", "date", "environment", "fixtureRevision", "costUsd", "records": [...] } ] }` (each `records` entry is a `scripts/benchmark/competitive-score.js` record) and renders a scorecard. It rejects any tool entry missing version, date, environment, fixture revision, or cost — a result is never scored without that disclosure. A tool absent from the input is reported `NOT TESTED`, never `0`; Katalon, Testim, mabl and Healenium are listed `NOT TESTED` by default. Tools run on different fixture revisions are each shown with their own disclosed revision and flagged as not directly comparable, rather than merged into one row.

```bash
# Unit tests (no run data, synthetic records only; wired into npm run test:unit)
node tests/unit/CrossProductScorecard.check.js

# Render a scorecard from a disclosed per-tool results file
node tools/cross-product-scorecard.js results.json --out scorecard.md
```

This tool has not been run against any real per-tool result file on this revision — only the unit tests above, against synthetic records. **No external tool, competitor product, or paid-trial vendor has been run for #102.** The only real data in this repository remains the historical local run of Falcon, Playwright, Selenium and Cypress at revision `d11c9e2` described below; that run predates this scorecard renderer and was not re-rendered through it.

## Reproduction commands

Run from the repository root. The local runner needs no account or key. Selenium and Cypress are installed only under `benchmarks/competitive/`.

```bash
# Scorer and protocol regression test
node --test tests/regression/m0-75-benchmark-protocol.check.cjs

# Score a records file (array of records, or { "records": [...], "weights": {...} })
node scripts/benchmark/competitive-score.js records.json

# Local comparison run (see protocol for the install steps)
cd benchmarks/competitive && npm ci --ignore-scripts && node install-cypress.js && cd -
node benchmarks/competitive/run.js
```

Not run for this document. Results of these commands on this revision: NOT TESTED.

## Scorecard template

Fill one row per tool and workload family. Use `n/d` (numerator/denominator). A zero denominator is `N/A`, never 0. A tool that was not run is `NOT TESTED`, never 0.

| Field | Value |
|---|---|
| Tool | |
| Exact tool version | |
| Browser and OS | |
| Revision of fixtures and Falcon | |
| Mode | automated or assisted (scored separately) |
| Runs (distinct run numbers) | |
| Healing precision | n/d |
| Unsafe action rate | n/d |
| False green rate | n/d |
| Correct refusal rate | n/d |
| Unnecessary refusal rate | n/d |
| Evidence completeness | n/d |
| CI economics (time, retries, triage, minutes, AI calls, setup) | |
| Cost and dated plan terms | |
| Status | RUN / ASSISTED / NOT TESTED |

## Historical run d11c9e2 (reference only)

`docs/research/competitive-benchmark-runs/d11c9e2-results.md` records one local run at revision `d11c9e2`. Falcon was 1.0.0 in that run; the package is now 1.1.2. Figures there are **historical**, pooled over 3 identical deterministic runs, and must not be quoted as current or as a product ranking.

| Metric (historical, pooled) | Falcon | Playwright | Selenium | Cypress |
|---|---|---|---|---|
| Healing precision | 9/9 | N/A | N/A | N/A |
| False green | 15/18 | 15/27 | 21/33 | 15/27 |
| Correct refusals | 24/36 | 0/36 | 0/36 | 0/36 |

The 9/9 figure covers 3 distinct cases repeated 3 times. The protocol says the repeats are not independent samples.

## Tool coverage

| Tool | Status | Reason |
|---|---|---|
| Playwright | Run locally (historical run only) | No adapter beyond the local runner |
| Selenium | Run locally (historical run only) | Default configuration, no healing add-on |
| Cypress | Run locally (historical run only) | Default configuration, no AI plugin |
| Katalon | NOT TESTED | No run; needs account or trial (owner decision) |
| Testim | NOT TESTED | No run; needs account or trial (owner decision) |
| mabl | NOT TESTED | No run; needs account or trial (owner decision) |
| Healenium | NOT TESTED | No run; excluded by protocol |

No claim is made about Katalon, Testim, mabl or Healenium. Not testing them is not evidence that they are weaker.

## Confidence limits

- The healing corpus was written by Falcon's maintainers. It is not an independent test set.
- Falcon is measured through its healing library path on static pages, not through the CLI pipeline or an LLM provider.
- Runs are deterministic; repeats add no variance information. Wilson intervals are too narrow to quote.
- Browser engines differ (Chromium, Chrome, Electron). Timing is not comparable across tools.
- Only one machine class was used. Data-locality checks sampled connections once per second.
- No tool, including Falcon, detects a flow that asserts nothing (W5).

## Open items for #102

- Owner decision on paid trials for Katalon, Testim and mabl.
- Automated and assisted runs on a fixed revision, with the manifest filled in.
- Independent review of the protocol and scorer before any external comparison is announced (see [independent-review-brief.md](../security/independent-review-brief.md)).
- Release Manager decision: NOT RECORDED.
