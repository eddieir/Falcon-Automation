# Falcon market and technology analysis, December 2026

Analysed revision: `main` at **`45c20942a08c2082e0c77dc0f6cdf41ca069c73b`** (merge of #159, 10 Dec 2026).
Market research: public web sources, retrieved 9 to 10 Dec 2026, listed in [Sources](#sources).

> **Dated note (10 Dec 2026, Docs-01, branch `feat/efficient-ci-secure-evidence`, baseline `f01e901`).** The snapshot above is unchanged. Since it was taken, opt-in building blocks for backlog items I-01, I-02, E-02 and E-03 have landed, with unit-level tests only: impact selection, run budgets, failure clusters, retention and audit export, and CI templates. None is yet proven end to end, and none is a savings, compliance or RBAC claim. See [docs/m5-m6-guide.md](../m5-m6-guide.md) and [CAPABILITY-TRUTH-TABLE.md](../CAPABILITY-TRUTH-TABLE.md) (CAP-33 to CAP-40). Competitor and pricing statements below remain vendor-reported and were not re-verified.

This document has three parts:

1. [Market analysis](#part-1-market-analysis): who Falcon competes with, what they charge, and where the market is moving.
2. [Technology analysis](#part-2-technology-analysis): what is on `main` today, what is strong, what is missing.
3. [What to add or consider](#part-3-what-to-add-or-consider): a ranked backlog designed to put Falcon clearly ahead of every competitor, with each item tied to the gap it closes.

Where something is a judgment rather than a measured fact, it says so. Snyk: NOT APPLICABLE — excluded by owner security policy.

---

## The short version

**Where Falcon stands.** Falcon is a well-engineered, honest, open-source technical preview with one genuinely rare idea: *locator recovery that refuses rather than guesses, and that a human approves before it sticks*. Its CI is green (all 14 checks on `45c2094`), production dependencies have 0 known vulnerabilities, and its own healing benchmark shows **14 correct heals, 0 false heals and 14 refusals across 29 cases**. None of the competitors reviewed in Part 1 publishes a false-heal count in the public material I found.

**Why it is not ahead yet.** The market moved fast in 2026. Playwright itself now ships a free AI *healer* agent and an MCP server; Cypress made AI self-healing a core feature of every Cloud plan; BrowserStack, TestMu AI (formerly LambdaTest), Tricentis, mabl and Momentic all sell agentic generation plus healing with hosting, login support and dashboards. Against them Falcon still cannot log in to an app, still clicks every button on a page in its main discovery path, still defaults to crawling a third-party site, is not installable as a package, and its healing numbers come only from a corpus it wrote itself.

**How Falcon gets "10 steps ahead".** Not by becoming another autonomous AI tester. Every well-funded competitor is racing toward "the agent writes and fixes your tests". In what they publish, almost none of them *show* the result is right. Falcon should own **trust**: the only tool that can show, with published numbers and an audit trail, that a green build means the business outcome happened and that no repair clicked the wrong thing. Part 3 turns that into 10 leaps and a 60-item ranked backlog.

---

## Part 1: Market analysis

### 1.1 Market shape in December 2026

- **AI is now table stakes in test automation.** Gartner runs a dedicated Magic Quadrant for *AI-Augmented Software Testing Tools* (October 2025 edition) and pairs it with enterprise AI coding agents in its 2026 sessions [S20][S21].
- **"Agentic" is the 2026 marketing word.** LambdaTest renamed itself TestMu AI in January 2026 to become an "agentic quality engineering platform" [S9]; Tricentis launched an "agentic quality engineering platform" in March 2026 [S12]; BrowserStack sells "AI agents at every step of the testing lifecycle" [S11].
- **The open-source baseline jumped.** Playwright ships planner, generator and healer agents (since v1.56) plus an MCP server, all free, wired into VS Code, Claude Code, Codex and OpenCode [S1][S2]. Anything Falcon offers has to beat *free Playwright plus an LLM*.
- **Money is flowing in.** Momentic raised a $15M Series A (Nov 2025) [S6][S7]; Meticulous raised $15M (Oct 2026) [S17]; Browserbase raised $40M at about $300M valuation (Jun 2025) [S18]; one 2026 survey counts more than $1.5B across 40+ testing startups [S19].
- **A new demand driver: AI-written code.** Meticulous explicitly positions as the verification layer for code written by coding agents [S17], and Momentic calls itself "the definitive verification layer for software" [S7]. The same survey cites a 43% year-over-year rise in production incidents from generated code [S19] (vendor-adjacent figure, treat as directional).
- **Unsolved problems the market admits to.** Currents' 2026 state-of-the-ecosystem review lists business-logic correctness, stateful multi-step flows, test explosion and governance, and "confident but wrong" AI explanations as open problems [S2]. These are exactly where Falcon is strongest on paper.

### 1.2 Competitor map

Grouped by how a buyer would compare them with Falcon.

#### A. Free and open-source baselines (the real competition for developers)

| Product | What it does now | Price | Relevance to Falcon |
|---|---|---|---|
| **Playwright Test Agents + Playwright MCP** (Microsoft) | Planner explores and writes a Markdown plan; generator writes tests; **healer** reruns failing tests, inspects the UI, patches them, and **may skip a test** it judges broken. MCP gives agents 20+ accessibility-tree browser tools [S1][S2]. | Free; LLM tokens extra (one cited benchmark: ~114K tokens per test via MCP vs ~27K via CLI [S2]) | The biggest threat. Falcon is built on Playwright, so it must be *additive*: verified healing on top of Playwright, not a replacement. The healer's "skip if broken" behaviour is a false-green risk Falcon can sell against. |
| **Cypress cy.prompt** | Plain-English test authoring that generates visible Cypress code; **self-healing on UI change**; a core feature of every Cypress Cloud plan since 1 Aug 2026, metered by executions [S3]. | Included in Cloud plans; Free plan pauses AI healing at its allocation | Shows healing is being bundled for free inside incumbents. |
| **Stagehand** (Browserbase) | Open-source AI browser SDK on Playwright with `act`, `extract`, `observe` [S18]. | Free SDK; Browserbase cloud is paid | Popular for agents, not for verified regression testing. |
| **Healenium** (EPAM) | Long-standing open-source self-healing proxy for Selenium [S16]. | Free | Proves demand for OSS healing; no approval workflow or business verification. |
| **Midscene, ZeroStep, community MCPs** | Vision or LLM step execution (`aiAct`, `aiAssert`) [S2]. | Mostly free | Non-deterministic by design, the opposite of Falcon's stance. |

#### B. AI-native SaaS testing platforms

| Product | Positioning and recent moves | Pricing (public data) |
|---|---|---|
| **Momentic** | Plain-English tests that follow user intent rather than selectors; "Mo" AI QA engineer files bugs with repro steps. $15M Series A led by Standard Capital (Nov 2025); customers include Notion, Quora, Webflow, Xero; 6.7M test runs in one 30-day window [S6][S7]. | Free to start; paid tiers by quote |
| **QA Wolf** | Moved from per-test managed service to two models: a self-serve platform and managed "Coverage as a Service" with a zero-flake guarantee. Tests export as open Playwright code [S4][S5]. | Platform: Pup $50/mo (yearly), Pack $150/mo, Enterprise custom; credits per 5 minutes of run time [S5]. Managed median ACV about $90K (Vendr, via a competitor's page) [S4] |
| **Octomind** | AI-generated Playwright tests you can run anywhere; seed-funded ($4.8M) [S8][S19]. | Free (10 tests), Developer ~$146/mo, Pro $299/mo, Enterprise custom (Mar 2026, via a competitor's page) [S8] |
| **Meticulous** | Records real sessions and turns them into thousands of maintenance-free visual tests; verification layer for agent-written code. $15M Series A led by Chemistry with Menlo (Oct 2026) [S17]. | By quote |
| **testRigor, Functionize, Autify, Katalon, BlinqIO, TestSprite** | Plain-English specs, AI element recognition, MCP-in-IDE testing; funding from a few million to about $60M [S19]. | Mostly by quote |

#### C. Enterprise platforms and test clouds

| Product | Positioning and recent moves | Pricing |
|---|---|---|
| **mabl** | Autonomous build, run and maintain; root-cause insights; "Runtime Recovery Refresh" auto-healing; diagnostics exposed to external agents; mabl CLI [S10]. | Credit-based annual plans, quote only; local and CI runs use no credits; 14-day trial [S10] |
| **Tricentis** (Tosca, Testim, qTest, NeoLoad) | March 2026: AI Workspace coordinating agents for test automation, creation, performance and quality intelligence, with **policy enforcement, approvals, auditability and human review gates**; 3,000+ customers [S12]. | Enterprise quote |
| **BrowserStack** | Self-healing agent for Selenium, Playwright and Appium that fixes locators at runtime and proposes permanent code updates with "transparent healing logs"; claims 40% fewer build failures (Nov 2025) [S13]. Test Companion agent in the IDE [S14]. | Bundled in Automate plans |
| **TestMu AI** (ex-LambdaTest) | Rebranded Jan 2026; agents that plan, write and orchestrate tests across UI, API, DB and performance; 18,000+ enterprise customers; roadmap includes agent-to-agent testing [S9]. | Tiered SaaS |
| **Applitools** | Visual AI (Eyes) plus Autonomous test generation; unlimited users and executions; priced by Test Units; Dedicated Cloud for regulated teams [S15]. | Starter trial free; paid plans by quote [S15] |

### 1.3 Feature matrix: Falcon vs the field

`●` shipped, `◐` partial or limited, `○` absent. Falcon cells are verified on `45c2094`; competitor cells come from their own public material, which is vendor-reported and not independently tested here.

| Capability | Falcon | Playwright agents | Cypress cy.prompt | Momentic | QA Wolf | mabl | BrowserStack | Tricentis |
|---|---|---|---|---|---|---|---|---|
| Self-healing locators | ● | ● | ● | ● | ● | ● | ● | ● |
| Healing **refuses** ambiguous matches by design | ● | ○ (may skip test) | ○ | ○ | n/a (humans) | ○ | ○ | ◐ |
| Human approval and rollback of each repair | ● | ○ | ○ | ○ | ● (managed humans) | ○ | ◐ (proposed code fix) | ● (review gates) |
| Published false-heal / precision numbers | ◐ (own corpus) | ○ | ○ | ○ | ○ | ○ | ○ (build-failure claim only) | ○ |
| Business-outcome assertions that gate "pass" | ◐ (contracts, hand-approved) | ○ | ○ | ◐ (AI assertions) | ● (humans) | ◐ | ○ | ◐ |
| Works with no LLM and no data leaving the machine | ● | ○ | ○ | ○ | ○ | ○ | ○ | ○ |
| Bring-your-own model (5 provider routes) | ● | ● | ○ | ○ | ○ | ○ | ○ | ○ |
| Test login / authenticated apps | ○ | ◐ (storageState) | ● | ● | ● | ● | ● | ● |
| Safe exploration (no destructive clicks) | ◐ (journey mode only) | ○ | n/a | ◐ | ● (humans) | ◐ | n/a | ◐ |
| Plugs into an existing Playwright suite | ◐ (static import/export) | ● | n/a | ○ | ● (exports Playwright) | ◐ | ● | ◐ |
| Installable package / CLI | ○ | ● | ● | ● | ● | ● | ● | ● |
| Hosted runs, dashboards, team accounts | ◐ (local dashboard) | ○ | ● | ● | ● | ● | ● | ● |
| Natural-language authoring | ○ | ● | ● | ● | ● | ● | ● | ● |
| MCP server / agent integration | ○ | ● | ◐ | ◐ | ○ | ● | ● | ◐ |
| Visual testing | ◐ (pixelmatch) | ○ | ◐ | ● | ● | ● | ● | ● |
| Mobile | ○ | ○ | ○ | ◐ | ● | ● | ● | ● |
| Audit trail with real identities, RBAC, SSO | ○ | ○ | ● | ● | ● | ● | ● | ● |
| Honest capability truth table in the repo | ● | n/a | n/a | ○ | ○ | ○ | ○ | ○ |

### 1.4 What the matrix says

1. **Healing alone is no longer a differentiator.** Eight out of eight compared products heal locators. Several bundle it free.
2. **Healing safety is not being published.** In the public material reviewed for this document, I found no competitor reporting a false-heal rate, a wrong-action rate or a refusal rate (absence in their docs does not prove they do not measure it). BrowserStack's "40% fewer build failures" [S13] is a *green-build* metric, which is exactly the metric that hides false greens. This is Falcon's opening.
3. **Governance is arriving at the top end only.** Tricentis added approvals, policy enforcement and auditability in March 2026 [S12], but for enterprise SAP-scale buyers. I found no offer of reviewable, refusal-first repair aimed at an ordinary Playwright team.
4. **Local-first and model-agnostic is almost empty space.** Every SaaS competitor needs your DOM in their cloud. Playwright's agents need an LLM. Falcon's deterministic tiers run with no key at all.
5. **Falcon loses badly on reach and convenience today**: login, packaging, hosted runs, natural-language authoring, mobile, team features.

### 1.5 Recommended positioning

> **Falcon: the verification layer for Playwright. Self-healing you can audit, and a green build you can trust.**

- **Who:** QA and platform teams already on Playwright, especially in regulated or security-conscious companies that cannot send DOM or screenshots to a vendor, and teams shipping lots of AI-written code who need proof, not vibes.
- **Promise:** keep your Playwright suite; Falcon adds evidence-backed repair that never guesses, business-outcome checks that stop false greens, and an opt-in, operator-keyed audit export (integrity and authenticity only; no identity attribution, no RBAC).
- **Against Playwright's free healer:** "Theirs may skip a broken test and keep you green. Ours refuses, explains, and asks."
- **Against SaaS platforms:** "Runs on your machine, with any model or none, and publishes its error rates."
- **Pricing hypothesis (to validate with buyers, not evidence):** Apache-2.0 core free forever; a paid team tier for the shared approval queue, identity-attributed audit trail, SSO and hosted evidence store, priced per team well below mabl/QA Wolf annual contracts (for reference: QA Wolf self-serve starts at $50 to $150 a month [S5], Octomind Pro $299 a month [S8], managed QA around $90K a year [S4]).

---

## Part 2: Technology analysis

### 2.1 What I checked

| Check | Result on `45c2094` |
|---|---|
| GitHub Actions, Falcon CI | **success**, [run 48429436191](https://github.com/eddieir/Falcon-Automation/actions/runs/48429436191). All 14 check runs green: regression, test, db-tls, shards 1-3, shard-negative, aggregate, browser-engines, onboarding-demo (Node 22 and 24), agent-telemetry, CodeQL (actions, javascript-typescript) |
| Last 15 workflow runs on `main` | 15 of 15 successful (9 Nov to 9 Dec 2026) |
| `npm ci` (Node 22.23.5, local) | OK |
| `npm audit --omit=dev --audit-level=high` | **0 vulnerabilities** |
| `npm audit` including dev | 7 (6 moderate, **1 high**): all under `allure` (dev). The high is `dompurify` SAFE_FOR_TEMPLATES bypass; the existing `overrides` pin `dompurify 3.4.17` is now itself flagged |
| `npm run test:unit` (local, as root) | 30 passed, 1 failed: `tests/unit/ContractStore.check.js:406` atomic-write check fails only as root. Same failure the 14 Nov audit reported (F-13), not yet fixed |
| Browser-backed suites | Not run locally: the sandbox cannot download Playwright browsers. CI is the authority and is green |
| Snyk | NOT APPLICABLE — excluded by owner security policy |

### 2.2 Architecture at a glance

- **Runtime:** Node.js ≥ 22, CommonJS JavaScript, Playwright 1.65.1 pinned; about 25,500 lines across `falcon.js` and `src/core/` (wc on `45c2094`).
- **Entry point:** `falcon.js` (932 lines) parses flags by hand and orchestrates discovery → generation → execution → healing → verification → reporting.
- **Discovery:** `SiteSweep` (bounded crawl), `PageAnalyser` (per-page element extraction and scenario generation), `ClickExplorer`, `JourneyExplorer` (state-aware bounded journeys, M1 #78).
- **Healing:** `src/core/AIHealer/` (tiered recovery, trust, adaptive retry) on top of `src/core/locator/` (element signatures, `CandidateMatcher`, `LocatorMemory` with revisioned approvals and a 30-day proposal TTL).
- **Business verification:** `src/core/outcome/` (Contract, ContractStore, navigation, data, backend, permission and access evaluators, `Verification`) so that a run without an approved contract cannot be reported as business-verified.
- **LLM layer:** `src/core/llm/` with OpenAI, Anthropic, Gemini, Azure OpenAI, OpenAI-compatible and Disabled providers; BYOK profiles store the env var name, never the key.
- **Scale-out:** `src/core/parallel/` page-level workers, deterministic sharding and a merge step that rejects incomplete input.
- **Migration:** `src/core/migrate/` static TypeScript import (compiler API, no code execution) and deterministic export (#159).
- **Reporting:** Allure, a local Express + Socket.IO dashboard (loopback by default, token required otherwise), run ledger and trend detection, flakiness tracking and quarantine.

### 2.3 Strengths worth protecting

1. **Refusal-first healing with real numbers.** `docs/benchmarks/healing-postchange.json`: 29 cases, precision 14/14, **0 false heals**, 14 refusals (all 7 near-ties, 3 role/action contradictions, 2 wrong destinations, 1 wrong target), 1 no-candidate.
2. **Human-in-the-loop by design.** Approve, reject, rollback; stale decisions return HTTP 409 with the current revision; proposals expire (`FALCON_LOCATOR_PROPOSAL_TTL_DAYS`).
3. **No false green as a tested invariant.** Exit codes and verification fail closed (CAP-22 SHIPPED; `Verification.check.js` covers "click succeeds, business outcome wrong → FAILED").
4. **Supply-chain discipline.** SHA-pinned actions, `permissions: contents: read`, digest-pinned Postgres, Playwright pin verification, production audit gate, CodeQL.
5. **Honesty as a feature.** `docs/CAPABILITY-TRUTH-TABLE.md` lists 32 capabilities: 14 SHIPPED, 12 PARTIAL, 5 PLANNED, 1 UNVERIFIED, each with evidence. I found nothing comparable in competitors' public material.
6. **Safe parsing in migration.** Import never executes user code; export refuses unsafe output paths.
7. **Model-agnostic and key-free path.** Deterministic tiers work without any provider.

### 2.4 Gaps and risks (re-verified from the 14 Nov audit)

| Audit item | Status on `45c2094` | Evidence |
|---|---|---|
| F-01 Healing evidence only on own corpus | **Improved, still open.** Corpus grew to 29 categorised cases with metrics, but it is still Falcon-authored; recall gap recorded | `docs/benchmarks/healing-postchange.json`; CAP-24 PARTIAL |
| F-02 Destructive clicks | **Partly fixed.** `JourneyExplorer` refuses state-changing verbs; the default `PageAnalyser` path still generates a click for every button | `src/core/JourneyExplorer.js:151`; `src/core/PageAnalyser.js:180-186` |
| F-03 No login | **Open.** Only an empty `storageState` is accepted on import; no login step, no per-role context | CAP-26 PLANNED; `docs/playwright-migration.md` |
| F-04 Pass ≠ business outcome | **Improved.** Contracts, evaluators and drafting exist; there is still no `--require-verified` flag | `grep require-verified` finds nothing |
| F-05 Third-party sites in CI | **Open.** `test` job still runs saucedemo.com and jsonplaceholder flows, `falcon.js --repeat=3` with no `--url`, and `npx playwright test` with a saucedemo `baseURL` | `.github/workflows/ci.yml:181-191,258,360`; `playwright.config.js:48` |
| F-06 Dangerous defaults | **Open.** `DEFAULT_URL = "https://www.saucedemo.com"`, no `--help`, unknown flags ignored, 30 `process.exit` calls | `falcon.js:70,697` |
| F-07 Not installable | **Open.** No `bin`, `files` or `private` in `package.json`; version still `1.0.0`; only tag `v1.0.0-mit` | `package.json`, `git ls-remote --tags` |
| F-08 Process tooling in product repo | **Open.** 27 agent definitions, 42 `phase-18-*` docs, docs folder 15 MB, CHANGELOG 1,380 lines | `.claude/agents/`, `docs/` |
| F-09 No customer evidence | **Open.** 4 stars, 0 forks, 22 open issues | GitHub API |
| F-11 Live AI unverified | **Improved.** Opt-in live checks for OpenAI, Anthropic, Gemini (#153); CAP-19 still UNVERIFIED | `tests/live/` |
| F-12 Very large modules | **Open.** `AIHealer.js` 1,131 lines, `HealingBenchmark.js` 1,093, `Dashboard.js` 1,058, `ContractStore.js` 999, `falcon.js` 932 | `wc -l` |
| F-13 Root-only unit failure, 3 harnesses | **Open.** Reproduced today | `tests/unit/ContractStore.check.js:406` |
| F-16 Dev advisories | **Worse.** Now 1 high (`dompurify`) plus 6 moderate, all via `allure` | `npm audit` |
| F-18 `console.log` in production code | **Open.** 28 occurrences under `src/` | `grep -rn console.log src` |

New gaps, compared with the market rather than the old audit:

- **No Playwright Test integration at runtime.** There is no `test.extend` fixture or reporter; a team cannot get Falcon healing *inside* their existing `npx playwright test` run.
- **No MCP server or agent interface.** Playwright, mabl and BrowserStack all expose their tooling to coding agents.
- **No natural-language intent layer.** Every SaaS competitor offers plain-English authoring.
- **No accessibility checks** in the product code.
- **No hosted or shared mode.** The dashboard is single-user with one shared token; approvals record the channel, not the person.

### 2.5 Technical verdict

**GO** as an open-source technical preview and for design-partner conversations. **NO-GO** for paid pilots until login, safe-by-default exploration, the CI third-party dependency and the install story are fixed (Part 3, Tier 0 and Tier 1). The engineering quality is high; the product surface is what is behind.

---

## Part 3: What to add or consider

### 3.1 The ten leaps

These are the strategic bets aimed at putting Falcon ahead on the dimension buyers are likely to care most about in 2027: *can I trust what the AI did to my tests?* Conditions: each leap is something I did not find in the public material of the competitors in Part 1, as of 10 Dec 2026; that is a gap in published evidence, not proof the capability is absent, and it should be re-checked before any public claim.

| # | Leap | Market gap (from public material reviewed) | Backlog items |
|---|---|---|---|
| L1 | **Published, independent healing scorecard**: precision, false-heal rate, wrong-action rate, refusal rate, with sample sizes, on real open-source apps Falcon did not write | Competitors publish green-build metrics only [S13] | A-01, A-02, A-03 |
| L2 | **False-green firewall**: a build cannot go green unless an approved business outcome was checked, and any skip or heal is surfaced as evidence | Playwright's healer may skip tests [S1]; outcome gating not found in reviewed material | B-01, B-02, B-03, B-04 |
| L3 | **Falcon inside Playwright**: a fixture and reporter that add verified healing and outcome checks to any existing `playwright test` run, zero migration | Everyone else replaces or wraps the runner | C-01, C-02, C-03 |
| L4 | **Local-first, model-optional by default**: the full product works with no key and no network; LLMs are optional, pluggable and budgeted | Every SaaS tool is cloud-only; Playwright agents need an LLM | D-01, D-02, D-03 |
| L5 | **Signed evidence bundles**: every heal, approval and verdict exported as a tamper-evident, identity-attributed record a compliance team can file | Tricentis has auditability for enterprise ERP only [S12] | E-01, E-02, E-03 |
| L6 | **Safe autonomous exploration**: default-deny destructive actions, dry-run, allow-lists, per-role login, data-reset hooks | Most tools assume humans or a disposable environment | F-01, F-02, F-03, F-04 |
| L7 | **Verifier for AI-written code**: a PR-scoped mode that tells a coding agent (via MCP) exactly which user journeys broke and why, with evidence | Meticulous and Momentic are moving here [S7][S17] but are closed SaaS | G-01, G-02, G-03 |
| L8 | **Intent-preserving natural language, compiled to deterministic Playwright**: plain English in, reviewed code and contracts out, no LLM at run time | NL tools run the LLM on every step, which is costly and non-deterministic [S2] | H-01, H-02 |
| L9 | **Change-aware CI**: run only journeys affected by a diff, with time and AI-cost budgets enforced (opt-in, unit-tested; end-to-end proof pending, see dated note) | Most competitors bill by run minutes or credits [S5][S10], so they gain nothing by running less | I-01, I-02 |
| L10 | **Open benchmark that includes competitors**: a neutral, reproducible harness where anyone can run Falcon, Playwright agents and others on the same corpus | Competitor-inclusive public benchmarks not found | A-04, A-05 |

### 3.2 Ranked backlog

Scoring: **Impact** 1 to 5 (customer value and competitive gap closed), **Effort** S (≤ 1 week), M (2 to 4 weeks), L (1 to 3 months), XL (more than a quarter). **Priority** follows impact divided by effort, with safety and credibility items forced to the top. "Gap closed" names the competitor or market fact from Part 1.

#### Tier 0: do now (credibility and safety, 2 to 4 weeks)

These cost little and remove the reasons an evaluator would stop in the first ten minutes.

| ID | Item | Impact | Effort | Gap closed / why | Done when |
|---|---|---|---|---|---|
| T0-01 | Remove every third-party site from CI: point `LoginTest`, `CheckoutTest`, API tests, `falcon.js --repeat=3` and `npx playwright test` at the local fixture and a local mock API | 5 | S | Breaks own rule in `CLAUDE.md`; one red run already skipped DB and E2E (audit F-05) | `grep -E "saucedemo|typicode" .github/workflows playwright.config.js tests/full_automation.test.js` is empty; CI green |
| T0-02 | Require `--url` or a plan; add `--help`; reject unknown flags with a non-zero exit; move to `node:util.parseArgs` | 5 | S | Every competitor CLI has help; Falcon crawls saucedemo by accident (`falcon.js:70`) | Regression test for `--help`, typo flag exits non-zero, no default URL |
| T0-03 | Default-deny destructive actions in `PageAnalyser` (reuse `JourneyExplorer`'s DESTRUCTIVE rule), plus `--dry-run` that lists intended actions | 5 | S | Only journey mode is safe today; a pre-run dry-run listing was not found in reviewed competitor material (L6) | Test: a "Delete account" button is refused and reported; dry-run performs zero clicks |
| T0-04 | Fix the root-only `ContractStore` atomic-write check (skip like its sibling) and set a coverage floor at today's value | 3 | S | Docker contributors see red (F-13) | `npm run test:unit` green as root; CI fails if coverage drops |
| T0-05 | Refresh the `dompurify` override (and `glob`/`minimatch`) so full `npm audit` has no high | 3 | S | Dev-chain high advisory appeared since the last audit | `npm audit` shows 0 high |
| T0-06 | Replace the 28 `console.log` calls in `src/` with `Logger` (or document CLI exceptions) | 2 | S | Engineering rule in `CLAUDE.md` | `grep -rn console.log src` returns only documented CLI output |
| T0-07 | Move agent and process tooling (`.claude/agents`, `src/production-cycle`, `tools/agent-telemetry`, phase-18 docs) out of the product package; collapse phase docs into an ADR log | 4 | M | Repo reads as an AI-process experiment, not a test tool (F-08); competitors present a clean product | Product package contains no process tooling; one current architecture doc |
| T0-08 | Start 5 design-partner conversations (target: regulated Playwright teams) using the audit's question list | 5 | S | No customer evidence at all (F-09); every funded competitor has named customers [S7] | 5 call notes; 2 teams willing to share a before/after app |

#### Tier 1: make it worth trying (1 to 2 months)

| ID | Item | Impact | Effort | Gap closed | Done when |
|---|---|---|---|---|---|
| F-01 | **Login support**: accept a Playwright `storageState` file and a scripted login step; never log credentials | 5 | M | Every SaaS competitor handles auth; Playwright agents rely on storageState [S2] | E2E against fixture login; secret canaries absent from logs and reports |
| F-02 | **Per-role contexts** (#82): isolated browser context per role, role-tagged results | 4 | M | Needed for permission contracts already in `outcome/` | Two roles run in parallel with no shared cookies; test proves isolation |
| C-01 | **Playwright Test fixture**: `import { test } from 'falcon/playwright'` gives verified healing and outcome checks inside an existing suite | 5 | M | Playwright agents and BrowserStack heal inside the runner [S1][S13]; Falcon cannot (L3) | A stock Playwright suite gains healing with a one-line import; proposals land in the review queue |
| C-02 | **Playwright reporter**: emits heal events, refusals, outcome verdicts and the verification class into the HTML report and Allure | 4 | S | Makes Falcon visible where teams already look | Reporter output covered by a regression test |
| P-01 | **Publish an npm package** with a `falcon` binary, `files` allow-list, semver, per-release notes; move media to Releases | 5 | M | All competitors install in one command; Falcon requires cloning a 15 MB repo (F-07) | `npx falcon --help` works from a clean directory; release tag and notes exist |
| B-01 | **`--require-verified`**: CI fails when no approved business assertion ran | 5 | S | Outcome-gated green builds not found in reviewed competitor material (L2) | Test: contractless run with flag exits non-zero |
| A-01 | **External healing benchmark**: 3 to 5 open-source apps, real UI refactors between two git tags, published precision, false-heal, wrong-action and refusal rates with n and confidence intervals | 5 | L | False-heal numbers not found in reviewed competitor material; Falcon's are self-authored (CAP-24) (L1) | Results doc + reproducible script; CAP-24 moves to SHIPPED |
| D-01 | **"No-key mode" as the headline**: document and test the full pipeline with `DisabledProvider`; label every AI feature as optional | 4 | S | SaaS tools and Playwright agents reviewed all need a cloud or an LLM (L4) | CI job runs the full demo with no provider env vars |
| A-02 | **Wrong-action detector**: after a heal, compare the post-action state (URL, network, DOM delta) to the remembered outcome and refuse if it differs | 5 | M | Closes the `wrong-target`/`wrong-destination` risk competitors ignore | New corpus cases where the healed click leads elsewhere are refused |
| U-01 | **Five-minute quickstart** on a real public demo app the user controls (Docker compose), not saucedemo | 4 | S | QA Wolf, Octomind and Momentic all offer free trials in minutes [S5][S6][S8] | Measured cold start under 5 minutes in CI on Node 22 and 24 |

#### Tier 2: pull ahead (2 to 4 months)

| ID | Item | Impact | Effort | Gap closed | Done when |
|---|---|---|---|---|---|
| B-02 | **Draft assertions from observation**: after each approved journey step, propose URL, heading, toast, network 2xx and data checks for a human to approve (extends contract drafting) | 5 | M | Turns "click worked" into "outcome checked" with minimal effort (L2) | Drafts appear in the review queue; approved drafts become contract assertions |
| B-03 | **Skip and heal transparency**: any skipped, quarantined or healed step is shown as a first-class verdict, never folded into "pass" | 4 | S | Direct answer to Playwright healer's skip behaviour [S1] | Report shows "passed with N heals, M skips" and CI can fail on thresholds |
| B-04 | **False-green budget in CI**: fail the build if heals or skips exceed a configured share of steps | 4 | S | Not found in reviewed competitor material | Threshold tested both sides |
| E-01 | **Identity-attributed approvals**: approvals record a person (GitHub, OIDC or signed CLI identity), not "cli" or "dashboard" | 5 | M | Required by regulated buyers; mabl, Tricentis, BrowserStack have team identity [S10][S12] | Audit entries carry a verified identity; test refuses anonymous approval when enforced |
| E-02 | **Signed evidence bundle** per run: hashes of screenshots, DOM snapshots, heals, approvals and verdicts, signed (e.g. Sigstore) and exportable | 5 | M | L5: tamper-evident test evidence not found in reviewed material | `falcon evidence verify` passes on a fresh bundle and fails after any byte changes |
| G-01 | **Falcon MCP server**: tools for "run journeys", "explain failure", "list pending heals", "propose contract" so coding agents can call Falcon | 5 | M | Playwright, mabl and BrowserStack expose agent interfaces [S1][S10][S14] (L7) | Works from Claude Code and VS Code; refuses approvals without a human |
| G-02 | **PR-scoped verification mode**: given a diff, run affected journeys and post a structured verdict (what broke, evidence, suggested fix) | 5 | L | Meticulous and Momentic sell this as SaaS [S7][S17] | GitHub Action posts a verdict on a sample PR |
| I-01 | **Change-aware selection**: map journeys to source files and routes; run only those affected | 4 | L | M5 roadmap; usage-billed competitors have no incentive to build it [S5][S10] | Benchmark shows ≥ 50% fewer runs with no missed failures on a seeded corpus |
| I-02 | **Time and AI-cost budgets**: hard per-run limits on wall time, tokens and spend, reported per provider | 4 | S | Token costs are the main complaint with MCP agents [S2] | Run stops cleanly at budget with an explicit verdict |
| F-03 | **Allow-list and data-reset hooks** for exploration (seed and teardown scripts) | 4 | M | Enables safe runs against shared staging (L6) | Destructive action allowed only on allow-listed selectors, with reset run afterwards |
| F-04 | **Form filling with typed test data** (email, phone, dates, boundaries) under the action policy | 4 | M | Discovery is click-only today (README) | Fixture forms submitted with valid and boundary data |
| C-03 | **Round-trip export of healed suites as clean Playwright code**, with a PR containing the approved locator changes | 4 | M | QA Wolf and Octomind sell "no lock-in Playwright export" [S5][S8] | Export of an approved heal produces a minimal diff that passes `tsc` and runs |
| R-01 | **Split large modules**: `falcon.js` into commands, `AIHealer` into tiers, `Dashboard` into routes and views | 3 | M | Maintenance speed (F-12) | No production file over 600 lines; behaviour unchanged by tests |
| R-02 | **One test harness**: move `tests/unit/*.check.js` into `node:test`, add per-file timeouts, run in parallel with isolated ports and temp dirs | 3 | M | 10+ minute serial regression job, hangs on broken env (F-13, F-14) | Regression job time halved; a broken browser fails in under 2 minutes |

#### Tier 3: lead the category (4 to 9 months)

| ID | Item | Impact | Effort | Gap closed | Done when |
|---|---|---|---|---|---|
| A-04 | **Open competitive benchmark** extending `benchmarks/competitive/` to include Playwright agents, Cypress cy.prompt and Stagehand on the same corpus, with a public leaderboard and the neutral protocol already in `docs/research/` | 5 | L | L10: competitor-inclusive public benchmarks not found | Anyone can reproduce the table from one command |
| A-05 | **Community corpus contributions**: a format and CI check so users can add anonymised before/after DOM pairs | 4 | M | Grows evidence beyond what one maintainer can write | First external corpus PR merged |
| H-01 | **Natural-language intent compiled to deterministic Playwright + contract**: the LLM writes a reviewed spec and contract once; runs are deterministic | 5 | L | NL competitors call the LLM on every run [S2][S6] (L8) | NL description produces a spec and contract a human approves; zero LLM calls at run time |
| H-02 | **Intent memory**: store the human-approved purpose of each step, so healing can check "same intent" not only "similar element" | 5 | L | Momentic sells "intent over selectors" [S7] but without refusal or audit | Corpus cases where a similar element has a different intent are refused |
| D-02 | **Local model support** (Ollama or any OpenAI-compatible local endpoint) certified by the live harness | 4 | M | AI help with zero data egress is rare among reviewed tools (L4) | Live check passes against a local model; CAP-19 updated |
| D-03 | **Provider-agnostic evaluation of LLM tier quality**: per-model precision and cost on the healing corpus | 4 | M | Turns BYOK into an advantage with data | Table per provider and model, reproducible |
| E-03 | **Team control plane** (self-hostable): shared review queue, RBAC, SSO/OIDC, retention and deletion policies | 5 | XL | Every enterprise competitor has this; it is also the paid tier | Two users with different roles; approvals respect RBAC; retention job tested |
| G-03 | **Agent-to-agent verification**: a contract format a coding agent can read before it changes UI, so it knows which outcomes must survive | 4 | L | TestMu AI lists agent-to-agent testing as roadmap [S9]; open standard is unclaimed | Coding agent honours contracts in a demo PR |
| V-01 | **Accessibility checks inside journeys** (axe-core) with the same approve/refuse workflow | 4 | M | M8 roadmap; Applitools, mabl, BrowserStack bundle accessibility | WCAG violations reported per journey step |
| V-02 | **Perceptual visual diffs** with anti-flake masking, approved like locators | 3 | M | Applitools and Meticulous lead on visual [S15][S17] | False-positive rate measured on a corpus |
| V-03 | **API and DB outcome checks inside journeys** (backend evaluators exist; expose them end to end) | 4 | M | TestMu AI markets UI + API + DB in one flow [S9] | One journey asserts UI, API response and DB row |
| O-01 | **Flake root-cause classifier** (timing, network, data, locator) using the run ledger, no LLM required | 4 | M | mabl and Tricentis sell root-cause insights [S10][S12] | Labelled corpus shows ≥ 80% correct class |
| O-02 | **Hosted evidence viewer** (optional, self-hostable): shareable links to a run's evidence bundle | 3 | L | Needed for teams; every SaaS has it | A reviewer opens a bundle link with no local setup |

#### Tier 4: consider later (after paying users ask)

| ID | Item | Impact | Effort | Note |
|---|---|---|---|---|
| M-01 | Mobile web emulation, then native via Appium | 3 | XL | QA Wolf, mabl, BrowserStack lead here [S4][S10][S13]; do not chase before the core wins |
| M-02 | Electron and desktop apps | 2 | L | Niche; follow demand |
| M-03 | Managed "Falcon Cloud" runners | 3 | XL | Only if design partners ask; conflicts with local-first story |
| M-04 | Marketplace integrations (Jira, Linear, Slack, Teams) for heal approvals | 3 | M | Cheap once identity exists |
| M-05 | SOC 2 readiness for the paid tier | 3 | L | Needed for enterprise sales, not for OSS adoption |
| M-06 | Performance and soak testing on a mid-size real app, tracked in CI | 3 | M | Audit F-15; also feeds the benchmark story |
| M-07 | Multi-tab, iframe and shadow-DOM depth in discovery | 3 | M | Common real-app blockers |

### 3.3 Go-to-market items (not code, but they decide the outcome)

| ID | Item | Impact | Effort | Why |
|---|---|---|---|---|
| GTM-01 | Reposition README and package description from "AI-Powered Autonomous Testing Framework" to "the verification layer for Playwright" | 5 | S | "AI testing" is crowded; "trustworthy healing" is empty space (1.4) |
| GTM-02 | Publish the healing scorecard as a standing page, updated each release | 5 | S | Becomes the reference others are compared with |
| GTM-03 | Write "Why we refuse" and "False greens in AI healers" technical posts with reproducible examples | 4 | S | Earns developer trust and search traffic |
| GTM-04 | Pull customer pilots (M7, Sep 2027) ahead of enterprise operations (M6) | 5 | S | Building governance before anyone pays is the largest strategic risk |
| GTM-05 | Add a second maintainer or reviewer | 5 | M | Bus factor of one blocks independent-review gates (#80, #103) and buyer trust |
| GTM-06 | Validate pricing with design partners: free core, paid team tier (identity, RBAC, shared queue, evidence store) | 4 | S | Pricing reference points in 1.5 |

### 3.4 Suggested sequence

| Window | Focus | Items |
|---|---|---|
| Next 4 weeks | Safe, honest, installable | T0-01 to T0-08, B-01, D-01 |
| 1 to 2 months | Reach real apps and real suites | F-01, F-02, C-01, C-02, P-01, U-01, A-02 |
| 2 to 4 months | Prove it and gate on it | A-01, B-02, B-03, B-04, E-01, E-02, G-01, I-02, C-03, R-01, R-02 |
| 4 to 9 months | Own the category | A-04, A-05, H-01, H-02, G-02, G-03, D-02, D-03, I-01, E-03, V-01 to V-03, O-01 |

This means updating the current roadmap: login and safe exploration (M2) stay first, but the Playwright fixture (M4) and external benchmark (M3) should move up alongside them, and customer pilots (M7) should run in parallel from now rather than after M6.

### 3.5 How to know Falcon is actually ahead

Track these as release gates. Each is measurable, and I found none of them published by the competitors reviewed above.

| Metric | Target by the end of Tier 2 |
|---|---|
| False-heal rate on the external corpus | ≤ 1%, with n ≥ 300 and a published confidence interval |
| Wrong-action rate after healing | 0 on the published corpus |
| Refusal rate on genuinely ambiguous cases | ≥ 95% |
| Share of CI greens backed by an approved business assertion | ≥ 80% for design-partner suites |
| Time from `npx falcon` to first verified run on a user's app | ≤ 10 minutes, including login |
| Runs that need an LLM | 0 required; LLM tier optional and budgeted |
| Design partners running Falcon in CI | ≥ 3 |

---

## Sources

Retrieved 9 to 10 December 2026. Pages marked "competitor page" are published by a rival vendor and are used only for figures not available from the vendor itself.

- [S1] Playwright, *Test agents*: https://playwright.dev/docs/test-agents
- [S2] Currents, *State of the Playwright AI ecosystem in 2026* (2 Mar 2026): https://currents.dev/posts/state-of-playwright-ai-ecosystem-in-2026
- [S3] Cypress, *cy.prompt joins Cypress Cloud as a core feature* (1 Jul 2026): https://www.cypress.io/blog/cy-prompt-joins-cypress-cloud-as-a-core-feature
- [S4] Bug0 (competitor page), *QA Wolf pricing* (updated 28 Aug 2026): https://bug0.com/knowledge-base/qa-wolf-pricing
- [S5] QA Wolf, *Pricing*: https://www.qawolf.com/pricing
- [S6] TechCrunch, *Momentic raises $15M to automate software testing* (24 Nov 2025): https://techcrunch.com/2025/11/24/momentic-raises-15m-to-automate-software-testing
- [S7] Momentic, *Series A*: https://momentic.ai/blog/series-a
- [S8] Bug0 (competitor page), *Octomind pricing* (19 Mar 2026): https://bug0.com/knowledge-base/octomind-pricing
- [S9] SiliconANGLE, *LambdaTest rebrands as TestMu AI* (12 Jan 2026): https://siliconangle.com/2026/01/12/lambdatest-rebrands-testmu-ai-become-agentic-quality-platform/
- [S10] mabl, *Pricing*: https://www.mabl.com/pricing
- [S11] BrowserStack, *BrowserStack AI*: https://browserstack.com/browserstack-ai
- [S12] Business Wire, *Tricentis introduces the first end-to-end enterprise agentic quality engineering platform* (10 Mar 2026): https://businesswire.com/news/home/20260310105536/en/Tricentis-Introduces-the-First-End-to-End-Enterprise-Agentic-Quality-Engineering-Platform-Accelerating-AI-Trust-and-Time-to-Value
- [S13] Yahoo Finance / PR Newswire, *BrowserStack unveils AI-powered self-healing agent* (17 Nov 2025): https://finance.yahoo.com/news/browserstack-unveils-ai-powered-self-130000020.html
- [S14] BrowserStack, *Test Companion*: https://www.browserstack.com/press/browserstack-launches-test-companion-agentic-ai-that-brings-complete-test-automation-into-the-ide
- [S15] Bug0 (competitor page), *Applitools pricing* (31 Jul 2026): https://bug0.com/knowledge-base/applitools-pricing ; Applitools pricing page: https://applitools.com/platform-pricing/
- [S16] EPAM SolutionsHub, *Healenium*: https://solutionshub.epam.com/solution/healenium
- [S17] Value Add VC, *Meticulous raises $15M Series A* (11 Oct 2026): https://valueaddvc.com/pulse/meticulous-15m-series-a-ai-testing-2026
- [S18] AgentMarketCap, *Browserbase funding and Stagehand* (6 Apr 2026): https://agentmarketcap.ai/blog/2026/04/06/browserbase-27m-series-a-headless-browser-cloud-web-browsing-agents
- [S19] Codenote, *AI software testing startups: the definitive 2026 guide*: https://codenote.net/en/posts/ai-software-testing-startups-2026/
- [S20] Gartner, *Magic Quadrant for AI-Augmented Software Testing Tools* (abstract): https://www.gartner.com/en/documents/7017598
- [S21] Gartner Symposium session, *Enterprise AI Coding Agents and AI-Augmented Software Testing Tools*: https://www.gartner.com/en/conferences/apac/symposium-australia/sessions/detail/4965489-Magic-Quadrant-Power-Session-Enterprise-AI-Coding-Agents-and-AI-Augmented-Software-Testing-Tools

Repository evidence: commit `45c2094`, CI [run 48429436191](https://github.com/eddieir/Falcon-Automation/actions/runs/48429436191), `docs/benchmarks/healing-postchange.json`, `docs/CAPABILITY-TRUTH-TABLE.md`, and the file and line references in Part 2. Prior audit: 14 Nov 2026 at `a3163e7`.
