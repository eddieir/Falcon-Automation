# Strict verification (release decision)

Strict verification is a planned, opt-in way to decide whether a release is
supported by complete test evidence. It produces one of three verdicts:
BLOCK, HOLD, or ALLOW.

It is off unless you ask for it with `--require-verified`. Without the flag,
output, report and exit codes are unchanged.

```bash
falcon --plan=checkout.plan.json --require-verified --expectation=expect.json
```

Code: `src/core/outcome/ReleaseManifest.js` (expectation and records),
`ReleaseDecision.js` (`evaluate`, which returns the verdict), `StrictRun.js`
and `StrictCli.js` (what the command line adds around them).

## Running it

You need three things:

1. A saved plan bound to a contract that has been proposed and approved.
2. An expectation file that **you** write. Falcon never generates it: a list it
   produced itself could not catch a requirement that went missing.
3. A git checkout. The expectation names the commit, and it must be `HEAD`.

```json
{
  "project": "shop",
  "environment": "staging",
  "commit": "<git rev-parse HEAD>",
  "journeys": [{
    "journeyId": "checkout",
    "role": "buyer",
    "contract": "sha256:<digest of the approved contract>",
    "proposalRevision": 1,
    "assertions": [
      { "id": "stored-cents", "mandatory": true, "expected": 4200 },
      { "id": "no-payment", "mandatory": true, "expected": 0 }
    ]
  }],
  "forbiddenEffects": [{ "id": "no-payment" }]
}
```

The assertions must be exactly those of the approved contract. A forbidden
effect names one of its `countEquals` or `backendCountEquals` assertions.

| Exit | Meaning |
|---|---|
| 0 | ALLOW |
| 1 | The run itself failed. The decision is still printed; it never turns this green. |
| 2 | Refused before the run: bad or missing input, wrong commit, unsupported mode. |
| 3 | HOLD |
| 4 | BLOCK |

A refused input, a crash or a killed process leaves no
`reports/test-report.json`: the previous one is removed at the start of every
strict run, and the new one is written whole. Copy a report you want to keep.

The same decision block (decision, reason codes, verification level and
assertion counts, no values) appears in the terminal, in `strictDecision` in the
report, on the dashboard and, when `GITHUB_STEP_SUMMARY` is set, in the CI job
summary. A Playwright test can attach it with
`AllureDecision.attach(testInfo, report)`.

## Limits of a strict run

- One saved plan, one journey, once. `--workers`, `--shard`, `--repeat`,
  `--single-page`, `merge` and several `--plan` flags are refused.
- A quarantined or skipped step anywhere in the plan ends in HOLD at best.
- An optional assertion that fails does not block; only mandatory ones do.
- The report leaves out the expected and actual values of check steps.
- Healing is off. A selector that no longer matches fails the step, and nothing
  is added to locator memory.
- ALLOW needs an observed value for every mandatory assertion. Form values,
  counts and `backend:state` checks report one. Other checks, such as
  `moneyEquals`, `textEquals` or `pathEquals`, do not yet, so a contract that
  requires one ends in HOLD. So does a value that changes while it is read.

## Concepts

**Expectation.** What a release must prove. You build it with
`buildExpectation(input)`. It returns `{ ok: true, expectation }` or
`{ ok: false, code: "MALFORMED" }`. It never throws.

Required input fields:

- `project`, `environment`, `commit`, `runId`: tokens (letters, digits, `.`, `_`, `:`, `-`; 1 to 128 characters).
- `attempt`: positive integer.
- `shards`: non-empty list of unique positive integers.
- `journeys`: list. Each journey has `journeyId`, `role`, `contract` (tokens), `proposalRevision` (positive integer), `shard` (must be one of `shards`), and `assertions`.
- Each assertion has `id` (token), `mandatory` (boolean), and `expected` (integer or token).
- `forbiddenEffects` (optional): list of `{ id }`.

Journey and assertion IDs must be unique. The returned expectation is frozen
and carries `expectationDigest`, a SHA-256 of its canonical JSON.

**Evidence record.** A test run reports records. A record is checked with
`validateRecord` (or `buildRecord`, which does the same thing). Every record
carries `v: 1`. There are two kinds:

- `kind: "assertion"`: identity fields, `shard`, `role`, `journey`, `assertion`,
  `contract`, `proposalRevision`, `status` (`pass` or `fail`), and an optional `observed`
  value (integer or token).
- `kind: "forbidden_effect"`: identity fields, `shard`, `effect` (token), and
  `observed` (a non-negative integer count).

Records must match the expectation's identity (`project`, `environment`,
`commit`, `runId`, `attempt`). Limits: 2000 records per evaluation, 1 MiB per
record, nesting depth 4, unknown fields and `__proto__`/`constructor`/`prototype`
keys rejected. Identical duplicates are ignored. Two records with the same
identity but different content are a conflict, and neither copy is trusted.

## Evaluate inputs

`evaluate({ expectation, records, expectationStamp, legacy, approvals, quarantined, now })`

- `expectation`: the object from `buildExpectation`. The evaluator rebuilds it
  from its body and never trusts a digest you pass in.
- `records`: the raw records from the run. The evaluator runs its own ingest step.
- `expectationStamp`: the digest the run was started against. It must equal the
  recomputed digest.
- `legacy`: the existing technical result, with `runId`, `commit`, `verification`
  (the aggregate object), and optionally `result` (`PASSED`, `FAILED`, `PARTIAL`, or
  `NO_TESTS_RUN`).
- `approvals` (optional): list of approvals. Each needs `journeyId`,
  `expectationDigest`, `commit`, `runId`, `proposalRevision` (positive integer),
  and `issuedAt` (a number not later than `now`).
- `quarantined` (optional): a Set or array of entries that mark an assertion as quarantined.
- `now`: a finite number. If it is missing, the result is HOLD.

The result is `{ decision, reasons, expectationDigest, runId }`. Reasons are
sorted. The result never includes observed or expected values.

## Verdicts

The strongest verdict wins: BLOCK over HOLD over ALLOW. All reasons are
collected and sorted. ALLOW means no reason was raised. That requires every mandatory assertion
present, matching, and passing; every forbidden effect observed at zero on
each shard that expects it; a fresh expectation; a passing legacy result for
the same run and commit; and one exact approval per journey that has mandatory assertions.

### BLOCK reasons

| Reason | When it fires |
|---|---|
| `WRONG_VALUE` | A mandatory assertion has status `fail`, or status `pass` with an observed value that differs from `expected`. |
| `NATIVE_FAILURE` | The legacy verdict is `FAILED`, its `result` is `FAILED`, or any per-journey entry is `FAILED`. |
| `FORBIDDEN_EFFECT` | A forbidden effect was observed more than zero times. |
| `CHANGED_EXPECTATION` | `expectationStamp` is missing or does not match the recomputed digest. |
| `BAD_REPORT_IDENTITY` | The legacy `runId` or `commit` differs from the expectation, or a record's identity or shard does not match. |
| `NO_CURRENT_REPORT` | There is no legacy result, or it is malformed. |
| `CONFLICTING_EVENT` | Two records share an identity but differ in content. |
| `UNKNOWN_EVIDENCE` | A record names a journey, assertion, effect, or contract that the expectation does not contain, or has status `observed`. |

### HOLD reasons

| Reason | When it fires |
|---|---|
| `INCOMPLETE_EVIDENCE` | A mandatory assertion or a forbidden effect has no record, or a record was rejected for a reason other than identity or unknown evidence (for example malformed or too large). |
| `NO_REQUIRED_ASSERTIONS` | The expectation has no mandatory assertions. |
| `QUARANTINED_REQUIRED` | A mandatory assertion is in the quarantine list. |
| `MISSING_SHARD` | A shard that has a mandatory journey or a forbidden-effect observer has no evidence. |
| `STALE_APPROVAL` | Approvals exist for a journey, but only for an older `proposalRevision`. |
| `APPROVAL_UNPROVEN` | A journey with mandatory assertions has no matching approval, or more than one exact match. |
| `INCONCLUSIVE` | The legacy result is not a clear pass. The legacy result covers fewer journeys than the expectation requires. The expectation is invalid, or `now` is missing. The evaluator hit an internal error. |
| `UNSUPPORTED_VERSION` | A record declares a version this release cannot read. |

A HOLD is not a pass. It means the evidence is not enough to decide.
## Limits for callers

- **No memory across attempts.** `evaluate` judges one expectation and one set of
  records. It does not know about earlier attempts. The caller must pick the
  current attempt's inputs. A passing result from an older attempt must not stand in for the current run.
- **Approvals are not signed.** Approvals are matched on plain fields such as
  journey, digest, commit, run, and revision. Load approvals only from a server-side
  store you control. Do not accept them from an untrusted client.
- **Records can hold raw values.** `observed` and `expected` can carry the
  actual values from a test. Do not persist raw records as-is. Redact or
  reduce them before writing to logs, reports, or CI artifacts.
- **A verdict covering fewer journeys holds.** If the legacy result counts fewer
  business-verified journeys than the expectation requires, the result is HOLD
  with `INCONCLUSIVE`. A partial run cannot be turned into ALLOW.
- **Quarantine only adds HOLD.** It never removes a BLOCK or creates an ALLOW.
