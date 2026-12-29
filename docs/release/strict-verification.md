# Strict verification (release decision)

Strict verification is a planned, opt-in way to decide whether a release is
supported by complete test evidence. It produces one of three verdicts:
BLOCK, HOLD, or ALLOW.

It is off unless you ask for it with `--require-verified`. Without the flag,
output, report and exit codes are unchanged.

```bash
falcon --plan=plan.json --require-verified --expectation=expect.json
```

Strict mode is not in a published release yet (1.2.2 does not have it).

Code: `src/core/outcome/ReleaseManifest.js` (expectation and records),
`ReleaseDecision.js` (`evaluate`, which returns the verdict), `StrictRun.js`
and `StrictCli.js` (what the command line adds around them).

## Install Falcon outside the repository

A strict run refuses a Falcon that is installed inside the repository it judges,
so the quick start's `npm install --save-dev` does not work here. Install it
globally, with a matching Playwright and browser:

```bash
npm install -g falcon-automation playwright@1.66
playwright install chromium
```

Set options as environment variables, not in a `.env` file: the run refuses a
folder that holds one.

## Running it

You need four things:

1. A saved plan bound to a contract that has been proposed and approved.
2. An expectation file that **you** write. Falcon never generates it: a list it
   produced itself could not catch a requirement that went missing.
3. A git checkout with nothing uncommitted. The expectation names the commit,
   and it must be `HEAD`.
4. A signature of that file made with your own Ed25519 key.

### Approving the contract

The contract says what the journey must prove. Save it as `contract.json`:

```json
{
  "schemaVersion": 1,
  "journeyId": "checkout",
  "requirementId": "CHECKOUT-1",
  "revision": 1,
  "assertions": [
    { "id": "shown-total", "required": true, "check": "valueEquals", "locator": "#total",
      "expected": "4200", "provenance": { "source": "spec", "ref": "CHECKOUT-1" } }
  ]
}
```

Create a plan with `falcon --url=<page> --single-page --save-plan=plan.json`,
then add these to it. The assertions are checked at the `verify` step, which goes
at the end of `scenarios`:

```json
"journey": true,
"contract": "contract.json",
"journeyId": "checkout",
"scenarios": [ ...the saved steps..., { "action": "verify", "description": "Verify" } ]
```

Record and approve the contract:

```bash
falcon --contract-propose=contract.json
falcon --contract-approve=contract.json
```

Both print the digest; `propose` also prints the revision. `approve` shows the
assertions and asks you to type the digest. In a script, pass
`--confirm-digest=sha256:...` instead. In the expectation, `contract` is that
digest and `proposalRevision` is that revision.

Commit `contract.json` and `plan.json` before you write the expectation.
Approvals are kept in `data/outcome-approvals` in the folder you run from, so add
`data/` and `reports/` to `.gitignore`. A run on another machine needs the same
store: pass `--store-root=<absolute path>` to the approve commands and to the
run.

```json
{
  "project": "shop",
  "environment": "staging",
  "expiresAt": "2030-01-31T12:00:00Z",
  "settleMs": 1500,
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

`role` is a name you choose for the user the journey runs as. The example's
`stored-cents` and `no-payment` stand for backend checks in your contract.

`expiresAt` is required and at most 7 days ahead, so an old signature stops
working by itself. Until then it can be used again on the same commit: every
use still has to pass every check against the running application.

`settleMs` (1500 to 60000, default 1500) is how long the page must have been
quiet before it is read. Set it longer than the slowest thing your application
does after loading. No setting can cover a change that happens after the read.

The assertions must be exactly those of the approved contract. A forbidden
effect names one of its `countEquals` or `backendCountEquals` assertions.

### Signing the expectation

Make a key pair once. Keep the private key somewhere Falcon and the code under
test cannot reach, and give runs only the public key.

```bash
node -e 'const c=require("crypto"),fs=require("fs");const k=c.generateKeyPairSync("ed25519");fs.writeFileSync("approval.key.pem",k.privateKey.export({type:"pkcs8",format:"pem"}),{mode:0o600});fs.writeFileSync("approval.pub.pem",k.publicKey.export({type:"spki",format:"pem"}))'
```

Sign after every edit of the expectation:

```bash
node -e 'const c=require("crypto"),fs=require("fs");const [f,key]=process.argv.slice(1);fs.writeFileSync(f+".sig",c.sign(null,Buffer.concat([Buffer.from("falcon-expectation-v1\0"),fs.readFileSync(f)]),fs.readFileSync(key,"utf8")).toString("base64"))' expect.json ~/keys/approval.key.pem
```

Set `FALCON_APPROVAL_PUBLIC_KEY` to the path of the public key. It must be
outside the repository being judged. To rotate or revoke a key, replace the
public key: an expectation signed with the old one is then refused.

### The working tree

The folder must hold exactly the files of the expected commit. Each file is
read and compared with the hashes traced from that commit, so git's index,
ignore rules, filters and replace refs cannot hide a change. Any other file
refuses the run, ignored ones such as `.env` included. Excepted:

- the expectation and its `.sig`, and `reports/`;
- the contract store's own `<journey>/events.jsonl` files (`--store-root`, or
  the default store);
- output folders (`reports`, `data`, `allure-results`, `allure-report`,
  `test-results`, `playwright-report`) at the repository root or the folder you
  run from, when nothing committed lives in them;
- `node_modules` at the root or next to a committed `package.json`.

Falcon itself must be installed outside that repository (`npx`, or a global
install): packages under `node_modules` are not compared, so a copy of Falcon
there could not be trusted. The folder is checked again after the run.

Files are compared byte for byte, so a checkout that rewrites line endings is
refused, and so is a repository with submodules.

The plan must be a committed file.

### Checking the run from CI

`node scripts/ci/verify-current-run.js --plan=... --expectation=...` (in this
repository) starts the strict run and accepts it only if that run wrote an
ALLOW report of its own.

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

## What to do

| Code | Meaning | Next step |
|---|---|---|
| `WRONG_VALUE` | A required value did not match. | Do not release. Fix the application, run again. |
| `FORBIDDEN_EFFECT` | Something that must not happen did. | Do not release. Find what produced it. |
| `NATIVE_FAILURE` | The run itself failed. | Read the failing step. |
| `INCOMPLETE_EVIDENCE` | A required check was not observed. | Make sure its target exists and loads in time. |
| `HEALED_STEP` | A selector needed healing. | Update the selector, commit, sign again. |
| `QUARANTINED_REQUIRED` | A step is quarantined. | Fix the flaky step and lift the quarantine. |
| `INCONCLUSIVE` | A step was skipped or a check could not run. | Read the skipped or unavailable row. |
| `CHANGED_WORKING_TREE` | Files changed while the run was going. | Run again on an untouched checkout. |
| `CHANGED_EXPECTATION` | The expectation changed during the run. | Restore it, sign, run again. |
| `STALE_APPROVAL`, `APPROVAL_UNPROVEN` | The contract approval does not cover this run. | Approve the contract again. |
| `CONFLICTING_EVENT`, `UNKNOWN_EVIDENCE`, `BAD_REPORT_IDENTITY`, `UNSUPPORTED_VERSION`, `NO_CURRENT_REPORT`, `NO_REQUIRED_ASSERTIONS`, `NO_TESTS_RUN`, `MISSING_SHARD` | The evidence does not fit this run. | Run again from a clean checkout; check the expectation. |

## Limits of a strict run

- Only what is in the folder and the commit is checked. Code loaded from
  elsewhere on the machine, and the machine's clock, are trusted.

- One saved plan, one journey, once. `--workers`, `--shard`, `--repeat`,
  `--single-page`, `merge` and several `--plan` flags are refused.
- A quarantined or skipped step anywhere in the plan ends in HOLD at best.
- An optional assertion that fails does not block; only mandatory ones do.
- The report leaves out the expected and actual values of check steps.
- A strict run saves no flakiness state and no run history.
- Before reading the page, a strict run waits for the network to go quiet and
  then for `settleMs`.
- Healing is off. A selector that no longer matches fails the step, and nothing
  is added to locator memory.
- ALLOW needs an observed value for every mandatory assertion. A check that
  could not read its target, or one read twice with different results, ends in
  HOLD.
- In the expectation, `expected` is copied from the contract. Permission checks
  (`visible`, `enabled`, `disabled`, `absent`) have none; leave it out.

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
