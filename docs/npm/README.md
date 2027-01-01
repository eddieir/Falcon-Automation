# Falcon Automation

**Self-healing browser tests with reviewable recovery, built on Playwright.**

Falcon explores a web app, generates interaction scenarios from the live page and runs them. When a locator breaks, it looks for the same element using evidence from earlier runs, declines to guess when the match is unclear, and records each repair as a proposal that a person approves before it is reused. No API key is needed.

Technical preview · Node.js 22+ · Apache 2.0

## What's new in 1.3.1

A patch over 1.3.0. No API, CLI flag, exit code or report format changes.

- Running `falcon preflight` several times at once in one project no longer gives conflicting results, exit codes or leftover probe files. Each run uses its own temporary directory and never creates `data/`. A symbolic link at `data/` is refused with its own reason.
- The observer report's `playwrightVersion` now shows the version of the Playwright runner in your config.
- Dependency updates, including the `ws` override.

Upgrading from 1.3.0 needs no changes. Read [the 1.3.1 changelog](https://github.com/eddieir/Falcon-Automation/blob/main/CHANGELOG.md#131-concurrent-preflight-and-packed-tarball-release-checks) for details.

## What's new in 1.3.0

Changes since 1.2.2.

**Behaviour changes**

- **A business verification line** is printed under `Test Run Complete`. The result line, JSON report and exit codes are unchanged.
- **Database errors in logs** show a short category instead of the raw message, so paths, hosts and SQL are not printed.
- **CI artifacts** contain only the files each workflow lists.

**Added**

- **Opt-in strict verification.** `--require-verified --expectation=<file>` on a saved-plan run ends in ALLOW (0), HOLD (3) or BLOCK (4). Off by default. It needs Falcon installed outside the repository and a signed expectation.
- **Observe an existing Playwright suite** with the `falcon-automation/reporter` reporter, with optional element evidence. Your results and exit code stay as they were.
- **`falcon preflight`** and **`falcon proposals list|show`** work from the installed package.

**Fixed**

- An unreadable or damaged approval history prints a warning instead of looking empty.
- An approval is no longer lost after a half-written line, or while the history is being compacted or an actor erased.
- A failed erase or compaction no longer leaves a temporary copy of the history, with actor names, behind.

Upgrading: read [the 1.3.0 changelog](https://github.com/eddieir/Falcon-Automation/blob/main/CHANGELOG.md#130-verified-releases-and-tighter-publishing) first.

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

## Observe an existing Playwright suite

You can try Falcon on a Playwright suite you already have, without changing how it runs. Add the reporter to your config:

```js
// playwright.config.js
module.exports = {
  reporter: [["list"], ["falcon-automation/reporter"]],
};
```

Your tests run as before, with the same results and exit code. After the run, `.falcon/observer/run-<id>.json` lists each failed attempt with its error text (common secrets redacted), the locator that failed and the names and sizes of its attachments, with a hash for the small ones. The reporter never opens a page, repeats an action or calls a model. If it cannot write the file it logs a warning and your run result stays as it was. To remove it, delete the reporter line; to remove its data, delete `.falcon/observer/`. Add `.falcon/` to your `.gitignore`.

### Optional element evidence

The reporter cannot see the page. If you want it to record what the target element was, and to show a repair Falcon has already recorded for it, opt in inside your own test:

```js
const { test: base } = require("@playwright/test");
const { extend } = require("falcon-automation/fixture");

const test = extend(base);
test.use({ falconTargetEvidence: true, falconAllowedOrigins: ["https://staging.example.com"] });

test("save", async ({ page, targetEvidence }) => {
  try {
    await page.locator("#save").click({ timeout: 5000 });
  } catch (error) {
    await targetEvidence(page.locator("#save"), { action: "click", selector: "#save" });
    throw error;
  }
});
```

Give the click an explicit timeout — Playwright's default `actionTimeout` is 0 (no timeout), so without one the `catch` never runs. Evidence is only recorded when the locator resolves to exactly one element; a selector matching zero or several is skipped, not guessed.

In an ES module project, import it as `falcon-automation/fixture.js`.

Give the reporter the same origins: `["falcon-automation/reporter", { allowedOrigins: ["https://staging.example.com"] }]`. It keeps the tag, role, a hash of the accessible name, the names of a few attributes and the origin. It never keeps values, page markup, headers, storage or screenshots, and it skips frames from other origins.

Each failure also carries a `proposal` with one of `approved`, `pending`, `stale` (the pending repair has expired), `refused` (rolled back), `none` or `unavailable` (the locator memory store couldn't be read — a symlink, an oversized or malformed file, or an unsupported schema version). It comes only from repairs already in your project's `data/locator_memory.json` (or the reporter's `memoryPath` option), read at most once per run. Nothing is applied, and observing does not create new repair proposals.

Redaction is pattern-based and best effort, not a guarantee: error text can still contain page data the patterns don't catch. A proposal's key is derived from the page's path and your own selector, and `falcon proposals show` prints the stored page text for that identity — review it before sharing. The evidence fixture also attaches that key to the test result, unredacted, so it appears in Playwright's own HTML report and traces. At most 500 failure entries are kept per run; when that cap is hit the envelope's `truncated` field is set to `true`. Files under `.falcon/observer/` are never deleted automatically. Output is written under the folder Playwright is run from. `falcon preflight` may create and remove a probe directory under `data/` to check that it's writable.

### Check your setup and read proposals

```bash
npx falcon preflight
npx falcon proposals list
npx falcon proposals show '<key>'
```

`preflight` checks Node, the Playwright version, whether a browser is installed and whether the project data folder can be written. It makes no network calls and prints no configuration values. `proposals` is read-only; approving or rejecting a repair still needs a source checkout.

## Common options

```bash
npx falcon-automation --help
```

- **Sign in first:** [authenticated applications](https://github.com/eddieir/Falcon-Automation#authenticated-applications)
- **Optional AI recovery:** [bring your own provider](https://github.com/eddieir/Falcon-Automation#optional-ai-bring-your-own-provider) (OpenAI, Anthropic, Gemini, Azure OpenAI or OpenAI-compatible)

## Learn more

[Full documentation](https://github.com/eddieir/Falcon-Automation#readme) · [Demo video](https://github.com/eddieir/Falcon-Automation#see-falcon-in-action) · [Architecture](https://github.com/eddieir/Falcon-Automation/blob/main/docs/ARCHITECTURE.md) · [Issues](https://github.com/eddieir/Falcon-Automation/issues)
