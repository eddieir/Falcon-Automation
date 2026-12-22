# Falcon Automation

**Self-healing browser tests with reviewable recovery, built on Playwright.**

Falcon explores a web app, generates interaction scenarios from the live page and runs them. When a locator breaks, it looks for the same element using evidence from earlier runs, declines to guess when the match is unclear, and records each repair as a proposal that a person approves before it is reused. No API key is needed.

Technical preview · Node.js 22+ · Apache 2.0

## What's new in 1.2.2

- **Unapproved repairs now hold the run.** A pass that rests on a repair nobody approved is PARTIAL and exits 1. `FALCON_REQUIRE_APPROVED_HEALS=0` keeps the old behaviour.
- **Approving an AI-inferred fix needs a reason**, and CLI decisions are recorded under a real user name.
- **Lighter install.** `playwright` is a peer dependency, and the packages behind the dashboard, database, AI, import and Allure features are optional (`--omit=optional`).
- **Safer repairs and sign-in.** Stored evidence can now stop a same-label look-alike from being clicked, and `/#token=` keeps the dashboard token out of request URLs.

Upgrading: read [the 1.2.2 changelog](https://github.com/eddieir/Falcon-Automation/blob/main/CHANGELOG.md#122-safer-defaults-lighter-install) first; some defaults changed.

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
