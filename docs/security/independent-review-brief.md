# Independent security and quality review brief (#103)

**This brief is not an independent review.** No independent review has occurred. Falcon has no second human reviewer on record. Issue #103 stays open until a qualifying human reviewer completes a review and the owner records risk decisions.

## Reviewed revision

- Reviewed SHA: `________________` (blank until the reviewer is given a fixed revision)
- Branch and base at drafting: `feat/close-open-issues-m6-m9` on `9afa3ad` (not merged)

The reviewer must review one fixed SHA. Findings on a different SHA are not valid for this review.

## Audience

- A human reviewer independent of the Falcon development process.
- The owner, who accepts or rejects risk.
- Release Manager, who records GO, CONDITIONAL GO or NO-GO.

## Scope

In scope:

- Trust and refusal boundaries: locator healing refusal, ambiguous-match refusal, and refusal of unsafe actions.
- Evidence integrity: report generation, exit codes, and history or audit export.
- Secrets handling: `.env` handling, provider keys, and redaction in logs and reports.
- Dashboard authentication (`src/dashboard/index.html`, dashboard auth path).
- CI workflows in `.github/workflows/`, including CodeQL and Dependabot configuration in `.github/workflows/codeql-dependabot.yml`.
- Existing threat models: `docs/security/phase-16-threat-model.md`, `docs/security/phase-17-threat-model.md`.

Out of scope: SaaS vendors, any live third-party sites, and any customer data (none is in the repository).

## Questions for reviewers

1. Can a test run or healing step reach a host other than the configured target or the intended provider?
2. Can an ambiguous locator match cause a click on the wrong element without a refusal or an evidence record?
3. Does a failed step ever appear as a pass in reports, exit codes, or history?
4. Are provider keys, tokens, or cookies ever written to logs, reports, screenshots, history, or the dashboard?
5. Are the dashboard and any API endpoint protected as documented? What is the default when no credential is set?
6. Are CI secrets exposed to pull requests from forks or to untrusted workflow inputs?
7. Are the retention and audit-export behaviours described in the docs accurate for the revision reviewed?
8. Which limitations documented in `README.md` and `docs/CAPABILITY-TRUTH-TABLE.md` are not reflected in the code?

## Evidence the reviewer may use

- The revision and its tests (`npm run test:regression`, `npm run test:unit`). Test results from the reviewer's environment must be recorded with the SHA.
- The CI runs for the reviewed SHA, linked by URL. Do not cite a CI result without a link.
- Existing security documents listed above.

## Findings triage template

Copy one block per finding.

```
ID:            (reviewer ID, e.g. SR-01)
Reviewed SHA:
Severity:      Critical / High / Medium / Low / Info
Area:          (file path and line, or workflow name)
Description:
Reproduction:  (command or steps, with no secrets)
Expected:
Observed:
Evidence:      (log path or CI run URL)
Triage:        Accepted / Duplicate / Not reproduced / Out of scope
Owner decision: Fix before release / Accept risk / Defer (with date)
Regression test: (file name or PENDING)
```

Rules: Critical findings block release. Each accepted risk needs an owner-signed decision. No risk waiver is recorded by this brief.

## Owner risk-decision template

```
Finding ID:
Reviewed SHA:
Risk summary:
Impact if exploited or failed:
Decision: ACCEPT / FIX BEFORE RELEASE / DEFER
Compensating control (if any):
Expiry or review date:
Owner name:       (to be entered by the owner)
Owner signature:  (to be entered by the owner)
Date:
```

This template is not signed. It must not be completed by a maintainer on the owner's behalf.

## Status

| Item | Status |
|---|---|
| Independent reviewer identified | NOT RECORDED |
| Reviewed SHA fixed | NOT RECORDED |
| Review performed | NOT PERFORMED |
| Findings triaged | NOT STARTED |
| Owner risk decisions | NOT RECORDED |

Related: [codeql-dependabot.md](codeql-dependabot.md), [phase-16-owner-acceptance.md](phase-16-owner-acceptance.md).
