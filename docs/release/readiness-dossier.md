# Release readiness dossier (#104)

Baseline: **v1.1.2** (`package.json` version `1.1.2`; `CHANGELOG.md` and tag `v1.1.2` exist). Drafted 2026-12-15 on branch `feat/close-open-issues-m6-m9`, base `9afa3ad`.

This dossier is a claim-to-evidence map. Every claim carries a status. A claim marked anything other than `EVIDENCED` must not be stated as fact in public material. It does **not** approve a release.

## Status vocabulary

| Status | Meaning |
|---|---|
| EVIDENCED | Reproducible evidence exists for the stated scope, linked. |
| PARTIAL | Evidence exists for a narrower scope than the claim. |
| UNPROVEN | No evidence in the repository. |
| NOT TESTED | Evidence was not produced for this revision. |

## Claims, evidence and status

| Area | Claim | Evidence | Status |
|---|---|---|---|
| Benchmark | Falcon heals broken locators in a measured way | `docs/research/competitive-benchmark-runs/d11c9e2-results.md` (historical, 3 distinct cases, pooled) | PARTIAL |
| Benchmark | Healing accuracy on applications Falcon's authors did not write | None (CAP-24, #117) | UNPROVEN |
| Benchmark | Falcon beats Playwright, Selenium, Cypress, or any SaaS tool | Not supported: the historical run shows equal false-green counts for Falcon and Playwright/Cypress | UNPROVEN |
| Benchmark | Katalon, Testim, mabl, Healenium compared | None (NOT TESTED in `cross-product-benchmark-status.md`) | UNPROVEN |
| ROI | Falcon reduces cost or time | `tools/roi-calculator.js` and `tests/unit/RoiCalculator.check.js` exist; inputs and assumptions are not validated against customer data | PARTIAL |
| Security | Refusal and exit-code behaviour for CI | `npm run test:unit` covers exit-code checks (e.g. `ReportManagerExitCode.check.js`); result on this revision: NOT TESTED here | PARTIAL |
| Security | Independent security review done | None. See `docs/security/independent-review-brief.md` | UNPROVEN |
| Security | Secrets are never printed or stored | Not verified for this revision | UNPROVEN |
| Security | CodeQL and Dependabot configured | `.github/workflows/codeql-dependabot.yml`, `docs/security/codeql-dependabot.md`; run results for this revision: NOT RECORDED | PARTIAL |
| Quality | Regression, unit and browser suites pass | Result on this revision: NOT TESTED in this drafting pass. Use the CI run for the release SHA | NOT TESTED |
| Quality | Coverage level | `npm run test:coverage` not recorded for this revision | NOT TESTED |
| Interoperability | Works with Node 22 and CI on Node 24 | `package.json` engines and `.github/workflows/ci.yml` (Node 24 per CLAUDE.md); runs not recorded here | PARTIAL |
| Interoperability | Playwright version compatibility | `docs/benchmarks/playwright-compat-results.json` (not re-run here) | PARTIAL |
| Adoption | Users or pilots exist | No external issues, pilots or usage data in the repository (#154 F-09) | UNPROVEN |
| Adoption | npm package installs | `bin` and `files` are in `package.json`; registry install not verified here | UNPROVEN |
| Limits | Autonomous exploration is safe on production | Not supported: README warns against production use; no destructive-action deny-list is documented | UNPROVEN |
| Limits | Login-protected applications are tested | `src/core/Authenticator.js` supports a saved storageState; test coverage and docs status not verified here | PARTIAL |

## Limits to state with every release

- Self-healing is refusal-first. Refusal is not a repair, and healing does not prove business correctness. Keep outcome assertions.
- Falcon's healing corpus was written by its maintainers.
- No external or customer evidence exists in the repository.
- Autonomous exploration can click destructive controls.
- Items listed as UNPROVEN above must not be presented as features or results.

## Release gate checklist (for Release Manager)

| Gate | Evidence | Result |
|---|---|---|
| CI green on the release SHA | CI run URL | PENDING |
| Unit and regression suites | `npm run test:unit`, `npm run test:regression` on the SHA | PENDING |
| Browser suite | `npm run test:browser` on the SHA | PENDING |
| Independent review | `docs/security/independent-review-brief.md` | NOT PERFORMED |
| Open P0/P1 defects | Issue tracker at release time | PENDING |
| Changelog entry | `CHANGELOG.md` | PENDING for the release version |

## Approval

Not approved. This block is intentionally unsigned.

| Role | Name | Decision (GO / CONDITIONAL GO / NO-GO) | Signature | Date |
|---|---|---|---|---|
| Release Manager | | | | |
| Owner | | | | |

Related: [cross-product-benchmark-status.md](../research/cross-product-benchmark-status.md), [external-healing-accuracy-protocol.md](../research/external-healing-accuracy-protocol.md), [audit-154-reconciliation.md](audit-154-reconciliation.md), [CAPABILITY-TRUTH-TABLE.md](../CAPABILITY-TRUTH-TABLE.md).
