# Falcon Automation

**Self-healing browser tests with reviewable recovery, built on Playwright.**

Falcon explores a web app, generates interaction scenarios from the live page and runs them. When a locator breaks, it looks for the same element using evidence from earlier runs, declines to guess when the match is unclear, and records each repair as a proposal that a person approves before it is reused. No API key is needed.

Technical preview · Node.js 22+ · Apache 2.0

## What's new in 1.2.2

Changes since 1.2.1. **Some defaults changed**, although this is a patch version.

**Behaviour changes**

- **Unapproved repairs now hold the run.** A pass that rests on a repair nobody approved is PARTIAL and exits 1. `FALCON_REQUIRE_APPROVED_HEALS=0` keeps the old behaviour.
- **An approval counts only when it names a person.** With `DASHBOARD_RBAC_MODE=off`, dashboard approvals do not clear the run.
- **Approving an AI-inferred fix needs a reason**, on the command line and in the dashboard. Locator approvals take an optional note.
- **Command-line decisions are recorded as `FALCON_ACTOR`** or `cli:<os user>`, so the bulk-approval limit applies per person.
- **`playwright` is a peer dependency** (1.65 or 1.66), so your own `@playwright/test` is not duplicated.
- **Optional packages** for the dashboard, database, AI, import and Allure features are left out by `--omit=optional`, and each feature names what it needs.

**Added**

- **`/#token=` dashboard sign-in**, which keeps the token out of request URLs and says so when sign-in fails.
- **A two-number healing benchmark**: recovery when a control moved, and false passes when it is gone and a look-alike remains. On three apps Falcon's team did not write, 0 of 30 moved controls were healed and 0 of 30 look-alikes accepted.

**Fixed**

- A same-label look-alike is no longer clicked on the first try when stored evidence contradicts it, and the run summary counts these. An identical look-alike is still clicked.
- The optional note on a dashboard locator approval is no longer dropped.

**Project**

- Playwright 1.66.1 and openai 7.79.0.
- The dashboard server code is split into smaller modules with no behaviour change, lint runs in CI, one runner reports every unit check, and the scheduled live-provider check shows as skipped when no keys are set.

Upgrading: read [the 1.2.2 changelog](https://github.com/eddieir/Falcon-Automation/blob/main/CHANGELOG.md#122-safer-defaults-lighter-install) first.

## Quick start

```bash
npm install --save-dev falcon-automation
npx playwright install chromium
npx falcon-automation --url=https://staging.example.com --max-pages=5
```

Run it against a local, staging or disposable environment, not production. Falcon writes `reports/` and `data/` to the folder you run it in, so add both to your `.gitignore`. Settings can go in a `.env` file there, except for a strict run (see below).

## Safe by default

Falcon skips controls that look destructive (delete, pay, submit, sign out and the like) and every form submit button. This is a heuristic on visible names, not a guarantee. `--interaction=read-only` only follows links. [Interaction modes](https://github.com/eddieir/Falcon-Automation#safe-interaction-by-default)

## What you get

- A crawl with generated scenarios, and the reason for every page left untested
- Locator recovery for clicks, text entry and dropdowns, with approve, reject and rollback
- Flaky-scenario tracking and run history
- A live dashboard (`--dashboard`), JSON reports and CI-friendly exit codes. Approving or rejecting in the dashboard needs [`DASHBOARD_IDENTITIES`](https://github.com/eddieir/Falcon-Automation/blob/main/docs/technical-reference.md#dashboard-roles). The review command line and reports need a [repository checkout](https://github.com/eddieir/Falcon-Automation#readme)
- Parallel workers and sharding

Generated scenarios check that interactions work. You still define the business assertions that prove a journey is correct.

After a run, the CLI prints a `Business verification — <level> · N required assertions` line under `Test Run Complete`. The level says what was checked:

- `BUSINESS_VERIFIED`: every required business assertion passed.
- `INTERACTION_ONLY`: the interactions completed, but no business outcome was verified.
- `UNVERIFIED`: the business outcome could not be verified.
- `FAILED`: a required business assertion or interaction failed.

`PASSED` alone does not mean a business outcome was checked. Check the verification level and the required assertion count.

To gate a release, add `--require-verified --expectation=<file>` to a saved-plan run. It ends in `ALLOW` (exit 0), `HOLD` (3) or `BLOCK` (4), using an expectation file you write and sign. It needs Falcon installed outside the repository (not the `--save-dev` install above), an approved contract, a checkout matching the commit with no `.env` file, an expiry in the file and `FALCON_APPROVAL_PUBLIC_KEY`. See [strict verification](https://github.com/eddieir/Falcon-Automation/blob/main/docs/release/strict-verification.md) for the file format, signing and limits.

## Common options

```bash
npx falcon-automation --help
```

- **Sign in first:** [authenticated applications](https://github.com/eddieir/Falcon-Automation#authenticated-applications)
- **Optional AI recovery:** [bring your own provider](https://github.com/eddieir/Falcon-Automation#optional-ai-bring-your-own-provider) (OpenAI, Anthropic, Gemini, Azure OpenAI or OpenAI-compatible)

## Learn more

[Full documentation](https://github.com/eddieir/Falcon-Automation#readme) · [Demo video](https://github.com/eddieir/Falcon-Automation#see-falcon-in-action) · [Architecture](https://github.com/eddieir/Falcon-Automation/blob/main/docs/ARCHITECTURE.md) · [Issues](https://github.com/eddieir/Falcon-Automation/issues)
