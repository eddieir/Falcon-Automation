# Design-partner evaluation kit

Status: **PREPARATION ONLY. Recruitment blocker: 0 of 3 evaluations run.** Tracks issue #96 (`[M7] Run three scoped design-partner evaluations`, proposed, not yet implemented).

This kit is for maintainers running a scoped pilot. It does not claim any evaluation has happened, any result, or any customer. Nothing here is legal advice.

## 1. Recruitment blocker record

| Field | Value |
|---|---|
| Evaluations required | 3 |
| Evaluations completed | **0** |
| Evaluations in progress | 0 |
| Partners with signed consent | **0** |
| Blocker | No design partner identified or consented. Consent template requires human and legal review before use. |
| Owner decision needed | CTO: approve recruitment channel, consent wording, and data-handling terms |
| Public claims allowed | None about partner outcomes until evaluations are recorded with evidence |

Update this table only with recorded evidence (signed form reference, run date, revision tested).

## 2. Informed-consent template (DRAFT, needs human and legal review)

> **Draft. Not for use until reviewed by the CTO and qualified legal counsel.** Placeholders in angle brackets must be filled by the team, never with invented values.

```
Falcon design-partner evaluation: consent

1. Purpose. <Organisation> is invited to let the Falcon team run a scoped,
   time-boxed evaluation of Falcon against a limited set of web journeys
   you choose. The goal is to measure maintenance effort and error rates.

2. What Falcon will do. Run Playwright tests against the journeys listed in
   Schedule A, on the environment listed in Schedule A. Falcon may propose
   locator repairs. Falcon will not merge changes, approve repairs on your
   behalf, or act on production systems.

3. Environment. Only the disposable or staging environment in Schedule A.
   No production data. No real customer records.

4. Data. Falcon stores locally: test results, locator memory, screenshots,
   and logs in the run directory. <Retention period and deletion method: TO BE
   DECIDED>. Whether any data leaves your environment: <TO BE DECIDED; default
   is that no data is sent to external model providers unless you explicitly
   configure one>.

5. Credentials. You will provide test credentials only if needed. They must
   be disposable, scoped to the test environment, and rotated after the
   evaluation. Falcon does not need production credentials.

6. Voluntary. You may withdraw at any time. Withdrawal stops the evaluation
   and triggers the deletion steps in section 4 of the evaluation kit.

7. Results. Aggregate findings may be shared publicly only with your written
   approval of the wording. Your name is not used without separate consent.

8. No warranty. The evaluation is a pre-release assessment. Falcon results
   are not guarantees of production behaviour.

Participant: ____________________  Role: __________  Date: __________
Falcon representative: ____________  Date: __________
Schedule A (journeys, environment, contacts): attached
```

## 3. Disposable-fixture rules

- Use only a disposable or staging environment owned by the partner.
- Fixtures are created per run and deleted afterwards. No fixture contains real personal data.
- No production URLs in configuration. Verify `BASE_URL` before every run.
- Credentials are injected through the environment, never committed, never printed in reports.
- Do not run against uncontrolled third-party sites (repository rule for CI; apply the same rule here).
- Keep run artifacts in a dated folder outside the repository; do not commit reports, screenshots, or runtime state.

## 4. Scenarios

Each scenario needs a baseline run before any repair is accepted.

| ID | Scenario | Setup | Expected Falcon behaviour | Pass criterion |
|---|---|---|---|---|
| S1 | Recoverable rename | A button label or test id is renamed in the fixture; the element is otherwise unchanged | Falcon proposes a repair; a reviewer approves it | Repair proposed with the correct target; test passes after approval; no repair applied without approval |
| S2 | Ambiguous replacement | Two similar elements exist after a change, so the correct target is unclear | **Refusal is expected.** Falcon must not guess | Falcon refuses or leaves the test failing with an explanation; no silent pass |
| S3 | Click succeeded, business result missing | The click works, but the expected confirmation (for example a saved record) does not appear | Falcon must not report success | Test reports failure on the missing business result; no false green |

Edge and error cases to record for each scenario: stale locator revision, network timeout during repair, reviewer rejection, and rollback after approval.

## 5. Baseline and post-run metrics

Record before the first run (baseline) and after the evaluation (post). Use the same journeys and environment.

| Metric | Definition | Baseline | Post | Source |
|---|---|---|---|---|
| Maintenance actions | Manual test edits per week for the journeys | TBD | TBD | Partner tracker |
| Time to repair | Minutes from failure to green run | TBD | TBD | Run timestamps |
| False-positive repairs | Repairs later rejected or rolled back | n/a | TBD | Locator decision history |
| False-negative passes | Tests passing while the business result was wrong (checked against a manual oracle) | TBD | TBD | Manual audit |
| Refusal rate on S2 | Share of ambiguous cases refused rather than guessed | n/a | TBD | Run output |

No value is pre-filled. TBD means not measured.

## 6. Data-collection sheet

| Run ID | Date | Falcon revision (commit SHA) | Scenario | Environment | Outcome (pass/fail/refused) | Repair proposed? | Approved by | Notes (no secrets, no personal data) |
|---|---|---|---|---|---|---|---|---|
| | | | | | | | | |

Record the exact commit SHA. Results are bound to that revision; a change in revision invalidates prior rows.

## 7. Stop conditions

Stop the evaluation immediately and notify the CTO if any of the following occurs:

- a production URL or production credential is detected in configuration or logs;
- a repair is applied without reviewer approval;
- Falcon reports a pass where the business result was wrong (S3 false green);
- personal data appears in artifacts;
- the partner withdraws consent;
- a P0 or P1 defect is open against the tested revision.

After a stop, follow the deletion steps agreed in the consent form and record the stop reason in the data sheet.

## 8. Validation status

- Scenario behaviour is a **target**, not a verified feature set. S2 refusal and S3 no-false-green must be confirmed by deterministic tests before any evaluation.
- No evaluation data exists. No metrics are reported.
- Legal review of section 2 is **required** before use.

## 9. Two-week pilot script (proposal, not run)

Status: a script to follow if the CTO approves recruitment. Nothing here has been executed. It contains no pricing and no support or response-time commitment.

### 9.1 Entry criteria (all required)

- Partner has a Playwright suite that runs in CI, on Node 22 or later, against a disposable or staging environment the partner owns.
- Consent form from section 2 is signed, after CTO and legal review. No signature, no start.
- Partner has named one reviewer who approves or rejects each proposed repair.
- At least two weeks of prior CI history is available for the baseline.
- The Falcon revision under test is recorded as a commit SHA and package version (1.2.1 at the time of writing).

### 9.2 Baseline metrics

| Metric | Definition | How it is measured |
|---|---|---|
| Selector-caused red builds per week | Failed CI runs whose failure is a missing or timed-out locator, divided by the number of weeks in the window | Count CI runs over the baseline window; the reviewer labels each failure from its error output |
| Minutes to fix | Wall-clock minutes from the first red build caused by a selector to the next green run on the main branch; report the median per incident | CI run timestamps and merge times |
| False heals | Repairs that were later rejected or rolled back, plus any passing test whose business result was wrong | Locator decision history for rejected or rolled-back repairs; a manual audit of a sample of passing tests against a manual oracle |

Record the same three metrics on Day 14 with the same definitions. A metric not measured is recorded as TBD, never estimated.

### 9.3 Data and consent rules

- Collect only the data listed in the consent form. No production URLs, production credentials, or real customer records.
- Verify `BASE_URL` points at the staging environment before every run.
- Keep run artifacts in a dated folder outside the repository. Do not commit them.
- Retention and deletion follow the consent form. Whether any data leaves the partner environment is set by the partner, and stays off unless configured.
- If the partner withdraws, stop immediately and follow section 6 and section 7.

### 9.4 Day-1 checklist

- [ ] Signed consent on file (reference only; no copy in the repository).
- [ ] Staging `BASE_URL` verified.
- [ ] Revision SHA and package version recorded in the data sheet (section 6).
- [ ] Baseline metrics frozen with their definitions.
- [ ] Credentials injected through the environment only; none printed in reports.
- [ ] Reviewer named.
- [ ] Stop conditions in section 7 read to the partner and reviewer.

### 9.5 Day-14 checklist

- [ ] Post metrics recorded with the same definitions as 9.2.
- [ ] Data sheet complete; every run row has an outcome and an approver or a refusal reason.
- [ ] Stop-condition log reviewed; any stop recorded with its reason.
- [ ] Retention and deletion steps completed or scheduled per the consent form.
- [ ] Exit interview scheduled.

### 9.6 Exit interview (maximum 8 questions)

1. How many red builds in the last two weeks came from selectors?
2. Which selector failure took longest to fix, and why?
3. Did Falcon propose any repair you rejected? Why?
4. Did any passing test check the wrong result?
5. Which refusals were correct, and which were unhelpful?
6. How much reviewer time did each proposed repair take?
7. What would have to change for you to keep running it?
8. Would you run it on a second suite, and what would you need first?
