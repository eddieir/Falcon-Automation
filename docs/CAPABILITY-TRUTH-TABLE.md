# Falcon capability truth table

Audit of what README, ARCHITECTURE and the phase plans promise, checked against the code and the tests on this revision (M0, issue #76). It states what Falcon does today, not what it aims to do.

**Status vocabulary**

| Status | Meaning | Required evidence |
| --- | --- | --- |
| `SHIPPED` | Implemented, with a deterministic test that exercises the claim, including a refusal or failure path where one exists. | At least one existing test file. |
| `PARTIAL` | Implemented, but the test or the scope is narrower than the wording a reader would infer. | At least one existing test file, and the limit stated. |
| `PLANNED` | Described in a plan; no implementation. Never counts as a feature. | The plan document that describes it. |
| `UNVERIFIED` | Claimed or probably true, but no executable evidence exists. | A gap ID from the register below. |

A `SHIPPED` row proves the behaviour the test asserts and nothing wider. Evidence paths are relative to the repository root; `tests/regression/*.check.cjs` files run under `npm run test:regression`, `tests/unit/*.check.js` under `npm run test:unit`.

## Capabilities

| ID | Capability | Claimed in | Status | Executable evidence | Known limits |
| --- | --- | --- | --- | --- | --- |
| CAP-01 | Playwright browser execution on Chromium | README: Browser automation | SHIPPED | `tests/regression/browser.spec.js`, `.github/workflows/ci.yml` | Chromium only is installed and exercised in CI. |
| CAP-02 | Firefox and WebKit through `BrowserManager` | README: Browser automation | PARTIAL | `tests/engines/browser-engines.check.cjs`, `tests/regression/browser-env-selection.check.cjs`, `tests/regression/core.check.cjs`, `.github/workflows/ci.yml` | A smoke test launches real Firefox and WebKit through `BrowserManager` and drives a local fixture (navigate, fill, click, screenshot, element facts). It runs in a separate `browser-engines` CI job that is non-gating for now. Healing and the wider suite are validated on Chromium only. |
| CAP-03 | Bounded site discovery | README: Discovery and generation | SHIPPED | `tests/regression/sitesweep.check.cjs` | Cannot reach state-dependent or unlinked journeys. |
| CAP-04 | Generated interaction scenarios and DOM issue scanning | README: Discovery and generation | PARTIAL | `tests/regression/core.check.cjs` | Scenarios are structural interaction checks; no business assertion is generated. |
| CAP-05 | Retry, then scoped approved replay | README: Locator recovery | SHIPPED | `tests/regression/healing.check.cjs`, `tests/regression/p14-memory.check.cjs` | Scope is application, origin, pathname, action and original selector. |
| CAP-06 | Local evidence matching that refuses weak or ambiguous matches | README: Locator recovery | SHIPPED | `tests/regression/p14-matcher.check.cjs`, `tests/regression/p14-tier25.check.cjs` | Confidence and margin thresholds are provisional. |
| CAP-07 | Optional Tier 3 candidate selection by an LLM, with local revalidation | README: Optional AI providers | SHIPPED | `tests/regression/p17-healer-provider.check.cjs`, `tests/regression/tier3-allowlist.check.cjs` | Tested against mocked providers. Live model quality is CAP-19. |
| CAP-08 | Human approve, reject and rollback of recovered locators | README: How self-healing works | SHIPPED | `tests/regression/p14-surfaces.check.cjs`, `tests/regression/review-status.check.cjs` | Decisions record the channel (CLI or dashboard), not an authenticated person. |
| CAP-09 | Visual regression with diff images | README: Visual regression | PARTIAL | `tests/regression/visual.check.cjs` | Baselines and tolerances are environment-specific. |
| CAP-10 | API scenario examples | README: API and database testing | PARTIAL | `tests/regression/api.check.cjs` | `tests/api/` holds examples; endpoints and assertions are the user's. |
| CAP-11 | PostgreSQL testing with TLS and mTLS configuration | README: API and database testing | PARTIAL | `tests/unit/DBConfigBehavior.check.js`, `tests/regression/database-scenarios.check.cjs`, `tests/db/TlsConnectionTest.js` | The SSL configuration builder is unit-tested. `tests/db/TlsConnectionTest.js` (CI job `db-tls`) drives `DBClient` against a real TLS PostgreSQL 16 with run-time certificates: TLS, mTLS confirmed server-side by client DN, rejection of an untrusted CA, refusal without a client certificate, and plaintext refusal. Verified locally; stays PARTIAL until the `db-tls` job is green on `main`. Scope is a disposable loopback container, not managed-cloud Postgres. See G-02. |
| CAP-12 | Live dashboard that refuses non-loopback exposure without a token | README: Review and reporting | SHIPPED | `tests/regression/dashboard-exposure.check.cjs`, `tests/unit/DashboardAuth.check.js` | A shared token, not an identity or role system. |
| CAP-13 | Run history and trend detection | README: Review and reporting | SHIPPED | `tests/regression/p15-trend.check.cjs`, `tests/regression/p15-ledger.check.cjs` | Local files; trends need enough recorded runs. |
| CAP-14 | Flaky-scenario tracking and quarantine that cannot hide a never-passing scenario | README: Investigate unstable tests | SHIPPED | `tests/regression/flakiness.check.cjs`, `tests/regression/cli.check.cjs` | Classification needs a minimum sample count. |
| CAP-15 | Allure output | README: Review and reporting | PARTIAL | `tests/regression/allure-results.check.cjs`, `playwright.config.js`, `.github/workflows/ci.yml` | The test runs a hermetic passing, failing and skipped mix and asserts the result files: name, status, timestamps, failure message and failure screenshot. It does not assert the generated HTML report; CI keeps `|| true` on report generation. |
| CAP-16 | Page-level parallel workers | README: Parallel execution | SHIPPED | `tests/regression/p16-runner.check.cjs`, `tests/regression/p16-scheduler.check.cjs` | Scenarios within a page stay sequential; worker session state is not synchronized. |
| CAP-17 | Deterministic CI sharding and merge that rejects incomplete input | README: Parallel execution | SHIPPED | `tests/regression/p16-merge.check.cjs`, `tests/regression/p16-merge-reject.check.cjs` | Merge validates bundles; it does not repair them. |
| CAP-18 | Provider routes: OpenAI, Anthropic, Gemini, Azure OpenAI, OpenAI-compatible | README: Optional AI providers | SHIPPED | `tests/regression/p17-provider-contract.check.cjs`, `tests/regression/m17-byok-anthropic.check.cjs`, `tests/regression/m17-byok-gemini.check.cjs` | Mocked protocols only. No Vertex AI, Entra ID or Bedrock. |
| CAP-19 | Live provider behaviour and model quality | README: Optional AI providers | UNVERIFIED | none | Opt-in harness exists (`tests/live/`, `npm run test:live-providers`, `tools/live-provider-check.js`, `.github/workflows/live-providers.yml`), but the live result is UNVERIFIED until run with real keys; no live run has been recorded. A provider moves off this status, with the run date, only after a recorded live run with its evidence JSON. See G-04. |
| CAP-20 | BYOK profiles that store a credential variable name, never the key | README: Optional AI providers | SHIPPED | `tests/regression/m17-byok-profiles.check.cjs`, `tests/regression/m17-byok-credentials.check.cjs` | Isolation is per invocation. |
| CAP-21 | Saved-plan replay, ordered journeys and element-level `expect` actions | PHASE-PLANS: Delivered baseline after PR #54 | PARTIAL | `tests/regression/plan-file.check.cjs`, `tests/regression/plan-expect.check.cjs`, `tests/regression/plan-cli.check.cjs` | Element checks only. No business-outcome contract, side-effect check or network, download or API verification. |
| CAP-22 | Honest exit codes and no false green | README: Results your team can review | SHIPPED | `tests/regression/cli.check.cjs`, `tests/regression/gate-result.check.cjs` | Reflects what ran; skipped or omitted pages are reported, not counted as passes. |
| CAP-23 | Customer demo: approved recovery and refusal without identity evidence | README: See Falcon in action | PARTIAL | `tests/regression/customer-demo-fixture.check.cjs` | One control and one kind of change on a local copy. Not a benchmark. |
| CAP-24 | Published healing accuracy from a reproducible corpus | PHASE-PLANS: Phase 14 | PARTIAL | `tests/regression/p14-benchmark.check.cjs` | Corpus is Falcon-authored; no external or live-application accuracy. See G-05. External measurement protocol (0 external apps run): `docs/research/external-healing-accuracy-protocol.md` (#117). |
| CAP-25 | Neutral competitive benchmark harness and one local run | README: Documentation | PARTIAL | `tests/regression/m0-75-benchmark-harness.check.cjs`, `tests/regression/m0-75-workload-fixtures.check.cjs` | One local run against Playwright, Selenium and Cypress. It is not a market ranking. |
| CAP-26 | Authenticated applications: form login, `storageState` reuse and a safe interaction default (Phase 18) | README: Authenticated applications | PARTIAL | `tests/regression/authenticator.check.cjs`, `tests/regression/authenticator.spec.js`, `tests/regression/interaction-policy.check.cjs`, `tests/regression/interaction-policy.spec.js` | Local fixtures only; no customer pilot. One account per run. No `--workers`/`--shard` with auth, no MFA or cross-origin SSO. |
| CAP-27 | Assertion-aware healing: an outcome contract gating reuse (Phase 19) | PHASE-PLANS: Phase 19 | PLANNED | `docs/PHASE-PLANS.md` | Only the element-level part exists (CAP-21). |
| CAP-28 | Open healing benchmark and live certification (Phase 20) | PHASE-PLANS: Phase 20 | PLANNED | `docs/PHASE-PLANS.md` | None. |
| CAP-29 | Team control plane, identity and role-based access (Phases 21, 26) | README: Review and reporting | PLANNED | `docs/PHASE-PLANS.md` | Falcon ships no managed control plane, identity service or RBAC. |
| CAP-30 | Governed agentic test creation, failure classification, cross-browser depth (Phases 23-25) | PHASE-PLANS: Phases 23-25 | PLANNED | `docs/PHASE-PLANS.md` | None. |
| CAP-31 | Static Playwright TypeScript import and export | README: Documentation | PARTIAL | `tests/regression/p19-migrate-import.check.cjs`, `tests/regression/p19-migrate-export.check.cjs`, `tests/regression/p19-migrate-fixture-run.check.cjs`, `tests/regression/p19-migrate-compat.check.cjs`, `tests/regression/p19-migrate-constructs.check.cjs` | A documented subset. Two public corpora (25 specs) were run through it: 5 files import whole, 25 of 88 tests import, the rest are listed per test as not migrated (see docs/playwright-migration.md). |
| CAP-32 | One-command local demo with setup checks | README: Documentation | PARTIAL | `tests/regression/p19-onboarding.check.cjs` | Loopback fixture only. The container recipe was built and run once on an arm64 Mac; cold-start timings come from the `onboarding-demo` CI job. |
| CAP-33 | Opt-in change-impact test selection (`--select-impacted`, `--base`, `--full-run`) | docs/m5-m6-guide.md | PARTIAL | `tests/unit/Impact.check.js` | Unit-level only. The `falcon.js` wiring exists; an end-to-end CLI test and the detection benchmark are pending (G-07). Off by default. Falls back to a full run on any ambiguity. Map digest detects edits, is not a signature. |
| CAP-34 | Opt-in run budgets (`--max-*`, `--budget-global-cap`) | docs/m5-m6-guide.md | PARTIAL | `tests/unit/RunBudget.check.js`, `tests/unit/SchedulerBudget.check.js` | Unit-level only. Per-process accounting; cross-shard global caps are refused with `--shard`. Unknown usage keeps its estimate charged. No currency conversion and no savings claim. Off by default. |
| CAP-35 | Deterministic failure clusters with confidence labels | docs/m5-m6-guide.md | PARTIAL | `tests/unit/FailureClusters.check.js`, `tests/unit/FailureClustersBenchmark.check.js` | Measured only on a 500-failure synthetic fixture (precision, recall, purity 1.0 on that set). Does not generalize. Rule-based triage, no LLM. |
| CAP-36 | Retention policy plan and apply, with protected kinds and quarantine | docs/m5-m6-guide.md | PARTIAL | `tests/unit/Retention.check.js`, `tests/unit/HistoryRetentionCli.check.js` | Best-effort deletion inside managed roots. TOCTOU window remains between check and unlink. Not a compliance control. Dry run by default. |
| CAP-37 | Audit export with signature and verify (`ed25519`, `hmac-sha256`) | docs/m5-m6-guide.md | PARTIAL | `tests/unit/AuditExport.check.js`, `tests/unit/HistoryRetentionCli.check.js` | Authenticity only for operator-provisioned keys (`FALCON_AUDIT_KEY_FILE`, mode 0600). Key rotation is documented and tested with disposable test keys (old exports verify only against their old key by `keyId`; a wrong/retired key is rejected); revocation (blocklisting a compromised `keyId`) is still undefined. No RBAC. Unsigned history reports as `unauthenticated-legacy`. |
| CAP-38 | GitHub reusable CI workflow template and CI gates | docs/ci/README.md | PARTIAL | `tests/unit/ci-workflow-lint.check.js`, `tests/unit/ci-aggregate-gate.check.js`, `tests/unit/ci-artifact-identity.check.js` | Templates are inactive until copied. Validated locally by lint and fixture gates only. No hosted run for this revision. |
| CAP-39 | GitLab CI template | docs/ci/README.md | UNVERIFIED | none | No hosted GitLab run observed. See G-06. |
| CAP-40 | CodeQL and Dependabot check classifier | docs/security/codeql-dependabot-policy.md | PARTIAL | `tests/unit/ci-codeql-gate.check.js` | Advisory only; the ruleset has no required checks. Neutral and skipped results count as failures. Issue #137 stays open pending a real Dependabot PR or CTO policy approval. |
| CAP-41 | Read-only repair accountability report (`locator-report`) | README: Locator recovery; docs/technical-reference.md | PARTIAL | `tests/regression/accountability-report-cli.check.cjs`, `tests/regression/privacy-erasure.check.cjs` | Read-only, `--out` confinement and exit codes 0/1/2 are tested. Decision ledger (`data/review_ledger.jsonl`, mode 0600, retention, newest-row read cap), the opt-in approval limit (`FALCON_REVIEW_BULK_LIMIT`, approvals only, fails open when the ledger is unavailable) and `--anonymize-actors` have unit and regression tests. Decision history is capped at 50 rows per locator, so periods before this version can be incomplete; the report says so. Tier-3 time-to-decision is `n/a` for rows recorded before this version. The bulk-fast signal only warns and is not tested as a measure of rubber-stamping. The approval limit is a speed bump, not a security boundary. `erase-actor` (dry run by default) renames one reviewer to `erased` across the ledger and both stores, and `ledger-prune` applies retention on demand. Erase refuses shared default actors without `--yes`, and each `--yes` run appends a nameless audit row. Known gaps: `healing_pending.json` is not scrubbed; backups and previously shared reports keep the name; a ledger over 64 MiB is refused by erase. Reviewer names as personal data is an open question for counsel. |

Keep CAP-33 to CAP-40 in step with the evidence register below.

## Evidence gaps

| Gap | Affects | What is missing |
| --- | --- | --- |
| G-02 | CAP-11 | Hosted CI evidence: the `db-tls` job and `tests/db/TlsConnectionTest.js` are implemented and pass locally against a real TLS Postgres, but the gap stays open until `db-tls` is green on `main`. |
| G-04 | CAP-19 | Opt-in, secret-gated live provider checks outside the default CI gate. |
| G-05 | CAP-24 | Accuracy measured on applications Falcon's authors did not write. |
| G-06 | CAP-39 | A hosted GitLab run of `docs/ci/gitlab-ci.yml`. Local lint and fixture checks only. |
| G-07 | CAP-33, CAP-34 | End-to-end CLI tests for impact selection and budgets, and the A11 detection benchmark. |

Gaps are tracked here until they are filed as issues. A gap is closed only when a test lands and its row changes status in the same change.

## Corrections made in this audit

| Where | Was | Now |
| --- | --- | --- |
| `docs/PHASE-PLANS.md` section 0 | Playwright, Cypress and Selenium: "No generation, no healing, no flake intelligence." | Describes them as the execution layer and points to the evidence register. Playwright ships Test Agents with a Healer (registered source S-20). |
| `docs/PHASE-PLANS.md` section 0 | Testim, Autify, Mabl and others: healing is "silent and proprietary", "trusted with no human ever seeing it". | Removed. The competitor evidence register does not establish this, and its Katalon and Testsigma entries cite approval wording in page text, not as a scored capability. |
| `docs/PHASE-PLANS.md` section 0 | "Falcon ... should be in a different category" and "is not an incremental improvement on any of them. It is a different offer." | Stated as a design aim. Comparative claims are limited to what `docs/research/competitor-matrix.json` verifies. |

An absence of evidence about a competitor is not evidence of absence. See the [evidence method](research/competitive-evidence-method.md).

## Keeping this table true

`tests/regression/m0-76-capability-truth-table.check.cjs` fails when a `SHIPPED` or `PARTIAL` row cites a file that does not exist, a `PARTIAL` row states no limit, a `PLANNED` row cites no plan, an `UNVERIFIED` row has no gap, a README capability has no row, or the corrected comparative wording returns. Change a status only together with the evidence that justifies it.
