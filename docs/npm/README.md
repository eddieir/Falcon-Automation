# Falcon Automation

**Self-healing browser tests with reviewable recovery, built on Playwright.**

Falcon explores a web app, generates interaction scenarios from the live page and runs them. When a locator breaks, it looks for the same element using evidence from earlier runs, declines to guess when the match is unclear, and records each repair as a proposal that a person approves before it is reused. No API key is needed.

Technical preview · Node.js 22+ · Apache 2.0

## What's new in 1.2

- **Reviewable repairs.** Every approval, rejection and rollback is recorded with the person who made it, how long the repair waited, and whether it was later undone. Rejections need a reason, proposals older than 30 days expire, and bulk approval is limited by default.
- **Healed passes are not verified passes.** Reports list each healed step with its evidence and approval state, and `FALCON_REQUIRE_APPROVED_HEALS=1` turns a pass resting on unapproved repairs into PARTIAL.
- **Roles on the dashboard.** Viewer, reviewer, approver and admin, set with [`DASHBOARD_IDENTITIES`](https://github.com/eddieir/Falcon-Automation/blob/main/docs/technical-reference.md#dashboard-roles).
- **A redesigned dashboard.** Left navigation (Overview, Tests, Healing review, Flaky tests, Coverage, History), a status donut, a "needs attention" list, result filters and a light theme.
- **Safer repairs.** Falcon refuses to repair to a look-alike when the original control was removed or hidden, and a new test suite checks it.

Upgrading from 1.1.x: see the [changelog](https://github.com/eddieir/Falcon-Automation/blob/main/CHANGELOG.md#120-review-accountability).

## Quick start

```bash
npm install --save-dev falcon-automation
npx playwright install chromium
npx falcon-automation --url=https://staging.example.com --max-pages=5
```

Run it against a local, staging or disposable environment, not production. Falcon writes `reports/` and `data/` to the folder you run it in, so add both to your `.gitignore`. Settings can go in a `.env` file there.

## Safe by default

Falcon skips controls that look destructive (delete, pay, submit, sign out and the like) and every form submit button. This is a heuristic on visible names, not a guarantee. `--interaction=read-only` only follows links. [Interaction modes](https://github.com/eddieir/Falcon-Automation#safe-interaction-by-default)

## What you get

- A crawl with generated scenarios, and the reason for every page left untested
- Locator recovery for clicks, text entry and dropdowns, with approve, reject and rollback
- Flaky-scenario tracking and run history
- A live dashboard (`--dashboard`), JSON reports and CI-friendly exit codes. Approving or rejecting in the dashboard needs [`DASHBOARD_IDENTITIES`](https://github.com/eddieir/Falcon-Automation/blob/main/docs/technical-reference.md#dashboard-roles). The review command line and reports need a [repository checkout](https://github.com/eddieir/Falcon-Automation#readme)
- Parallel workers and sharding

Generated scenarios check that interactions work. You still define the business assertions that prove a journey is correct.

## Common options

```bash
npx falcon-automation --help
```

- **Sign in first:** [authenticated applications](https://github.com/eddieir/Falcon-Automation#authenticated-applications)
- **Optional AI recovery:** [bring your own provider](https://github.com/eddieir/Falcon-Automation#optional-ai-bring-your-own-provider) (OpenAI, Anthropic, Gemini, Azure OpenAI or OpenAI-compatible)

## Learn more

[Full documentation](https://github.com/eddieir/Falcon-Automation#readme) · [Demo video](https://github.com/eddieir/Falcon-Automation#see-falcon-in-action) · [Architecture](https://github.com/eddieir/Falcon-Automation/blob/main/docs/ARCHITECTURE.md) · [Issues](https://github.com/eddieir/Falcon-Automation/issues)
