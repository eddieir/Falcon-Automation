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
   is named here as a known, accepted limitation of Option D, not hidden.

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

## Acceptance status (F6)

**#137 stays OPEN.** This change delivers the classifier, its negative
controls, and this documented policy with tradeoffs — it does not close
F6. Closing F6 requires one of:

- a **real Dependabot PR** against this repository showing both the
  `javascript-typescript` and `actions` CodeQL analyses actually complete
  (not neutral) against that PR's head SHA, or
- the **CTO approving this policy** (Option D: classifier + post-merge
  verification + explicit non-pass on neutral) as the accepted mitigation,
  with the stated pre-merge gating limitation on record.

## Exact CTO decision required

Approve, reject, or request changes to Option D (classifier-based
non-binding gate + post-merge verification on `main`, neutral/skipped never
treated as pass) as the accepted interim policy for the Dependabot/CodeQL
default-setup gap, **given that**:

- Option A (advanced setup) is not being authorized in this change, and
- no real Dependabot PR evidence has yet been produced to close F6 the
  other way.

If the CTO instead wants Option A pursued, that requires a separate,
explicitly authorized repository-setting change outside this task's scope.
