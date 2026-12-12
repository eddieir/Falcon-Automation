# CodeQL / Dependabot classification gate and alternative policy (#137)

## Established facts (this repository, as of this review)

- CodeQL runs under the GitHub **default setup** (languages: `actions`,
  `javascript-typescript`; default query suite; weekly schedule).
- Dependabot security-update PRs receive a **neutral** `CodeQL` check whose
  text reads "2 configurations not found" rather than a `success` or
  `failure` conclusion.
- The repository's main branch ruleset has **no required status checks**
  (only "restrict deletions" and "require linear history / no force-push"
  style rules) — so nothing currently blocks merge on CodeQL's conclusion
  either way, neutral or otherwise.
- Switching from default setup to an **advanced** (workflow-based) CodeQL
  setup is a repository *setting* change (Settings -> Code security ->
  Code scanning), not purely a workflow-file change, and is **not
  authorized** under this task's scope.

## Why default setup produces a neutral check on Dependabot PRs

GitHub's default CodeQL setup is configured against the default branch and
runs as a scheduled/push analysis owned by GitHub, not as a workflow file
in the repo. Dependabot PRs run with a restricted token and, depending on
repository configuration, may not trigger (or may only partially trigger)
that managed analysis for the PR's merge commit, which is reported back as
a neutral "configurations not found" check rather than an actual pass or
fail. This is a known interaction between default-setup CodeQL and
Dependabot/fork-originated PRs, not a bug in this repo's workflow.

## Options evaluated

| Option | Description | Verdict |
|---|---|---|
| A. Switch to advanced setup with a pinned, hardened workflow | Gives us a real check-run with a verifiable conclusion on every PR, including Dependabot's. | **Rejected for this task**: requires a repository setting change (disable default setup) that is explicitly out of this task's authorization. Also risks a transition window with no analysis if misconfigured. |
| B. Add a second, parallel CodeQL workflow file alongside default setup | Would let us keep default setup and add our own gated workflow. | **Rejected**: GitHub does not allow both default-setup CodeQL and a repo workflow analyzing the same languages without conflict/duplicate-config errors — this is the same "2 configurations not found" class of problem, now for our own workflow too. |
| C. Require the Dependabot PR to carry a mirror PR with a real push-triggered CodeQL run | Would produce real evidence without repo-setting changes. | **Rejected out of scope**: task constraints forbid a mirror PR, dependency bump, or synthetic evidence. |
| D. Build a classifier that treats neutral as an explicit non-pass, and rely on post-merge verification on `main` (where default-setup CodeQL does run a real analysis) | No setting change; makes the gap visible and auditable instead of silently accepted. | **Recommended** (see below). |

## Recommended alternative (Option D)

1. **Classifier** (`scripts/ci/codeql-gate.js`, shipped with this change):
   a pure function that reduces a check-run's `status`/`conclusion`/`output`
   fields to `PASS` or `FAIL`, with `neutral` (including the specific
   "configurations not found" text) and `skipped` always classified as
   `FAIL`, never as an implicit pass. Stale evidence (check recorded
   against a different SHA than the PR's current head) and missing/absent
   check data are also `FAIL`. A `success` conclusion additionally requires
   every expected language to be present in the recorded analysis
   (`PARTIAL_LANGUAGE` otherwise).
2. **Documented limitation, not silently accepted**: because the repo's
   ruleset has no required status checks, this classifier is **advisory
   only** today — it cannot itself block a merge. Making it binding would
   require either (a) adding a required check to the ruleset (a repository
   setting change, same authorization boundary as Option A), or (b) running
   it as a required workflow job that re-queries the check-run API and
   fails CI accordingly. Neither is enacted by this change.
3. **Post-merge verification**: because default-setup CodeQL does run a
   full analysis against `main` after merge (not gated by the PR's neutral
   check), a Dependabot PR's actual code is analyzed shortly after merge.
   This is strictly weaker than pre-merge gating — a vulnerable or
   malicious dependency bump could merge before analysis completes — and
   is named here as a known limitation of Option D, not hidden. Whether this limitation is acceptable is a CTO decision and is pending; nothing in this document records it as accepted.

## Negative-control test matrix (implemented)

`tests/unit/ci-codeql-gate.check.js` asserts, for the classifier above:

- success with both expected languages present → `PASS`.
- neutral, including the literal "configurations not found" text → `FAIL`
  (distinct reason `NEUTRAL_CONFIG_NOT_FOUND`).
- generic neutral (no matching text) → `FAIL` (`NEUTRAL`).
- `skipped` → `FAIL` (`SKIPPED`), never a pass.
- `failure` → `FAIL` (`FAILURE`).
- stale (head SHA mismatch vs. expected) → `FAIL` (`STALE`), even when the
  recorded conclusion is `success`.
- missing/absent check entirely → `FAIL` (`MISSING`).
- partial language coverage (`success` but only one of two expected
  languages present) → `FAIL` (`PARTIAL_LANGUAGE`).
- `classifyAll` reduces a set of check-runs to `FAIL` if any one entry is
  not a `PASS`, and to `FAIL` (not silently `PASS`) on an empty/missing
  entry list.

## Mandatory pre-merge human verification checklist (interim, until F6 closes)

Because the classifier above is advisory only (the ruleset has no required
check), every Dependabot PR on this repository must be manually checked
against this list before a human merges it. None of these steps are
automated by this change; they are a documented manual control.

1. Open the PR's dependency diff (the version bump itself) and read it —
   confirm the package, the old/new version range, and that nothing beyond
   the dependency bump (e.g. an unrelated lockfile/workflow change) rode
   along in the same PR.
2. Run `npm audit` (or equivalent) locally or in a scratch checkout against
   the PR's lockfile and record the result (pass/fail and any advisory ids).
3. Confirm this repository's own CI (`.github/workflows/ci.yml`, not
   CodeQL) is green on the PR's head SHA.
4. Explicitly record the CodeQL check's classification for this PR
   (`PASS`/`FAIL` and reason, from `scripts/ci/codeql-gate.js`), evaluated
   against the PR's exact current head SHA (not a prior push). **Only one
   `FAIL` reason may proceed to merge via the alternative evidence
   procedure below: `NEUTRAL_CONFIG_NOT_FOUND`** — the documented,
   established-fact gap where code scanning is not configured to run
   against this PR (see "Established facts" above). A `NEUTRAL_CONFIG_NOT_FOUND`
   result is **not** a successful analysis and must never be recorded or
   described as one; it is an absence of analysis, mitigated only by the
   manual steps and post-merge SLA in this document.
   **Every other `FAIL` reason BLOCKS merge** and the alternative evidence
   procedure does not apply to it:
   - `FAILURE` (an actual completed analysis reporting a finding),
   - any unresolved blocking CodeQL alert on the PR's head SHA,
   - `PARTIAL_LANGUAGE`, generic `NEUTRAL`, `SKIPPED`, `STALE`, or `MISSING`,
   - an `npm audit` (or equivalent) failure from step 2 that has not been
     explicitly risk-accepted in writing by the human repository owner or
     the CTO before merge. "Security" as a role cannot grant this
     acceptance; it must be a named human with that authority.
   A blocked PR stays blocked until the underlying finding/alert/audit
   failure is resolved, explicitly accepted by the human repository owner
   or the CTO with a written justification, or the dependency bump is
   dropped — whichever happens first; none of these outcomes is silently
   overridden by this checklist.
5. Only once steps 1-4 are each recorded, and step 4 shows either `PASS` or
   the single permitted `NEUTRAL_CONFIG_NOT_FOUND` exception, does a human
   merge the PR.

### Alternative evidence to attach to the PR or merge record

This evidence procedure is the approved substitute **only** for the
documented `NEUTRAL_CONFIG_NOT_FOUND` configuration gap. It does not apply
to, and must never be used to wave through, an actual `FAILURE`
conclusion, an unresolved blocking alert, or an unaccepted dependency-audit
failure — those block merge per step 4 above regardless of what evidence
is attached.

- The dependency diff review notes (step 1).
- The `npm audit` (or equivalent) result (step 2), including the exact
  command run and its output/exit code, and, if a failure was explicitly
  risk-accepted, the written acceptance and who gave it.
- The CI run URL/result for the PR's head SHA (step 3).
- The CodeQL classifier output for the PR (step 4): check-run
  status/conclusion, reason code, and the exact SHA it was evaluated
  against — verified to equal the PR's current head SHA, not a prior one.

### Post-merge CodeQL analysis and remediation/rollback SLA

Default-setup CodeQL analyzes `main` after merge (see "Post-merge
verification" above). This change adds the following SLA on that result:

- The post-merge CodeQL run against `main` must be checked within **1
  business day** of the Dependabot PR merging.
- If that run reports a new `failure`/alert attributable to the merged
  dependency bump: open a tracking issue within the same business day, and
  either (a) revert the merge commit, or (b) apply and merge a fix,
  whichever is faster, within **3 business days** of the alert.
- If the post-merge run itself comes back neutral/skipped (the same
  default-setup gap as pre-merge), that is logged as a recurrence of the
  known limitation, not treated as a pass, and escalated to whoever owns
  the CodeQL setting decision (Option A above) rather than re-attempted
  silently.

## Acceptance wording (exact)

The criterion **"documented alternative in place"** for #137 is met only
after both Security and DevOps have independently accepted this document
(Option D, the checklist, the evidence list, and the SLA above) as the
interim policy. Neither this document nor its acceptance is a claim that
Dependabot PRs actually receive a completed pre-merge CodeQL analysis on
this repository — they do not, per the "Established facts" section above.
Acceptance of this document records an agreed manual mitigation for a known
gap; it does not retroactively assert that gap away. In particular,
`NEUTRAL_CONFIG_NOT_FOUND` is recorded as a non-pass with a mitigating
procedure, never as a successful analysis; a real `FAILURE`, an unresolved
blocking alert, or an unaccepted dependency-audit failure are not covered
by this alternative-evidence procedure at all and block merge outright.

## Acceptance status (F6)

**#137 stays OPEN.** This change delivers the classifier, its negative
controls, and this documented policy with tradeoffs — it does not close
F6. Closing F6 requires one of:

- a **real Dependabot PR** against this repository showing both the
  `javascript-typescript` and `actions` CodeQL analyses actually complete
  (not neutral) against that PR's head SHA, or
- the **CTO approving this policy** (Option D: classifier + post-merge
  verification + explicit non-pass on neutral) as the interim mitigation,
  with the stated pre-merge gating limitation on record.

## Exact CTO decision required

Approve, reject, or request changes to Option D (classifier-based
non-binding gate + post-merge verification on `main`, neutral/skipped never
treated as pass) as the interim policy for the Dependabot/CodeQL
default-setup gap, **given that**:

- Option A (advanced setup) is not being authorized in this change, and
- no real Dependabot PR evidence has yet been produced to close F6 the
  other way.

If the CTO instead wants Option A pursued, that requires a separate,
explicitly authorized repository-setting change outside this task's scope.
