# CodeQL on Dependabot PRs (#137)

Complements `codeql-dependabot-policy.md` (classifier, manual checklist, post-merge SLA).

## What changed

`.github/workflows/codeql-dependabot.yml` runs on `pull_request` to `main`, only when the PR author is `dependabot[bot]`. It analyses both configured languages (`javascript-typescript`, `actions`) as a matrix, with `contents: read` only, SHA-pinned actions, no secrets and no `pull_request_target`.

It runs `analyze` with `upload: never`. Default-setup CodeQL owns the repository's Code Scanning configurations, and an advanced-style SARIF upload would be rejected while default setup is enabled. So this workflow does not touch the Code Scanning API. Its job result is the gate: the job fails if SARIF is missing or contains any result, and SARIF is kept as an artifact for 14 days.

Default setup is unchanged. No mirror PRs and no repository setting changes.

## Policy

- The `CodeQL Dependabot (javascript-typescript)` and `CodeQL Dependabot (actions)` jobs must both be `success`.
- A neutral or skipped CodeQL result (including default setup's "2 configurations not found") is not a gate pass. A skipped job (author guard false, or workflow not triggered) is likewise not evidence of analysis.
- If the new jobs are absent on a Dependabot PR, fall back to the manual checklist in `codeql-dependabot-policy.md`.

## Not verified / needs a human

1. Verify on a real Dependabot PR that both matrix jobs run, finish `success`, and that `init` works alongside default setup. This was not run here; hosted behaviour is unverified.
2. Add both job checks as required status checks in branch protection or the ruleset (a repository setting; today the ruleset has no required checks). Note a required check that is skipped on non-Dependabot PRs may need ruleset handling so human PRs are not blocked. Open decisions before requiring them: route the gate through an aggregate job so a skipped job cannot count as a pass, and decide whether low-severity or pre-existing alerts should block Dependabot PRs (the workflow currently fails on any SARIF result).
3. Confirm the `v4.39.7` pinned SHA (`faf3e3d1...`) is acceptable and keep it current via Dependabot.
4. Dependabot PRs get a read-only token; if `init` needs more, the job fails loudly rather than passing.
