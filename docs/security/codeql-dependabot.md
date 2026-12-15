# CodeQL on Dependabot PRs (#137)

Complements `codeql-dependabot-policy.md` (classifier, manual checklist, post-merge SLA).

## What changed

`.github/workflows/codeql-dependabot.yml` runs on `pull_request` to `main`, only when the PR author is `dependabot[bot]`. It analyses both configured languages (`javascript-typescript`, `actions`) as a matrix, with `contents: read` only, SHA-pinned actions, no secrets and no `pull_request_target`.

It runs `analyze` with `upload: never`. Default-setup CodeQL owns the repository's Code Scanning configurations, and an advanced-style SARIF upload would be rejected while default setup is enabled. So this workflow does not touch the Code Scanning API. Each matrix leg evaluates its SARIF with `scripts/ci/sarif-severity.js` (see Severity policy) and keeps SARIF as an artifact for 14 days. An always-running aggregate job, `codeql-dependabot-gate`, is the check to require.

Default setup is unchanged. No mirror PRs and no repository setting changes.

## Policy

- `codeql-dependabot-gate` always runs (`needs: analyze`, `if: always()`, decision in `scripts/ci/codeql-dependabot-gate.js`). On non-Dependabot PRs it passes as "not applicable": it makes no claim that CodeQL ran. On Dependabot PRs it passes only if the matrix result is `success`; skipped, cancelled, failure or a missing result fail it.
- A neutral or skipped CodeQL result (including default setup's "2 configurations not found") is not a gate pass. A skipped matrix job is never evidence of analysis.
- If the gate job is absent on a Dependabot PR, fall back to the manual checklist in `codeql-dependabot-policy.md`.

## Severity policy

Evaluated by `scripts/ci/sarif-severity.js`; threshold via `SARIF_MIN_SECURITY_SEVERITY` (default `7.0`).

- Blocks: unsuppressed result with `security-severity` >= 7.0 (GitHub "high"/"critical"); with no score, level `error`; with neither score nor level (conservative: unknown blocks).
- Reported, not blocking: warning/note and scores below 7.0. They appear in the job log and SARIF artifact.
- Suppressed (SARIF `suppressions` with no status or `accepted`) results are counted and do not block. Note the threshold (high, 7.0 or above) is weaker than the earlier "any finding blocks" rule and needs the CTO's written acceptance.
- Missing SARIF, malformed JSON, or no runs fail.
- Rationale: Dependabot bumps rarely introduce new code flow, so blocking on every note/warning would stall routine updates on pre-existing low findings, while high severity must never merge unreviewed. Raise or lower the threshold per the CTO's risk appetite; change is one env value.

## Making the gate required

In the ruleset or branch protection, require the check named `codeql-dependabot-gate` only. Do not require the `CodeQL Dependabot (...)` matrix jobs: they are skipped on human PRs, and a skipped required check counts as passing. The gate job always runs and reports the correct state for both PR types.

## Not verified / needs a human

1. Verify on a real Dependabot PR that both matrix jobs run, finish `success`, and that `init` works alongside default setup. This was not run here; hosted behaviour is unverified.
2. Add `codeql-dependabot-gate` as a required status check (a repository setting; today the ruleset has no required checks). Not done here. Confirm the 7.0 threshold with the CTO.
3. Confirm the `v4.39.7` pinned SHA (`faf3e3d1...`) is acceptable and keep it current via Dependabot.
4. Dependabot PRs get a read-only token; if `init` needs more, the job fails loudly rather than passing.
