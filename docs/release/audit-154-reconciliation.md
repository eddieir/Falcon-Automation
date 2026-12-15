# Audit #154 reconciliation

Maps findings from the full product audit (issue #154, audited at `a3163e7`, 12 Nov 2026) to the state of `main` at `9afa3ad` (2026-12-15). Status is based on grep, file reads and `gh issue view` only. No CI run or test was executed for this table. Anything not confirmed is marked UNCONFIRMED.

Status vocabulary: RESOLVED (evidence in repo), PARTIAL (some evidence, gap remains), OPEN (no evidence of change), UNCONFIRMED (not checked to the depth needed).

| ID | Audit finding (short) | Current state on main | Related issues / PRs | Status |
|---|---|---|---|---|
| F-01 | Healing evidence rests on 3 self-written cases | Corpus still Falcon-authored; CAP-24 is PARTIAL; external protocol written, 0 apps run | #117 (open), #83 (closed per M3 milestone text) | OPEN |
| F-02 | Exploration clicks destructive controls | `src/core/PageAnalyser.js` present; no deny-list found in the file by grep; safe action policy not confirmed | #81 | UNCONFIRMED |
| F-03 | Cannot test behind login | `src/core/Authenticator.js` supports saved storageState; per-role isolation not confirmed | #82 (planned per CAP-26) | PARTIAL |
| F-04 | "Pass" means click worked | Not re-checked | none found in this pass | UNCONFIRMED |
| F-05 | CI depends on third-party sites | `.github/workflows/ci.yml` still contains a third-party host reference (grep count 1 line for saucedemo or jsonplaceholder); the audit's line ranges were not re-checked | none found in this pass | OPEN (partially confirmed) |
| F-06 | First run can crawl others' sites | Not re-checked | none found in this pass | UNCONFIRMED |
| F-07 | Not installable as a product | `package.json` 1.1.2 has `bin` (`falcon-automation`) and `files`; commits `8384cd8`, `5c4bd47`, tag `v1.1.2` exist. Registry install not verified | #169 (merged) | RESOLVED (packaging); registry install UNCONFIRMED |
| F-08 | Process tooling crowds out product | Process docs and agent tooling remain in repo; judgement, not a fix target | #149 (process commit) | UNCONFIRMED (opinion) |
| F-09 | No customer evidence | No external issues or pilot data in repo; design-partner milestone M7 | #96 | OPEN |
| F-10 | Not enterprise-ready | Not re-checked | none found in this pass | UNCONFIRMED |
| F-11 | AI path untested live | `.github/workflows/live-providers.yml` modified in working tree (uncommitted); `tests/live/` script exists per `package.json` | related to working-tree changes | UNCONFIRMED |
| F-12 | Code structure slows change | Opinion; not re-checked | none found | UNCONFIRMED |
| F-13 | Three test harnesses, one fragile | `package.json` still lists `test:unit`, `test:regression`, `test:browser`, `test:e2e`; fragility not re-checked | #151, #150 touch test reporting and browser | UNCONFIRMED |
| F-14 | CI slow and serial | Not re-checked | none found | UNCONFIRMED |
| F-15 | Performance unmeasured on real apps | `measureLargeDomPerformance` exists in `HealingBenchmark.js`; real-app measurement not found | #117 scope | OPEN |

## Items in the audit that a later change may have resolved

- F-07: packaging resolved in `package.json`; registry state not confirmed.
- F-03: storageState support exists in code; coverage not confirmed.

## Items that remain open

- F-01 and F-09 (evidence and customers): see [readiness-dossier.md](readiness-dossier.md).
- F-02: destructive-action policy; confirm #81 state before any claim.
- F-05: confirm the exact CI jobs before changing the workflow (out of scope for this doc).

## Not done in this pass

- No CI run was read for the audit's failing run `43222590739`; its status on current main is UNCONFIRMED.
- Line numbers cited in #154 were not re-verified.
- Issue states for #81, #82 and #96 were not fetched in this pass.

Related: [readiness-dossier.md](readiness-dossier.md), [CAPABILITY-TRUTH-TABLE.md](../CAPABILITY-TRUTH-TABLE.md).
