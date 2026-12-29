# Falcon Automation

### Self-healing browser tests. Reviewable recovery.

**The problem every QA team knows.** A developer renames a button ID or reshuffles a page. The application still works, but the test suite turns red. Someone has to trace each broken locator and fix it by hand, and the same work returns with the next release. Over time, maintenance eats the hours meant for new coverage, and real defects hide among failures that were never really failures.

**Why Falcon exists.** Falcon was built to take that repair work off your team without taking the decisions away from it. When a locator breaks, Falcon looks for the same element using evidence from earlier runs, declines to guess when the match is unclear, and records each repair as a proposal that a person approves before it is reused. Local recovery needs no AI provider; model-assisted selection is optional.

Falcon is an open-source test automation framework built on Playwright. It explores a web application, generates interaction scenarios from the live page, and runs them with layered locator recovery. Teams can follow execution in a live dashboard, inspect what changed, and decide which recovered selectors to trust.

**For QA leaders and engineering teams evaluating how to reduce selector maintenance and make test results easier to investigate.**

**Technical preview · Node.js 22+ · Playwright · Apache 2.0 licensed**

[Website](https://falcon-heal.netlify.app) · [See the demo](#see-falcon-in-action) · [Try it locally](#quick-start) · [View the architecture](docs/ARCHITECTURE.md) · [Explore the docs](#documentation) · [View the roadmap](#roadmap)

---

## Why teams evaluate Falcon

Falcon brings discovery, execution, recovery, and review into one workflow:

| Team need | What Falcon provides |
| --- | --- |
| Spend less time repairing selectors | Retries, approved replacements, local evidence matching, and optional AI-assisted recovery for clicks, text entry, and dropdown selection. |
| Explore an unfamiliar application | A bounded crawl that discovers pages and generates interaction scenarios from their DOM. |
| Understand what a run actually covered | Page-level coverage, explicit reasons for untested pages, and pass/fail/skip results. Without an approved business contract, a pass means the interaction succeeded. Approved contracts add verified-outcome reporting; a strict `--require-verified` mode is merged to `main` (PR #202) but is not in any published release yet (see [M1](#roadmap)). |
| Review recovery decisions | Scoped locator proposals, approve/reject controls, rollback, and persisted decision history. |
| Investigate unstable tests | Repeated execution, flaky-scenario tracking, quarantine review, and run-history trends. |
| Fit into an existing delivery workflow | CLI execution, GitHub Actions, reports, page-level parallelism, and deterministic sharding. |

Generated scenarios provide a starting point for interaction coverage. Your team still defines the business assertions that establish whether a checkout, calculation, permission, or other customer journey is correct.

<a id="demo"></a>

## See Falcon in action


https://github.com/user-attachments/assets/0640bba0-e755-42a5-9af7-c772f902be06



**What the demo shows:** a saved customer journey passes on a local copy of a real open-source web application (AI-agency, the code behind the AxonRadar site). A UI refactor then renames one test hook. Falcon recovers because the control kept strong identity evidence, a person approves the repair in the dashboard, and a fresh Falcon process reuses it. Falcon also refuses a different change when the control had no stable identity. Recovery uses local evidence only: no API keys and no LLM. The journey's steps were written for the demo; Falcon captured the selector.

[Watch the full demo (1 min 42 s, MP4)](docs/demo/falcon-customer-demo-full-16x9.mp4) · [LinkedIn cut (4:5)](docs/demo/falcon-customer-demo-linkedin-4x5.mp4) · [Reproduce it and see what it proves](docs/demo/CUSTOMER-DEMO.md)

<a id="architecture"></a>

## Architecture guide

Falcon is a self-hosted Node.js application that runs beside the application under test. Playwright owns the browser session, while Falcon coordinates discovery, scenario generation, execution, locator recovery, human review, and reporting.

The architecture guide explains:

- Runtime layers and their source components
- End-to-end execution and locator-recovery flows
- Human approval, trust, and data boundaries
- Local, CI, parallel-worker, and sharded deployment models
- Optional LLM provider isolation and local state ownership

**[Open the complete Falcon architecture guide →](docs/ARCHITECTURE.md)**

## Capabilities at a glance

Every row below is audited, with its status and executable evidence, in the [capability truth table](docs/CAPABILITY-TRUTH-TABLE.md). Anything that table marks `PLANNED` or `UNVERIFIED` is not a shipped feature.

| Capability | Available today | Evaluation boundary |
| --- | --- | --- |
| Browser automation | Playwright-based UI execution | Chromium is exercised in CI. Firefox and WebKit are smoke-tested through `BrowserManager` on a local fixture in a separate, non-gating CI job; healing is validated on Chromium only. |
| Discovery and generation | Page exploration, DOM issue scanning, generated interaction scenarios | Discovery is bounded and can miss unreachable or state-dependent journeys. |
| Locator recovery | Direct retries, scoped approved replay, deterministic matching, optional LLM selection | Recovery depends on available evidence; weak or ambiguous matches can be refused. |
| Visual regression | Screenshot comparison and diff images | Baselines and tolerances need to suit your application and execution environment. |
| API and database testing | API scenario examples and PostgreSQL tests, including TLS/mTLS configuration | Configure endpoints, credentials, fixtures, and assertions for your system. |
| Review and reporting | Live dashboard, structured results, healing history, flaky-test review, Allure integration | Local review channels are not an enterprise identity or role-based access system. |
| Parallel execution | Independent pages across workers; shard bundles merged into a combined result | Scenarios within each page remain sequential; worker session state is not synchronized. |
| Optional AI providers | OpenAI, Anthropic, Gemini, Azure OpenAI, approved OpenAI-compatible endpoints | Integrations have mocked contract tests; live model quality is not certified by those tests. |

<a id="self-healing-architecture"></a>
<a id="scoped-healing-and-review"></a>

## How self-healing works

Falcon tries recovery in order and stops when an action succeeds.

| Stage | What happens | External model required? |
| --- | --- | --- |
| **1 · Retry** | Retry the original selector. A successful interaction can capture element evidence. | No |
| **2 · Approved replay** | Reuse an approved replacement in the same application, origin, pathname, action, and original-selector scope, after checking the live element. | No |
| **2.5 · Local matching** | Compare live candidates with stored element evidence. Require sufficient identity, confidence, and separation from competing candidates. | No |
| **3 · AI-assisted selection** | Ask the selected provider to choose from eligible candidates. Build selectors locally and revalidate the chosen element before acting. | Yes, explicitly enabled |

**Human review controls trusted reuse.** Local matching and AI inference may execute a recovered action in the current run. A successful recovery creates a proposal; it does not automatically become an approved replacement. Approval is scoped to the current proposal and persisted before it takes effect.

Use the dashboard's Healing review view (which needs [`DASHBOARD_IDENTITIES`](docs/technical-reference.md#dashboard-roles)) or inspect proposals from the CLI:

```bash
node scripts/healing/review.js locator-list
node scripts/healing/review.js locator-show "<identity-key>"
node scripts/healing/review.js locator-approve "<identity-key>" "<proposal-id>"
node scripts/healing/review.js locator-reject "<identity-key>" "<proposal-id>" "<reason>"
```

Rejecting needs a reason of 1 to 500 characters. A pending proposal expires 30 days after it was first proposed. Copy the identity and current proposal ID from the review output. Old `LocatorStore` entries and legacy healing approvals do not authorize the current scoped replay path.

To summarise recent decisions per actor, run the read-only report with `node scripts/healing/review.js locator-report` (or `npm run healing:report`). Flags, metrics and limits are in [docs/technical-reference.md](docs/technical-reference.md#repair-accountability-report). Decisions are recorded in `data/review_ledger.jsonl`. By default one actor can approve 20 proposals in 60 minutes (`FALCON_REVIEW_BULK_LIMIT`, `0` turns it off). This slows bulk approval but is not a security control. `--anonymize-actors` gives pseudonyms for sharing, but counts and timings can still re-identify someone, so treat a shared report as pseudonymised, not anonymous. `erase-actor <name>` (dry run unless `--yes`) and `ledger-prune` manage stored reviewer names and retention. `locator-list` and `locator-show` print selectors and names, so they are for operators only. Whether reviewer names count as personal data is a question for counsel. Details are in [docs/technical-reference.md](docs/technical-reference.md#repair-accountability-report).

Local matching needs previously captured evidence with a stable identifier. It is designed to decline when that evidence is missing or ambiguous. Healing also does not establish business correctness: retain assertions that verify the intended outcome.

<a id="measured-so-far"></a>

## Measured so far

Falcon's local recovery is scored on a built-in corpus of 29 locator-change cases plus 7 removed-control cases, all Falcon-authored fixtures (`docs/benchmarks/healing-postchange.json`). Reproduce it with `npm run healing:benchmark`.

| Outcome | Cases |
| --- | --- |
| Correct heal (the right element was chosen) | 14 |
| False heal (a wrong element was chosen) | 0 |
| Refused (ambiguous or contradictory evidence) | 14 |
| No candidate found | 1 |

Split by scenario, Falcon-authored fixtures only (n below 30 is indicative, not a settled rate):

| Scenario | n | Rate | 95% CI |
| --- | --- | --- | --- |
| Moved (original present, relocated/restructured/renamed; healable cases only, must-refuse cases excluded) — recovery rate | 17 | 88.2% | 65.7%–96.7% |
| Gone + look-alike (original removed/hidden, look-alike present) — false-pass rate, Tier 2.5 only | 5 | 0.0% | 0.0%–43.4% |

On three open-source applications the team did not write (TodoMVC, SB Admin 2, PDF.js viewer; mutations authored by the team and frozen before the first run), Tier 2.5 healed 0 of 30 healable moved cases (95% CI 0.0%–11.4%) and accepted a look-alike in 0 of 30 gone-look-alike cases (95% CI 0.0%–11.4%). The refusals come from the matcher requiring stable identity attributes that these pages mostly lack. Details, limits and reproduction: [docs/benchmarks/external-2026-12-21.md](docs/benchmarks/external-2026-12-21.md).

Conditions for the table above: the corpus was written by the Falcon team, runs on local fixtures and does not include applications the team did not write. It shows how the matcher behaves on these 29 + 7 cases, not what share of a real suite it would repair. The gone-lookalike false-pass rate covers Tier 2.5 (CandidateMatcher) only — it does not include Tier 1's own click-through check, which is measured separately (see `tests/regression/removed-control-decoy.check.cjs`). External-application accuracy is tracked as [G-05](docs/CAPABILITY-TRUTH-TABLE.md) (CAP-24, PARTIAL).

<a id="installation"></a>

## Quick start

For a one-command local check with no API key, run `npm run demo` after installing. See [Five-minute start](docs/onboarding.md).

**Prerequisites:** Git, Node.js **22 or newer**, and npm. CI uses Node.js 24.

> **Use a local fixture, staging, or disposable test environment.** By default Falcon skips controls that look destructive (see [safe interaction](#safe-interaction-by-default)), but that is a heuristic on visible names, not a guarantee. A misleading label, `--interaction=unrestricted`, `--allow-action`, and inputs filled during exploration can still change application data, even before a recovery proposal is approved. Do not point autonomous exploration at production.

### 1. Install

```bash
git clone https://github.com/eddieir/Falcon-Automation.git
cd Falcon-Automation
npm ci
npx playwright install chromium
cp .env.example .env
```

On Linux environments that need browser system libraries, use `npx playwright install --with-deps chromium`.

**Installing from npm.** `playwright` is a peer dependency (1.65 or 1.66), so a project with its own `@playwright/test` keeps a single copy. The packages behind optional features are installed by default and can be left out with `npm install falcon-automation --omit=optional`:

| Package | Needed for |
| --- | --- |
| `openai` | AI healing with OpenAI-compatible providers |
| `pg` | Database testing |
| `typescript` | Importing Playwright specs |
| `express`, `express-rate-limit`, `socket.io` | The live dashboard |
| `allure-playwright` | Allure reporting |

A feature whose package is missing names it in the error. Without the dashboard packages a run logs a warning and continues. In one measurement, `node_modules` was 120 MB for 1.2.1, 100 MB for a default install and 45 MB with `--omit=optional`.

### 2. Start the included local application

In the first terminal, from the repository directory:

```bash
npm run fixture:serve -- --port=4173
```

This starts a disposable fixture at `http://127.0.0.1:4173`. Keep it running.

### 3. Run Falcon

In a second terminal, from the same directory:

```bash
node falcon.js --url=http://127.0.0.1:4173 --max-pages=5 --budget-ms=120000
```

`--url` (or `--plan`) is required. `node falcon.js --help` lists every option; an unknown option stops the run with exit code 2.

Open the dashboard URL printed in the terminal; the default is `http://localhost:3000`. Review the execution events, result totals, and pages omitted by the limits. The default configuration keeps the dashboard available for 60 seconds after completion; increase `DASHBOARD_LINGER_MS` in `.env` before a presentation if needed.

**No API key or database is needed for this walkthrough.** With the fresh configuration above, Tier 3 is disabled. A first run collects evidence; it does not guarantee that a healing event will occur. This fixture walkthrough demonstrates discovery and execution.

To watch Chromium as it runs, set `HEADLESS=false` in `.env`. Stop the fixture with **Ctrl+C** when finished.

### Safe interaction by default

By default Falcon does not press every control it finds. It follows same-origin links and presses ordinary buttons, but it **skips** anything that looks destructive or state-changing: controls (and link targets) named like delete, remove, pay, purchase, order, submit, confirm, send, transfer, reset, cancel, logout or sign out, and every form submit button. Skipped controls are logged, listed under `skippedElements` in the exploration log, and generated test steps for them appear in the report as `skipped` with the reason, not as passes.

| Mode | Flag | What Falcon does |
|---|---|---|
| `safe` (default) | none, or `--interaction=safe` | Skips destructive-looking controls and form submits |
| `read-only` | `--interaction=read-only` | Only follows plain same-origin links; presses no button, types and selects nothing |
| `allowlist` | `--interaction=allowlist --allow-action=<text>` | Acts only on controls whose label, selector or link contains an allowed text |
| `unrestricted` | `--interaction=unrestricted` | Previous behaviour: every control. Opt in only on a disposable environment |

To allow one specific control in the default mode, name it: `--allow-action="delete draft"` (repeatable, case-insensitive substring of the label, selector or link; `FALCON_ALLOW_ACTIONS` takes a comma-separated list). `FALCON_INTERACTION` sets the mode from the environment. `--allow-action` cannot widen `read-only`.

```bash
# default: safe
node falcon.js --url=https://staging.example.com
# also allow the "Save draft" and "Place test order" controls on a disposable account
node falcon.js --url=https://staging.example.com --allow-action="save draft" --allow-action="place test order"
```

This is a heuristic on visible names, not a security boundary: a control with a misleading label can still change data. Run against test environments with disposable data and a test account. Approved-contract journeys keep their own, stricter refusal rules.

### 4. Evaluate your own staging app

Replace the example URL with a test environment you control:

```bash
node falcon.js --url=https://staging.example.com --max-pages=10 --budget-ms=180000
```

For a customer pilot, choose a small set of representative journeys, prepare disposable data and any required authentication, and agree on success criteria before running. Measure coverage gaps, maintenance effort, recovery accuracy, and review effort on that application.

### Authenticated applications

Falcon can sign in before it crawls or heals, so pages behind a login are tested instead of the login screen. It is opt-in: with no `--auth-*` option and no `FALCON_AUTH_*` variable, a run behaves exactly as before.

**Form login.** Put the credentials of a disposable test account in the environment (a `.env` file or your CI secret store), never on the command line:

```bash
export FALCON_AUTH_USERNAME='qa-user@example.com'
export FALCON_AUTH_PASSWORD='<test account password>'
node falcon.js --url=https://staging.example.com/dashboard \
  --auth-login-url=https://staging.example.com/login \
  --auth-success-url=/dashboard
```

Falcon opens the login page, fills the first matching username and password fields, submits, and waits for the signed-in state. If the state is not reached the run stops with a non-zero exit code; it never carries on unauthenticated. Adjust the defaults with `--auth-username-selector`, `--auth-password-selector`, `--auth-submit-selector`, `--auth-success-selector` and `--auth-timeout-ms`, or use `--auth-username-env` and `--auth-password-env` to read other variable names.

**Reuse a saved Playwright `storageState`.** Save the session once, then reuse it without credentials:

```bash
node falcon.js --url=https://staging.example.com/dashboard \
  --auth-login-url=https://staging.example.com/login --auth-save-state=.falcon-auth/state.json
node falcon.js --url=https://staging.example.com/dashboard --auth-storage-state=.falcon-auth/state.json
```

A state file written by `npx playwright codegen --save-storage=state.json` works too. A saved state is a live session: Falcon writes it with owner-only permissions, refuses links, directories and files over 1 MiB, and the repository ignores `.falcon-auth/` and `*.storageState.json`. Delete it when you are done, and use test accounts only.

Safeguards:

- Credentials are accepted only from environment variables. `--auth-password`, `--auth-username`, `--auth-token` and `--auth-cookie` are rejected.
- The login URL must be on the same origin as `--url`, and plain `http` is allowed only for localhost and loopback hosts, so credentials cannot be sent to another host.
- A saved session that has expired is not treated as signed in: the crawl lands on the login page and the report shows it.

Limits: authentication is not yet supported together with `--workers`, `--shard` or several approved-contract plans; Falcon refuses that combination instead of running unauthenticated. Multi-factor prompts, CAPTCHAs and single sign-on redirects to another origin are not automated; sign in once with Playwright and reuse the `storageState`.

<a id="bring-your-own-provider-key"></a>

## Optional AI: bring your own provider

Falcon's local recovery works without an LLM. Enable Tier 3 when your evaluation needs provider-assisted candidate selection.

| Provider route | Provider ID | Key consideration |
| --- | --- | --- |
| OpenAI | `openai` | Explicit provider selection and credentials required. |
| Anthropic | `anthropic` | Supply a model ID available to your account. |
| Gemini direct API | `gemini` | Supply a model ID; Vertex AI authentication is not implemented. |
| Azure OpenAI | `azure-openai` | API-key authentication; configure resource, host suffix, and deployment. Entra ID is not implemented. |
| OpenAI-compatible endpoint | `openai-compatible` | Requires explicit custom-endpoint opt-in; compatibility depends on the endpoint and model. |

After supplying `OPENAI_API_KEY` through your environment or secret manager:

```bash
node falcon.js --url=https://staging.example.com --llm-provider=openai --llm-model="<model-id>"
```

Replace `<model-id>` with a model available to your account. An API key alone does not enable Tier 3. A conflicting `FALCON_LLM_PROVIDER` setting causes `CONFIG_CONFLICT`; align or unset it before selecting a different provider.

Named profiles store provider settings and a credential environment-variable name, **never the key value**. See the [BYOK operations guide](docs/maintenance-byok-operations.md) for profiles, credential isolation, budgets, and provider switching.

**What leaves the machine:** the failing selector, action, step description, and bounded candidate descriptors such as tag names, selected attributes, and text are sent to the selected endpoint. The prompt defaults to 20 candidates, supports up to 60, and is capped at 8 KiB. Falcon does not send the full page DOM, cookies, storage, or environment variables in this payload. Candidate labels and text can still contain application data.

The provider release was tested against mocked protocols. It does not certify live provider behavior, every vendor model, AWS Bedrock, or other unimplemented authentication methods.

### Live provider checks (opt-in)

Falcon includes optional, secret-gated checks that confirm real provider endpoints work end to end. Run them with:

```bash
npm run test:live-providers
```

These checks are **opt-in only** and gated by `FALCON_LIVE_PROVIDER_TESTS=1` plus provider keys (`FALCON_LIVE_OPENAI_KEY`, `FALCON_LIVE_ANTHROPIC_KEY`, or `FALCON_LIVE_GEMINI_KEY`). They do not run in CI by default or as part of `npm test`. When configured, they prove the request/response **contract** with that provider, model, and SDK version **on that date only**—not model quality or behavior of other versions. See [tests/live/README.md](tests/live/README.md) for cost limits, what is certified, and known gaps. Azure OpenAI and OpenAI-compatible endpoints are not yet covered.

<a id="ci-cd"></a>

## Results your team can review

- **Execution results:** pass, fail, and skip outcomes, plus pages left untested and the reason.
- **Recovery evidence:** which recovery stage was used, proposals awaiting review, and scoped decisions.
- **Visual evidence:** screenshot baselines and differences when visual regression checks are used.
- **Stability signals:** repeated-run classification, quarantine review, and history trends.
- **CI artifacts:** regression reports, scenario reports, and Allure output from the repository workflow.

The [GitHub Actions workflow](.github/workflows/ci.yml) exercises regression checks, browser tests, scenario tests with a seeded PostgreSQL service, and sharding/merge behavior. See [current workflow runs](https://github.com/eddieir/Falcon-Automation/actions/workflows/ci.yml) for commit-specific results.

<a id="running-tests"></a>

### Useful commands

Run these from the repository root after installation:

| Task | Command |
| --- | --- |
| Run without the live dashboard | `node falcon.js --url=http://127.0.0.1:4173 --no-dashboard` |
| Repeat generated scenarios for stability analysis | `node falcon.js --url=http://127.0.0.1:4173 --repeat=3` |
| Run independent pages with two workers | `node falcon.js --url=http://127.0.0.1:4173 --workers=2` |
| Run Node.js regression checks | `npm run test:regression` |
| Run browser regression checks | `npm run test:browser` |
| Run both regression layers | `npm test` |
| Inspect run history | `npm run history:list` |
| Run the recorded third-party UI demo suite | `npm run test:demo` |
| Generate and open an Allure report from existing results | `npm run report` |

Keep the local fixture running for commands targeting port 4173. The recorded third-party suite needs network access and is intentionally excluded from CI. For sharding, merge validation, and worker limitations, see [parallel execution operations](docs/governance/phase-16-operations.md).

## Deployment and data handling

Falcon runs in your own Node.js environment or CI runner. The dashboard binds to loopback by default; a non-loopback bind requires `DASHBOARD_TOKEN`. Use the printed dashboard URL and follow the [configuration reference](.env.example) when enabling remote access.

Local locator memory, reports, screenshots, and history can contain application details. Keep runtime artifacts out of source control and apply your team's access and retention rules. Locator memory includes bounded plaintext fields; hashed attributes do not make the file anonymous. For sensitive evaluations, configure and securely retain a stable `FALCON_LOCATOR_SALT`.

The current review audit records decision channels such as CLI and dashboard, not authenticated individual identities. Evaluate those controls against your organization's requirements before broader adoption. Report vulnerabilities through the [security policy](SECURITY.md).

## Documentation

The project website is live at [falcon-heal.netlify.app](https://falcon-heal.netlify.app). Its source is in [`site/`](site/README.md), with its own build, tests and deploy steps.

| Start here | What you will find |
| --- | --- |
| [Architecture guide](docs/ARCHITECTURE.md) | Runtime layers, execution flows, recovery, trust boundaries, deployment, and detailed design links. |
| [Environment configuration](.env.example) | Browser, dashboard, database, provider, and history settings. |
| [BYOK operations](docs/maintenance-byok-operations.md) | Invocation-scoped providers, profiles, and credentials. |
| [Provider architecture](docs/architecture/maintenance-byok-invocation-scoped-providers.md) | Provider context and isolation design. |
| [Parallel execution operations](docs/governance/phase-16-operations.md) | Workers, shards, merge behavior, and constraints. |
| [Historical technical reference](docs/technical-reference.md) | The previous detailed README, including demo walkthroughs, operational background, and phase history. |
| [Capability truth table](docs/CAPABILITY-TRUTH-TABLE.md) | Every promised capability tagged SHIPPED, PARTIAL, PLANNED or UNVERIFIED, with evidence, limits and open gaps. |
| [Competitive evidence register](docs/research/competitive-evidence-method.md) | How competitor claims are sourced, dated and graded; unknown is not the same as absent. |
| [Competitive benchmark protocol](docs/research/competitive-benchmark-protocol.md) | Neutral workloads, scoring rules, the scorer and a local run against Playwright, Selenium and Cypress, with its limits. |
| [M5/M6 guide](docs/m5-m6-guide.md) | Opt-in impact selection, run budgets, failure clusters, retention and signed audit export. Partially implemented; flags are off by default. |
| [Five-minute start](docs/onboarding.md) | Local demo, moving existing specs, and a container example. |
| [Playwright migration](docs/playwright-migration.md) | The supported TypeScript subset, export rules and diagnostics. |
| [Troubleshooting](docs/TROUBLESHOOTING.md) | Demo, import and export failures. |
| [Release history](CHANGELOG.md) | Delivered changes and fixes. |
| [Development plans](docs/governance/PHASE-PLANS.md) | Phase plans and implementation context. |
| [Delivery plan](docs/roadmap/ROADMAP.md) | Milestone timeline, decision gates, risks, and the full delivery chart. |
| [Contributing](CONTRIBUTING.md) | Development and contribution guidance. |

<a id="roadmap"></a>

## Roadmap

Falcon is developed in ten milestones, M0 to M9. [GitHub milestones](https://github.com/eddieir/Falcon-Automation/milestones) are the source of truth. Target dates are provisional planning estimates, not release commitments.

```mermaid
gantt
    title Falcon roadmap, M0 to M9
    dateFormat YYYY-MM-DD
    axisFormat %b %Y
    tickInterval 2month
    todayMarker off

    section Done
    M0 Competitive evidence baseline    :done, m0, 2026-10-23, 2026-11-13
    M1 Trustworthy Alpha                :done, m1, 2026-10-27, 2026-11-10

    section In progress
    M2 Secure Technical Preview         :active, m2, 2026-12-09, 2027-02-19

    section Partly delivered
    M3 Verified Self-Healing            :active, m3, 2026-12-09, 2027-03-26
    M4 Developer Beta                   :active, m4, 2026-12-09, 2027-05-07
    M5 Efficient CI                     :active, m5, 2026-12-09, 2027-06-18

    section Planned
    M6 Enterprise Operations            :m6, 2027-06-21, 2027-08-13
    M7 Customer Pilot                   :m7, 2027-08-16, 2027-09-24
    M8 Advanced QA                      :m8, 2027-09-27, 2027-12-03
    M9 Independent Competitive Release  :m9, 2027-12-06, 2028-01-14
```

| Milestone | Target | Status | What you'll get |
| --- | --- | --- | --- |
| [M0 — Competitive evidence baseline](https://github.com/eddieir/Falcon-Automation/milestone/1) | 13 Nov 2026 | ✅ Done | A public record of what works today, with evidence behind every claim |
| [M1 — Trustworthy Alpha](https://github.com/eddieir/Falcon-Automation/milestone/2) | 8 Jan 2027 | 🟢 Issues closed 10 Nov 2026; known exclusions below | Results that show green only when your business checks pass, not just when clicks succeed |
| [M2 — Secure Technical Preview](https://github.com/eddieir/Falcon-Automation/milestone/3) | 19 Feb 2027 | 🟡 In progress: safe interaction default and single-account login shipped; per-role logins (#82) and the #81 refusal-evidence follow-up are open; no independent human security review has been recorded | Safe exploration by default, and isolated test logins for each user role |
| [M3 — Verified Self-Healing](https://github.com/eddieir/Falcon-Automation/milestone/4) | 26 Mar 2027 | 🟡 Partly delivered: corpus, matching and undo issues (#83 to #85) closed 9 Dec 2026; one external run on three applications the team did not write recovered 0 of 30 moved cases (see [Measured so far](#measured-so-far)) | Measured, explainable healing that you can review and undo |
| [M4 — Developer Beta](https://github.com/eddieir/Falcon-Automation/milestone/5) | 7 May 2027 | 🟡 Partly delivered: import, export and the local demo (#86 to #88) closed 9 Dec 2026; supported subset only, no hosted or customer evidence | Bring your Playwright tests in, take clean Playwright tests out, and get started in five minutes |
| [M5 — Efficient CI](https://github.com/eddieir/Falcon-Automation/milestone/6) | 18 Jun 2027 | 🟡 Partly delivered: opt-in impact selection, budgets and failure clusters are in main; #89 to #91 closed 18 Dec 2026 | Faster, cheaper CI that runs only the affected tests, within time and AI-cost limits |
| [M6 — Enterprise Operations](https://github.com/eddieir/Falcon-Automation/milestone/7) | 13 Aug 2027 | ⚪ Planned | Team roles, audit trails, and retention controls for larger organizations |
| [M7 — Customer Pilot](https://github.com/eddieir/Falcon-Automation/milestone/8) | 24 Sep 2027 | ⚪ Planned | Results from real design-partner pilots, plus a cost and ROI model |
| [M8 — Advanced QA](https://github.com/eddieir/Falcon-Automation/milestone/9) | 3 Dec 2027 | ⚪ Planned | Accessibility, visual, and API checks inside the same customer journeys |
| [M9 — Independent Competitive Release](https://github.com/eddieir/Falcon-Automation/milestone/10) | 14 Jan 2028 | ⚪ Planned | An independently reviewed release with reproducible benchmarks |

<details>
<summary><b>Delivery plan for each milestone</b>: what "done" means, dependencies, and a timeline of the issues</summary>

Dates inside each milestone are planning estimates and move as work lands. Issue numbers link to the work on GitHub.

#### M0 — Competitive evidence baseline · target 13 Nov 2026 · ✅ Done

**Done when:** Completed on 26 Oct 2026. The competitor evidence register, the benchmark harness with a local run, and the [capability truth table](docs/CAPABILITY-TRUTH-TABLE.md) are published.

**Depends on:** Nothing

```mermaid
gantt
    title M0 Competitive evidence baseline, target 13 Nov 2026
    dateFormat YYYY-MM-DD
    axisFormat %d %b
    tickInterval 1day
    todayMarker off

    section Done
    Competitor evidence register (#74)            :done, t1, 2026-10-23, 2026-10-27
    Neutral benchmark harness (#75)               :done, t2, 2026-10-23, 2026-10-27
    Capability truth table (#76)                  :done, t3, 2026-10-24, 2026-10-27
```

#### M1 — Trustworthy Alpha · target 8 Jan 2027 · 🟢 Issues closed 10 Nov 2026

**Done when:** A run with no approved business checks can never be reported as fully verified. Approved checks run the same way every time, without an LLM. Discovery finds 2–5 step journeys in local test apps, within set page and action limits.

**Depends on:** M0

All four M1 issues (#79, #125, #77, #78) are closed on GitHub. Closure is not full delivery of every planned item. Not delivered in M1:

- A CLI discovery flag, and `JourneyExplorer` use inside site sweeps. #78 delivered a library module only (PR #142), proven on local fixtures. See [journey discovery](docs/journey-discovery.md).
- Real-site validation, form entry during discovery, and multi-tab exploration. Discovery follows clicks only. Signing in before a run arrived later (see [Authenticated applications](#authenticated-applications)).
- Strict `--require-verified` CLI mode, dashboard and Allure agreement (#79 follow-up). Merged to `main` in PR #202; not in any published release. Guide: [docs/release/strict-verification.md](docs/release/strict-verification.md).

These stay planned future work without a committed date.

```mermaid
gantt
    title M1 Trustworthy Alpha, issues closed 10 Nov 2026
    dateFormat YYYY-MM-DD
    axisFormat %d %b
    tickInterval 2week
    todayMarker off

    section Done
    Verification classifier (#79)                 :done, t1, 2026-10-23, 2026-10-27
    Safer storage for approved checks (#125)      :done, t2, 2026-10-23, 2026-10-28
    Business checks and approved contracts (#77)  :done, t3, 2026-10-23, 2026-11-06
    Journey discovery library (#78)               :done, t4, 2026-11-02, 2026-11-10
```

#### M2 — Secure Technical Preview · target 19 Feb 2027 · 🟡 In progress

**Shipped so far:** [safe interaction by default](#safe-interaction-by-default), and [form login and `storageState` reuse](#authenticated-applications) for one account per run. Not yet: isolated logins per user role (#82), authentication with `--workers` or `--shard`, MFA or cross-origin SSO, and an independent human security review (none recorded; #80 was closed as not planned on 12 Dec 2026).

**Done when:** Destructive actions are blocked by default, with a visible reason. Each user role runs in its own browser context, with no shared sessions or leaked secrets. An independent human security review signs off.

**Depends on:** M1, and an independent security reviewer

```mermaid
gantt
    title M2 Secure Technical Preview, target 19 Feb 2027
    dateFormat YYYY-MM-DD
    axisFormat %d %b
    tickInterval 1week
    todayMarker off

    section Done
    Safe interaction default (PR #162)            :done, t2, 2026-12-09, 2026-12-10
    Form login and storageState (PR #161)         :done, t4, 2026-12-09, 2026-12-10

    section Open
    Refusal evidence follow-up (#81)              :t1, 2027-01-11, 2027-02-11
    Isolated logins per user role (#82)           :t3, 2027-02-01, 2027-02-18
```

#### M3 — Verified Self-Healing · target 26 Mar 2027 · 🟡 Partly delivered

**Delivered so far:** the 29-case healing corpus and metrics (#83), stricter matching and replay (#84), and explain/approve/rollback review (#85), all closed on 9 Dec 2026 (see [Measured so far](#measured-so-far)). **Not met:** accuracy on applications the Falcon team did not write beyond one run on three applications (0 of 30 moved cases recovered; #117 open); the corpus is Falcon-authored ([G-05](docs/CAPABILITY-TRUTH-TABLE.md)).

**Done when:** Healing accuracy, wrong-action and refusal rates are published reproducibly, including on applications the Falcon team did not write. Ambiguous matches are refused, and every repair can be traced and undone.

**Depends on:** M0 and M1

```mermaid
gantt
    title M3 Verified Self-Healing, target 26 Mar 2027
    dateFormat YYYY-MM-DD
    axisFormat %d %b
    tickInterval 1week
    todayMarker off

    section Planned
    Healing benchmark corpus (#83)                :t1, 2027-02-22, 2027-03-06
    Stricter element matching and replay (#84)    :t2, 2027-03-08, 2027-03-20
    Explain and undo every repair (#85)           :t3, 2027-03-15, 2027-03-27
```

#### M4 — Developer Beta · target 7 May 2027 · 🟡 Partly delivered

**Delivered so far:** static import of a supported Playwright TypeScript subset, export, and `npm run demo` (#86 to #88, closed 9 Dec 2026). Falcon is installable from npm: 1.2.2 is the latest published version (22 Dec 2026). **Not met:** hosted or customer evidence; the demo and import evidence is limited to local fixtures (CAP-31, CAP-32 are PARTIAL).

**Done when:** Playwright suites import without running their code, and anything unsupported is listed rather than skipped. Exported tests compile and pass. A first run works on Node.js 22 and 24 without an API key.

**Depends on:** M1 and M3

```mermaid
gantt
    title M4 Developer Beta, target 7 May 2027
    dateFormat YYYY-MM-DD
    axisFormat %d %b
    tickInterval 1week
    todayMarker off

    section Planned
    Import Playwright tests (#86)                 :t1, 2027-03-29, 2027-04-17
    Export clean Playwright tests (#87)           :t2, 2027-04-12, 2027-05-04
    Five-minute onboarding (#88)                  :t3, 2027-04-19, 2027-05-08
```

#### M5 — Efficient CI · target 18 Jun 2027 · 🟡 Partly delivered

**Delivered so far:** opt-in impact selection, run budgets, failure clusters, retention and signed audit export, all off by default (CAP-33 to CAP-38, [guide](docs/m5-m6-guide.md)). **Not met:** impact selection and budgets have unit-level evidence only, and cluster quality is measured on a synthetic fixture. #89 to #91 closed 18 Dec 2026.

**Done when:** If the impact of a change is unknown, the full relevant test set runs. A run that hits its budget reports PARTIAL or UNKNOWN, never PASSED. Related failures are grouped without hiding different root causes.

**Depends on:** M1

```mermaid
gantt
    title M5 Efficient CI, target 18 Jun 2027
    dateFormat YYYY-MM-DD
    axisFormat %d %b
    tickInterval 1week
    todayMarker off

    section Planned
    Run only the tests a change affects (#89)     :t1, 2027-05-10, 2027-05-29
    Run-time and AI-cost budgets (#91)            :t2, 2027-05-10, 2027-06-05
    Group related failures (#90)                  :t3, 2027-05-31, 2027-06-19
```

#### M6 — Enterprise Operations · target 13 Aug 2027 · ⚪ Planned

**Done when:** Access is denied by default, and audit records show who did what. Retention, deletion and audit export are integrity-checked, with no credentials or personal data in default artifacts. CI integrations are safe for pull requests from forks.

**Depends on:** M2, and an independent security review

```mermaid
gantt
    title M6 Enterprise Operations, target 13 Aug 2027
    dateFormat YYYY-MM-DD
    axisFormat %d %b
    tickInterval 1week
    todayMarker off

    section Planned
    Team roles and permissions (#92)              :t1, 2027-06-21, 2027-07-17
    Retention and audit export (#93)              :t2, 2027-07-05, 2027-07-31
    Safer CI integrations (#95)                   :t3, 2027-07-19, 2027-08-12
```

#### M7 — Customer Pilot · target 24 Sep 2027 · ⚪ Planned

**Done when:** Three scoped design-partner evaluations are completed, or the reason they could not be recruited is documented. ROI figures use customer-verified inputs. Packaging decisions have legal sign-off.

**Depends on:** M2, M3, and recruiting design partners

```mermaid
gantt
    title M7 Customer Pilot, target 24 Sep 2027
    dateFormat YYYY-MM-DD
    axisFormat %d %b
    tickInterval 1week
    todayMarker off

    section Planned
    Packaging and support plans (#98)             :t1, 2027-08-16, 2027-09-11
    Three design-partner pilots (#96)             :t2, 2027-08-16, 2027-09-25
    ROI and cost calculator (#97)                 :t3, 2027-08-23, 2027-09-18
```

#### M8 — Advanced QA · target 3 Dec 2027 · ⚪ Planned

**Done when:** Accessibility findings are tied to journeys and never presented as certification. Visual baselines change only with explicit approval. UI actions are linked to API evidence, with sensitive data masked.

**Depends on:** M1 and M6

```mermaid
gantt
    title M8 Advanced QA, target 3 Dec 2027
    dateFormat YYYY-MM-DD
    axisFormat %d %b
    tickInterval 2week
    todayMarker off

    section Planned
    Accessibility checks in journeys (#99)        :t1, 2027-09-27, 2027-10-30
    Visual change review (#100)                   :t2, 2027-10-11, 2027-11-13
    Link UI actions to API calls (#101)           :t3, 2027-10-25, 2027-12-02
```

#### M9 — Independent Competitive Release · target 14 Jan 2028 · ⚪ Planned

**Done when:** The benchmark is rerun on the release version. An independent human security and QA review is recorded. Every published claim links to its evidence.

**Depends on:** All earlier milestones, and independent reviewers

```mermaid
gantt
    title M9 Independent Competitive Release, target 14 Jan 2028
    dateFormat YYYY-MM-DD
    axisFormat %d %b
    tickInterval 1week
    todayMarker off

    section Planned
    Cross-tool benchmarks (#102)                  :t1, 2027-12-06, 2027-12-24
    Independent security and QA review (#103)     :t2, 2027-12-06, 2028-01-08
    Release evidence pack (#104)                  :t3, 2028-01-03, 2028-01-15
```

</details>

For the team's working plan, including decisions, risks, and the full delivery chart, see the **[delivery plan](docs/roadmap/ROADMAP.md)**.

## Project status and license

Falcon is an **open-source technical preview in active development**. Evaluate it against your own application, assertions, data policies, and CI requirements. The repository's [announcement readiness notes](docs/ANNOUNCEMENT-READINESS.md) document the evidence and limits behind the provider release.

Released under the [Apache License 2.0](LICENSE); see also [NOTICE](NOTICE). Versions up to and including the `v1.0.0-mit` tag were released under the MIT License, and those versions remain available under it.

Falcon's core is open source and will stay that way. Team and enterprise features may be offered under a separate commercial license in the future.

Created by **Peyman Iravani**.
