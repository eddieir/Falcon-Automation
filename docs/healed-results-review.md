# Healed results: how Falcon reports them

A test that heals itself still passes, and a pass that rests on a repaired selector is not the same as a verified one. Falcon reports them apart so a person decides before go/no-go.

## In each run

`reports/test-report.json` gains a `healing` block when something healed or the healer declined to guess, plus `summary.healed` and `summary.healedUnapproved`.

Each unapproved heal carries `proposedAt` and `waitingMs`. The summary, console line, run history and history CSV carry the oldest wait as `healedUnapprovedOldestWaitingMs`. It is absent or `n/a` when no first-seen time is known.

- **Per heal:** the original and resolved selector, the scenario, the tier (`t2` approved reuse, `t25` matcher accepted, `t3` AI suggestion), the evidence behind it, and the approval state: `approved` (a named person), `approved_unattributed` (shared token, nobody named), `rejected`, `rolled_back` or `unapproved`.
- **Approver:** read from the review stores when the report is written, so a decision made while the run was still going is included, with who and when.
- **Evidence:** a matcher score for `t25`; for `t2` the stored evidence was unchanged; for `t3` the action only succeeded live, there is no matcher evidence, and the report says so.
- **Refusals:** how often the matcher declined (`refusalRate` = refused / (accepted + refused)), counts by reason, and for each case the outcome in that scenario (`escalated_unapproved`, `test_failed`, `unresolved`) and the later decision on any replacement fix. The first 50 cases are listed.
- **Console and dashboard:** the run prints the same totals; the dashboard has "Healed, unreviewed" and "Declined to guess" tiles beside Passed.

## Gate

A run with any heal that lacks a named approver reports PARTIAL instead of PASSED. This is on by default; set `FALCON_REQUIRE_APPROVED_HEALS=0` to opt out and keep the old PASSED.

`verification.level` is unchanged: it grades business correctness, and healing review is its own signal.

## Across runs

Each history record stores `refusals` (refused, noCandidate, escalated, failed, unresolved) and `healReview` (healed, unapproved). `reviewed_pass_rate` is the pass rate excluding passes that rest on an unapproved heal; it is a lower bound, because one scenario can log several heal events. `node scripts/history.js export --format=csv` has the new columns appended after `flags`, blank for older records, and the dashboard history view carries `reviewed_pass_rate`.

## What counts as approved

Only a named person counts. A decision made through the shared dashboard token is `approved_unattributed`: someone approved it, but nobody is accountable, so it still counts as "without a named approver" and trips the gate. Configure `DASHBOARD_IDENTITIES` so approvals carry a name.

## Limits

- Matcher (`t25`) decisions are found by the proposed selector, so two identical proposals share one decision.
- A refusal's outcome is matched by selector and scenario description.
