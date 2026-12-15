# Audit #154 reconciliation

Maps findings from the full product audit (issue #154, audited at `a3163e7`, 12 Nov 2026) to the state of the working tree on branch `feat/close-open-issues-m6-m9` (base `106ba2b`, 2026-12-15). Status is based on grep, file reads, `git log`, `gh issue/pr/run view` and `npm view` only. No install, no test run and no CI re-run was performed for this table. A status of UNCONFIRMED means the check was not done to the depth needed; NOT VERIFIABLE means the evidence cannot be obtained from the repo or GitHub.

Status vocabulary: FIXED (evidence on main or in a merged commit), PARTIAL (some evidence, gap remains), OPEN (no evidence of change), NOT VERIFIABLE, UNCONFIRMED (not checked to the depth needed).

## Issue states (fetched 2026-12-15)

| Issue | State | Title |
|---|---|---|
| #154 | OPEN | Full product audit (this reconciliation's source) |
| #81 | OPEN | [M2] Introduce safe autonomous action policy and refusal evidence |
| #82 | OPEN | [M2] Implement isolated authenticated test journeys |
| #96 | OPEN | [M7] Run three scoped design-partner evaluations |
| #165 | CLOSED | First-run safety and docs sync (closed by PR #166) |

## Findings

| ID | Audit finding (short) | Current state (evidence) | Related issues / PRs | Status |
|---|---|---|---|---|
| F-01 | Healing evidence rests on 3 self-written cases | Not re-checked in this pass. Prior state: corpus Falcon-authored, CAP-24 PARTIAL | #117 (open), #83 | OPEN (carried from prior pass) |
| F-02 | Exploration clicks destructive controls | A destructive-verb skip exists: `src/core/JourneyExplorer.js:151` (`DESTRUCTIVE` regex, returns "destructive: label matches a state-changing verb"); `src/core/TestRunner.js:423` skips and reports delete/pay/submit/logout. `src/core/InteractionPolicy.js` exists. The audit's `src/core/PageAnalyser.js:149-186` cite is stale (grep finds no deny-list there). No dry-run mode or explicit allow-list flag was found. #81 is still OPEN, which the issue text says is the full policy. | #81 (OPEN), #165/#166 (first-run safety) | PARTIAL |
| F-03 | Cannot test behind login | Form login and storageState reuse shipped in PR #161 (`README.md:234`: auth not supported with `--workers`, `--shard`, or several approved-contract plans). Per-role isolation not present. | #82 (OPEN), #161 (merged) | PARTIAL |
| F-04 | "Pass" means click worked | `README.md:27` states the limit. `README.md:417` states "Strict `--require-verified` CLI mode ... It is not in the code today." Grep of `falcon.js`, `src/` for `require-verified` returned no match. | none | OPEN |
| F-05 | CI depends on third-party sites | `.github/workflows/ci.yml:258` still runs `node falcon.js --no-dashboard --repeat=3 --url=https://www.saucedemo.com`. `tests/ui/LoginTest.js`, `tests/ui/CheckoutTest.js`, `tests/api/ProductApiTest.js`, `tests/api/UserApiTest.js` still reference third-party hosts. A local fixture job exists (`ci.yml:479`, `scripts/fixture/server.js`), so the fix is partial. Failing run `43222590739` (head `793fa8c`): conclusion `failure`; job `test` failed; the audit's step name ("Run Product API test") was not re-read from logs. | none | OPEN |
| F-06 | First run can crawl others' sites | Fixed: `falcon.js:807` errors when `--url` is missing ("`--url=<url>` is required (or `--plan=<file>`). Run with `--help`."). Commit `489bfd7` "require a target, add --help and reject unknown flags", merged via PR #166, closes #165 (CLOSED). The `DEFAULT_URL` line cited in #154 was not re-read. | #165 (CLOSED), PR #166 | FIXED |
| F-07 | Not installable as a product | `npm view falcon-automation dist-tags` returns `latest: 1.1.2`; `npm view falcon-automation bin` returns `falcon` and `falcon-automation`. Tags `v1.0.0-mit` and `v1.1.2` exist. Commit `8384cd8`, PR #169 merged. Local `npm install` was not run (per instruction). | PR #169, #170 (release 1.1.2) | FIXED |
| F-08 | Process tooling crowds out product | Opinion. Agent definitions and production-cycle tooling remain in the repo. Not a fix target in this pass. | #145, #149 | UNCONFIRMED (opinion) |
| F-09 | No customer evidence | No external pilot data found in repo. #96 is OPEN. | #96 (OPEN) | OPEN |
| F-10 | Not enterprise-ready | `src/core/Dashboard.js:183` still reads `DASHBOARD_TOKEN` (single shared token), and `:201` documents the legacy fallback. A `DASHBOARD_IDENTITIES` path with `{token,id,role}` rows exists (`src/core/Dashboard.js:219-255`); `src/core/auth/` (RbacPolicy) is untracked in the working tree, not on main. `README.md:312` still says audit records channels, not authenticated individuals. | #92 (RBAC), #93 (retention) not checked | PARTIAL |
| F-11 | AI path untested live | `tests/live/` exists with `anthropic.live.cjs`; `package.json:57` `test:live-providers` script exists. `.github/workflows/live-providers.yml` is modified in the working tree (uncommitted). Live run results not verified. | #116 | UNCONFIRMED |
| F-12 | Code structure slows change | `falcon.js` is 1,211 lines (audit: 932); `src/core/Dashboard.js` is 1,192 lines (audit: 1,042); `falcon.js` has 43 `process.exit` calls (audit: about 30). Growth, no split. `AIHealer.js` and `ContractStore.js` paths cited in #154 do not exist at those paths; not located. | none | OPEN |
| F-13 | Three test harnesses, one fragile | Root-skip fix present: `tests/unit/ContractStore.check.js:378` skips the chmod test when `process.getuid() === 0`. `package.json:37` `test:unit` is still a `&&`-chained list of `.check.js` scripts; no migration to `node:test` seen. No coverage threshold was searched for. | #150, #151 | PARTIAL |
| F-14 | CI slow and serial | `package.json:54,56,58` still use `--test-concurrency=1` for regression, engines and coverage. No `--test-timeout` found in `package.json` or `ci.yml`. Per-file timeout not present. | none | OPEN |
| F-15 | Performance unmeasured on real apps | `measureLargeDomPerformance` exists in `HealingBenchmark.js`; no real-app soak data found. | #117 | OPEN |
| F-16 | 6 moderate dev-dependency advisories | Not re-checked (`npm audit` not run per instruction). | none | UNCONFIRMED |
| F-17 | Main history rewritten | Not checked. | none | NOT VERIFIABLE (requires branch-protection settings and force-push history) |
| F-18 | Raw `console.log` in `HealingBenchmark.js:553-584` | Not re-checked. | none | UNCONFIRMED |

## Notes

- F-06 and F-07 are the two findings with complete evidence (commit, PR, issue state, registry).
- F-02 is PARTIAL, not FIXED: #81 is open, and no dry-run or explicit allow-list flag was found.
- F-05 is PARTIAL in practice: the local fixture job exists, but `ci.yml:258` and the UI/API tests still use third-party hosts.
- F-16 and F-18 were not in the requested scope; they are listed for completeness only.

## Items that remain open

- F-01 and F-09 (evidence and customers): see [readiness-dossier.md](readiness-dossier.md).
- F-02 / #81: destructive-action policy beyond the current verb skip.
- F-04: `--require-verified` is not in code (`README.md:417`).
- F-05: `ci.yml:258` and `tests/ui`, `tests/api` still reference third-party sites.
- F-14: test concurrency and timeouts unchanged.

## Not done in this pass

- No CI log was read for run `43222590739`; only its job-level conclusion was fetched.
- No `npm install`, `npm audit`, or test run was executed.
- F-17 requires GitHub repository settings and was not verifiable from the repo.

Related: [readiness-dossier.md](readiness-dossier.md), [CAPABILITY-TRUTH-TABLE.md](../CAPABILITY-TRUTH-TABLE.md).
