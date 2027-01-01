# Release readiness dossier (#104)

First drafted against v1.1.2. Drafted 2026-12-15 on branch `feat/close-open-issues-m6-m9`, base `9afa3ad`. Update 2026-12-29: npm latest is **1.2.2** (published 2026-12-22). 1.3.0 work is in `main` (`24f8d58`) and is **not published or released**. Update 2027-01-01: 1.3.0 and 1.3.1 are published; see the 1.3.1 section.

This dossier is a claim-to-evidence map. Every claim carries a status. A claim marked anything other than `EVIDENCED` must not be stated as fact in public material. It does **not** approve a release.

## 1.3.1 release (2027-01-01)

- Scope: a patch over 1.3.0. Concurrent `preflight` runs use their own temporary directories, never create `data/`, refuse a symbolic link at `data/` with a distinct reason, and the observer report's `playwrightVersion` is the runner's version. Also the `ws` override (8.23.4), updated flagged transitive packages and removal of a stale `openai` lockfile entry. No API, CLI flag, exit code or report schema changes.
- Release checks test the packed tarball (proof legs, concurrency stress, Falcon-only install, upgrade and rollback from 1.3.0). These are contributor-facing only.
- Status: published. npm `latest` is 1.3.1, with a provenance statement, and the [GitHub release](https://github.com/eddieir/Falcon-Automation/releases/tag/v1.3.1) `v1.3.1` is on `9acdd0e`.
- Source: PR #206 merged as `a0455b0`; PR #207 added only the approved digest and merged as `9acdd0e`.
- Digest (`sha512`): `2f3452e459e4e1ad4cb5c856a4a4309ef88561655bf008c1fc1aef44c5e710ce1bf0a4bc45d58311d23c97f433f6d26fc20897a5b90ec4af23a034a2171114bb`. The dry run ([53129612960](https://github.com/eddieir/Falcon-Automation/actions/runs/53129612960)), clean local builds, the publish run ([53139434117](https://github.com/eddieir/Falcon-Automation/actions/runs/53139434117)) and npm's integrity value agree.
- Checks before publishing: hosted CI on `9acdd0e` passed 26 check runs, and the publish run passed tests, smoke and 100 stress batches on Linux and macOS. Release verdict: conditional GO.
- Checks after publishing: a fresh install reported 1.3.1, full and runtime audits found no advisories and signatures verified. The 15 installed-package checks, the Playwright 1.65 and 1.66 checks and rollback to 1.3.0 passed. The browser checks used a locally installed Chrome on macOS 13, not Playwright's pinned browser.
- Exceptions: PR #206 and PR #207 were merged by the owner's instruction past the required review, so neither has a recorded approving review. The owner stated they had reviewed the changes. There is no production run ledger for this release.
- Not checked: whether token publishing is disabled in the npm package settings.
- Rollback: `npm install falcon-automation@1.3.0`.
- The 1.3.0 waiver and owner approval below are unchanged and do not cover 1.3.1.

## 1.3.0 candidate

- Version set: `package.json` and `package-lock.json` read 1.3.0 on the release branch. The candidate is based on `24f8d58`.
- Nothing published: npm latest is still 1.2.2. No tag and no publish dry run exist.
- Scope: 1.3.0 also carries the observation work first planned for 1.4.0 (passive reporter, opt-in target evidence, `preflight`, read-only `proposals`).
- Scope decision: the owner chose to release 1.3.0 directly and, on 2026-12-29, asked for all of the 1.4.0 work to ship inside it.
- Run locally on 2026-12-29 (macOS, Node 24, installed Chrome), on the final working tree: unit 64/64, browser 107/107, lint, strict checkout proof, local scenarios (database smoke skipped), audits of all three package trees, package build (140 files), consumer install with Playwright 1.65 and 1.66, and the upgrade and rollback rehearsal against 1.2.2. The regression suite fails in three files on this machine only, because the pinned Chromium is not installed: `accountability-report-cli.check.cjs` (AC-8), `p19-onboarding.check.cjs` and `playwright-pin.check.cjs`.
- Security, code and QA review were done on the working tree and their findings fixed. Some later fixes were made after the reviewer's pass.
- Not done: the five-developer install-to-first-inspection study. No results are claimed. See the waiver below.
- An external benchmark re-run on 2026-12-29 matched the 2026-12-21 counts, but its output is not committed, so it is not evidence for this release. #117 stays open.
- Not yet run for this candidate: CI on the candidate SHA and the publish workflow dry run with its digest.
- Release Manager, 2026-12-30: **NO-GO** to merge, tag or publish until the missing evidence exists: hosted CI on the final commit (including PostgreSQL TLS and the three browser-pinned regression files), the publish dry run, an independent human review and the owner's repository and npm settings. The missing study needs the owner's written acceptance. Opening a draft PR is acceptable. This was judged from the reported results, not by re-running them.

### Waiver: five-developer timing study

Date: 2026-12-30. Accepted by: the owner.

1.3.0 ships without the study described in [observer-timing-study.md](observer-timing-study.md). No participants were run and there are no results.

As a result, nothing shows that a developer new to Falcon can get from `npm install` to a proposal listing in under 15 minutes. The target of 4 in 5 is neither met nor missed; it is untested. No release note, README or public material may state or imply a setup time or a usability result.

What was checked instead: automated consumer installs with Playwright 1.65 and 1.66, and tests of the reporter, fixture, `preflight` and `proposals` commands. These show that the commands work, not that a new user can follow the page.

This waives only the study. It does not waive independent review, the publish dry run, or the repository and npm settings, and it is not a release approval.

### Owner approval

On 2026-12-30 the owner approved PR #204 for merge and asked for 1.3.0 to be published to npm. The owner also opened that pull request, so GitHub could not record the approval and it was merged with the owner's admin bypass.

No independent review was done. The Release Manager's NO-GO of 2026-12-30 was not re-run; the owner is releasing over it. The signature table at the end stays unsigned.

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
| Benchmark | Healing accuracy on applications Falcon's authors did not write | `docs/benchmarks/external-2026-12-21.md`: 3 applications, 0 of 30 moved cases recovered (95% CI 0-11.4%), 0 of 30 look-alikes accepted (95% CI 0-11.4%); team-authored mutations, Tier 2.5 only, one Chromium build, Falcon 1.2.1, no model-run accuracy. Zero observed is not zero risk. #117 open (CAP-24) | PARTIAL |
| Benchmark | Falcon beats Playwright, Selenium, Cypress, or any SaaS tool | Not supported: the historical run shows equal false-green counts for Falcon and Playwright/Cypress | UNPROVEN |
| Benchmark | Katalon, Testim, mabl, Healenium compared | None (NOT TESTED in `cross-product-benchmark-status.md`) | UNPROVEN |
| ROI | Falcon reduces cost or time | `tools/roi-calculator.js` and `tests/unit/RoiCalculator.check.js` exist; inputs and assumptions are not validated against customer data | PARTIAL |
| Security | Refusal and exit-code behaviour for CI | `npm run test:unit` covers exit-code checks (e.g. `ReportManagerExitCode.check.js`); result on this revision: NOT TESTED here | PARTIAL |
| Security | Independent security review done | None. See `docs/security/independent-review-brief.md` | UNPROVEN |
| Security | Secrets are never printed or stored | Not verified for this revision | UNPROVEN |
| Security | CodeQL and Dependabot configured | `.github/workflows/codeql-dependabot.yml`, `docs/security/codeql-dependabot.md`; run results for this revision: NOT RECORDED | PARTIAL |
| Quality | Regression, unit and browser suites pass | Result on this revision: NOT TESTED in this drafting pass. Use the CI run for the release SHA | NOT TESTED |
| Quality | Coverage level | `npm run test:coverage` not recorded for this revision | NOT TESTED |
| Interoperability | Works with Node 22 and CI on Node 24 | `package.json` engines and `.github/workflows/ci.yml`; runs not recorded here | PARTIAL |
| Interoperability | Playwright version compatibility | `docs/benchmarks/playwright-compat-results.json` (not re-run here) | PARTIAL |
| Adoption | Users or pilots exist | No external issues, pilots or usage data in the repository (#154 F-09) | UNPROVEN |
| Adoption | npm package installs | npm registry latest is 1.2.2 (published 2026-12-22); 1.3.0 is not published. A fresh install was not re-run in this pass | PARTIAL |
| Limits | Autonomous exploration is safe on production | Not supported: README warns against production use; no destructive-action deny-list is documented | UNPROVEN |
| Limits | Login-protected applications are tested | `src/core/Authenticator.js` supports a saved storageState; test coverage and docs status not verified here | PARTIAL |

## Limits to state with every release

- Self-healing is refusal-first. Refusal is not a repair, and healing does not prove business correctness. Keep outcome assertions.
- Falcon's healing corpus was written by its maintainers.
- External evidence is one run on three applications the team did not write (0 of 30 moved cases recovered). No customer evidence exists in the repository.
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
| Changelog entry | `CHANGELOG.md` | 1.3.0 entry written, not yet published |
| npm publish boundary (card R1) | Dry run (`workflow_dispatch`) on the candidate commit; `sha512` and `sbom.cdx.json` from the pack job; merged PR adding the matching entry to `release/approved-candidates.json` | PENDING, dry run not performed |
| Consumer smoke (card B4) | `node scripts/release/consumer-smoke.js --playwright=1.65`, `--playwright=1.66`, `--rollback` on hosted CI | PENDING on the 1.3.0 candidate; the `playwright-peer` and `consumer-rollback` CI jobs rehearse it. PENDING cells fail when `CI` is set |
| Project and workflow isolation (card B5) | `tests/unit/ci-templates.check.js`, `tests/unit/ci-aggregate-gate.check.js`, `ci-gate` on the SHA | PENDING on the 1.3.0 candidate. GitLab hosted sample not run, so CAP-39 stays unverified |

### npm publish order (card R1)

`.github/workflows/npm-publish.yml` runs pack, then test and smoke, then publish.
Only the publish job has `id-token: write`. Publish fails unless the tarball
`sha512` equals both the pack output and the `sha512` of the entry for that
version in `release/approved-candidates.json`. There is no fallback.

1. Run the workflow manually (dry run) on the candidate commit and copy the digest.
2. Merge a reviewed PR that adds the entry. Entry fields are `name`, `version`,
   `sha512`, `tag`, `repo`. The pack job prints the entry ready to paste.
   It carries no commit hash, because the commit that adds it cannot name itself.
3. Tag that merge commit `v<version>` and publish the release.

If it fails:

- Pack, test or smoke failed for a transient reason: re-run all jobs.
- `DIGEST` mismatch: the package contents changed. Repeat the dry run, merge a new
  entry, and move the release to that commit. Never edit the hash to match an
  unreviewed build.
- npm accepted the version but something is wrong with it: a published version
  cannot be reused. Deprecate it and release the next patch version.

The repository owner must configure these settings. This change does not set
them, and none of them has been verified:

- Environment `npm`: required reviewers, prevent self-review, deployment limited to `v*` tags.
- Tag ruleset for `v*`.
- Protected `main`: required review, and CODEOWNERS for `release/approved-candidates.json` and `.github/workflows/`.
- npm trusted publisher bound to this repository, the workflow file and environment `npm`.
- npm token publishing turned off.

## Approval

Not approved. This block is intentionally unsigned.

| Role | Name | Decision (GO / CONDITIONAL GO / NO-GO) | Signature | Date |
|---|---|---|---|---|
| Release Manager | | | | |
| Owner | | | | |

Related: [cross-product-benchmark-status.md](../research/cross-product-benchmark-status.md), [external-healing-accuracy-protocol.md](../research/external-healing-accuracy-protocol.md), [audit-154-reconciliation.md](audit-154-reconciliation.md), [CAPABILITY-TRUTH-TABLE.md](../CAPABILITY-TRUTH-TABLE.md).
