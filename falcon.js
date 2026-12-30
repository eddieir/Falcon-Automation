#!/usr/bin/env node
/**
 * falcon.js — Falcon-Automation main entry point.
 *
 * Phase 10 — whole-app coverage:
 *   - A run now covers the whole application, not just its entry page.
 *     SiteSweep discovers the frontier with ClickExplorer and then, for
 *     every page it keeps, runs DOMIssueScanner + TestGenerator + TestRunner
 *     on that page. Until Phase 10 this file threw the crawler's results
 *     away: it logged the page count, re-navigated to the root URL and
 *     generated scenarios for that one page. The header comment below
 *     claimed per-page generation for seven phases while the code did no
 *     such thing — that claim is now true rather than aspirational.
 *   - Pages Falcon deliberately did not test (over --max-pages, past the
 *     budget, cross-origin, unreachable) are reported with a reason instead
 *     of vanishing. "What we didn't cover" is half of a coverage claim.
 *   - New flags: --max-pages=N, --budget-ms=N, --no-dedupe,
 *     --allow-cross-origin, and --single-page, which restores the
 *     pre-Phase-10 one-page pipeline verbatim for anyone depending on it.
 *
 * Phase 12 — repeat execution and an honest "unavailable" outcome:
 *   - --repeat=N re-executes each page's generated test plan N times (each
 *     page's plan is still generated only once) so an intermittent target
 *     gets multiple samples in a single run. N must be a positive integer no
 *     greater than 50 (comfortably above the 3 samples FlakinessTracker
 *     needs for a same-run verdict, capped well short of inflating a single
 *     run's cost or CI minutes unboundedly); omitted, it defaults to 1
 *     (today's behaviour, byte-identical apart from a `repetition: 1` field
 *     on result rows). Unlike --max-pages/--budget-ms, an invalid --repeat
 *     (non-numeric, non-integer, <= 0, > 50, or a conflicting duplicate) is
 *     a hard failure: Logger.error names the bad value and the process exits
 *     non-zero before the dashboard starts or the browser launches.
 *   - A target the AI-healing chain could not resolve at all is reported as
 *     its own "unavailable" status, distinct from "skipped" (an action
 *     nobody implements, never attempted) and from an ordinary "failed"
 *     (resolved but the interaction itself broke).
 *
 * Phase 3 additions (retained):
 *   - Real-time live dashboard (http://localhost:3000) — express + socket.io
 *     were already installed; now wired into every execution pipeline.
 *   - Dashboard events emitted for every test lifecycle moment so the live
 *     UI reflects the run in real time without polling.
 *   - --no-dashboard flag disables the server for headless CI environments
 *     that don't need a browser window.
 *
 * Phase 1/2 fixes (retained):
 *   const → let for uiIssues, TestRunner arity, executeExploratoryTest args,
 *   headless env var respected.
 */

require("dotenv").config({ quiet: true });
const { chromium }    = require("playwright");
const DOMIssueScanner = require("./src/core/DOMIssueScanner");
const ClickExplorer   = require("./src/core/ClickExplorer");
const Authenticator   = require("./src/core/Authenticator");
const CliArgs         = require("./src/core/CliArgs");
const TestRunner      = require("./src/core/TestRunner");
const TestGenerator   = require("./src/core/TestGenerator");
const SiteSweep       = require("./src/core/SiteSweep");
const Dashboard       = require("./src/core/Dashboard");
const Logger          = require("./utils/Logger");
const ReportManager   = require("./src/core/ReportManager");
const HealingReport   = require("./src/core/AIHealer/HealingReport");
const PlanFile        = require("./src/core/PlanFile");
const { parseParallelArgs, parseImpactArgs, parseBudgetArgs } = require("./src/core/parallel/Args");
const ParallelRunner  = require("./src/core/parallel/Runner");
const Impact          = require("./src/core/parallel/Impact");
const { RunBudget, refuseIfUnprovable, applyBudgetGate } = require("./src/core/parallel/RunBudget");
const InvocationContext = require("./src/core/llm/InvocationContext");
const { isKeyShapedValue } = require("./src/core/llm/transport/guardedFetch");
const ContractCli      = require("./src/core/outcome/ContractCli");
const ExecutionBinding = require("./src/core/outcome/ExecutionBinding");
const StrictCli = require("./src/core/outcome/StrictCli");
const JourneyCoordinator = require("./src/core/outcome/JourneyCoordinator");
const PROJECT_ROOT       = require("./src/core/util/projectRoot").projectRoot();

/**
 * Phase 15 — run history. Ledger options for this process.
 *
 * Normal runs use the ledger's own default path. FALCON_TEST_RUN_HISTORY_PATH is
 * honoured only when a test preload has set globalThis.__FALCON_TEST_SEAMS__, so
 * the variable does nothing otherwise. Tests that spawn falcon.js keep the repo's
 * data/run_history.json untouched by running with FALCON_RUN_HISTORY=off.
 */
const historyLedgerOptions = () => {
    const seam = globalThis.__FALCON_TEST_SEAMS__;
    const override = process.env.FALCON_TEST_RUN_HISTORY_PATH;
    if (seam && seam.runHistory === true && typeof override === "string" && override) {
        return { filePath: override };
    }
    return {};
};

/**
 * Append this run to the ledger and log trend flags. Never throws, never
 * touches process.exitCode (SEC-11, SEC-12): history is advisory.
 */
const recordRun = async ({ incomplete, report, coverage, repeat, startedAt }) => {
    try {
        const { RunLedger } = require("./src/core/history/RunLedger");
        if (!RunLedger.isEnabled(process.env) || process.argv.includes("--require-verified")) return;
        const ledgerOptions = historyLedgerOptions();
        const { buildRunRecord } = require("./src/core/history/RunRecord");
        const { getGitInfo } = require("./src/core/history/GitInfo");
        const { evaluate, parseTrendSettings } = require("./src/core/history/TrendDetector");

        let pendingDepth = 0;
        let quarantineCount = 0;
        try { pendingDepth = require("./src/core/AIHealer/HealingTrust").list().length; } catch { /* snapshot unavailable */ }
        try {
            quarantineCount = require("./src/core/FlakinessTracker").list().filter((e) => e && e.quarantined).length;
        } catch { /* snapshot unavailable */ }

        const record = buildRunRecord({
            report,
            coverage: incomplete ? null : coverage,
            healLog: HealingReport._instance.logs,
            pendingDepth,
            quarantineCount,
            repeat,
            durationMs: Date.now() - startedAt,
            incomplete,
            git: getGitInfo(),
        });
        const ledger = new RunLedger(ledgerOptions);
        const appended = await ledger.append(record);
        if (!appended.ok) return;

        let settings;
        try {
            settings = parseTrendSettings(process.env);
        } catch (error) {
            Logger.warning(`⚠️  ${error.setting || "FALCON_TREND_*"} is invalid — using the default trend settings.`);
            settings = {};
        }
        const { flags } = evaluate(ledger.load().runs, record, settings);
        if (flags.length > 0) {
            Logger.info(`history: ${flags.length} flag(s): ${flags.map((f) => f.signal).join(", ")}`);
        }
    } catch (error) {
        try { Logger.warning(`⚠️  Run history was not recorded (${error && error.code ? error.code : "error"}).`); } catch { /* never fail the run */ }
    }
};

/**
 * Read a `--flag=<number>` argument.
 *
 * A typo'd or negative bound is treated as "not supplied" rather than as an
 * instruction: `--max-pages=abc` silently becoming NaN would disable the cap
 * altogether, which is the opposite of what someone passing a cap wants.
 */
const numericArg = (args, name, fallback) => {
    const prefix = `--${name}=`;
    const raw = args.find((a) => a.startsWith(prefix));
    if (!raw) return fallback;
    const value = Number(raw.slice(prefix.length));
    if (!Number.isFinite(value) || value <= 0) {
        Logger.warning(`⚠️  Ignoring ${raw} — expected a positive number; using ${fallback}.`);
        return fallback;
    }
    return value;
};

/** Hard upper bound for --repeat=N — see the Phase 12 header comment above. */
const MAX_REPEAT = 50;

/**
 * Read `--repeat=<N>`, the one flag Falcon must fail hard on rather than
 * fall back for (AC-02): --max-pages/--budget-ms above treat a bad value as
 * "not supplied" because silently disabling a bound is safe, but silently
 * defaulting an invalid repeat count would let a broken invocation run
 * anyway and report a green(ish) result nobody actually asked for.
 *
 * Absent --repeat ⇒ 1 (no-op, today's behaviour). Present but invalid
 * (non-numeric, non-integer, <= 0, > MAX_REPEAT) or a duplicate/conflicting
 * --repeat= occurrence ⇒ Logger.error naming the offending value, followed
 * by process.exit(1) — the caller in the IIFE below does this before the
 * dashboard starts or the browser launches, so a bad flag never produces a
 * partial run.
 *
 * @param {string[]} args
 * @returns {number|null} the validated count, or null if invalid (the
 *   caller has already logged why and must exit non-zero)
 */
const requireRepeatCount = (args) => {
    const prefix = "--repeat=";
    const occurrences = args.filter((a) => a.startsWith(prefix));
    if (occurrences.length === 0) return 1;

    const rawValues = [...new Set(occurrences.map((a) => a.slice(prefix.length)))];
    if (rawValues.length > 1) {
        Logger.error(
            `❌ Conflicting --repeat values supplied (${rawValues.join(", ")}) — pass --repeat once.`
        );
        return null;
    }

    const raw = rawValues[0];
    if (raw.trim() === "") {
        Logger.error("❌ --repeat requires a value, e.g. --repeat=3.");
        return null;
    }

    const value = Number(raw);
    if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0 || value > MAX_REPEAT) {
        Logger.error(
            `❌ Invalid --repeat=${raw} — expected an integer between 1 and ${MAX_REPEAT}.`
        );
        return null;
    }

    return value;
};

/**
 * Flags that could carry a credential VALUE. A key must never reach this
 * process via argv (it would land in shell history, `ps`, and process
 * listings) — any of these, with or without a value, is a hard failure
 * named only by the flag, never by whatever value followed it.
 */
const KEY_CARRIER_FLAGS = ["--llm-api-key", "--api-key", "--llm-key", "--key", "--token"];

/**
 * Reject any argv entry that is, or assigns a value to, a key-carrier flag.
 * Checked before anything else touches argv so a credential-shaped
 * invocation never reaches logging, parsing, or provider resolution.
 *
 * @param {string[]} args
 * @returns {boolean} true iff no key-carrier flag was found
 */
const rejectKeyCarrierFlags = (args) => {
    for (const flag of KEY_CARRIER_FLAGS) {
        const prefix = `${flag}=`;
        if (args.includes(flag) || args.some((a) => a.startsWith(prefix))) {
            Logger.error(`❌ ${flag} is not accepted — a credential must never be passed on the command line.`);
            return false;
        }
    }
    return true;
};

/**
 * Strictly read a `--<flag>=<value>` BYOK flag (--llm-profile, --llm-provider,
 * --llm-model). Unlike --max-pages/--budget-ms, a bad occurrence here is a
 * hard failure (mirrors AC-02's --repeat convention): an empty value, a
 * duplicate/conflicting occurrence, or a credential-shaped value all exit
 * non-zero before any browser/page work, naming only the flag — never the
 * value, which could itself be a leaked credential.
 *
 * @param {string[]} args
 * @param {string} flag - flag name without the leading `--` (e.g. "llm-model")
 * @returns {{ok:true, value:(string|undefined)}|{ok:false}}
 */
const readStrictValueFlag = (args, flag) => {
    const prefix = `--${flag}=`;
    const occurrences = args.filter((a) => a.startsWith(prefix));
    if (occurrences.length === 0) return { ok: true, value: undefined };

    const rawValues = [...new Set(occurrences.map((a) => a.slice(prefix.length)))];
    if (rawValues.length > 1) {
        Logger.error(`❌ Conflicting --${flag} values supplied — pass --${flag} once.`);
        return { ok: false };
    }
    if (occurrences.length > 1) {
        Logger.error(`❌ --${flag} supplied more than once — pass it once.`);
        return { ok: false };
    }

    const raw = rawValues[0];
    if (raw.trim() === "") {
        Logger.error(`❌ --${flag} requires a value, e.g. --${flag}=<value>.`);
        return { ok: false };
    }
    if (isKeyShapedValue(raw)) {
        Logger.error(`❌ --${flag} was given a credential-shaped value — a key must never be passed on the command line.`);
        return { ok: false };
    }

    return { ok: true, value: raw };
};

/** Count a page's scenario outcomes, "deduped" included. */
const tally = (results) => results.reduce((counts, r) => {
    counts[r.status] = (counts[r.status] || 0) + 1;
    return counts;
}, {});

/**
 * Per-page row for the report.
 *
 * The scenario objects themselves already appear once in the report's flat
 * `tests` array; repeating them under every page would roughly double the
 * size of every report to say nothing new, so a page carries its tally and
 * its counts instead.
 */
const pageBreakdown = (p) => ({
    url: p.url,
    status: p.status,
    ...(p.reason ? { reason: p.reason } : {}),
    scenariosGenerated: p.scenariosGenerated || 0,
    scenariosDeduplicated: p.scenariosDeduplicated || 0,
    durationMs: p.durationMs || 0,
    uiIssues: p.uiIssues.length,
    summary: tally(p.results),
});

/**
 * #89 (opt-in, multiJourney mode only): compute a `selection` section for
 * falcon.run-summary v1 (design 3.3) from --select-impacted/--base against
 * the approved-contract plan files, which are this mode's only discrete,
 * named "test ids". Fail-closed: any map/read/git problem falls back to
 * mode:"full" (never a silent skip, never PASS for something unselected).
 */
async function computeImpactSelection({ impactArgs, allIds, mandatoryIds = [] } = {}) {
    if (impactArgs.fullRun || !impactArgs.select || !impactArgs.base) return null;
    let headRevision = null;
    try {
        headRevision = require("./src/core/history/GitInfo").getGitInfo().sha;
    } catch { /* unknown head: Impact still fails closed via git-failure below */ }
    // #91 item 1d: the TRUSTED map is read from the base revision via
    // `git show <base>:<path>` (execFile, validated SHA, bounded path,
    // size-capped) — never from the proposed working tree, so a PR cannot
    // widen its own selection by editing the map file it ships with. A PR
    // that changes the map file itself still triggers full run because
    // that path change appears in `changedPaths` and is unmapped/global.
    let map = null;
    const mapRead = await Impact.getMapAtRevision({ base: impactArgs.base, relPath: impactArgs.select, cwd: PROJECT_ROOT });
    if (mapRead.ok) {
        try {
            map = JSON.parse(mapRead.raw);
        } catch {
            map = null; // malformed JSON: Impact.selectImpacted treats null as "no-map" and falls back to full
        }
    } else {
        map = null; // absent/unreadable base copy: full fallback, never read the working tree copy
    }
    // #89 item 1a: freshness is "map.baseRevision is an ancestor-or-equal of
    // both --base and head", verified via git (never the old self
    // -referential map.baseRevision === --base equality, which can never
    // hold because the trusted map is read from <base>'s own commit).
    // Changed paths are then computed over map.baseRevision..head rather
    // than --base..head, so every change since the map was computed is
    // considered.
    let ancestryVerified;
    let changed = [];
    const haveHead = headRevision && /^[0-9a-f]{40}$/.test(headRevision);
    if (map && typeof map === "object" && typeof map.baseRevision === "string" && haveHead) {
        const [ancOfBase, ancOfHead] = await Promise.all([
            Impact.isAncestorOrEqual({ ancestor: map.baseRevision, descendant: impactArgs.base, cwd: PROJECT_ROOT }),
            Impact.isAncestorOrEqual({ ancestor: map.baseRevision, descendant: headRevision, cwd: PROJECT_ROOT }),
        ]);
        ancestryVerified = ancOfBase && ancOfHead;
        if (ancestryVerified) {
            const got = await Impact.getChangedPaths({ base: map.baseRevision, head: headRevision, cwd: PROJECT_ROOT });
            if (got.ok) changed = got.changed;
            else ancestryVerified = false; // can't safely enumerate changes -> fail closed
        }
    } else if (haveHead) {
        ancestryVerified = false;
    }
    // #89 item 1b: an unsafe dirty working tree (tracked uncommitted edits
    // or untracked files) is folded into the changed-path set so it can
    // never be silently missed by a selection computed purely from
    // committed diffs.
    const dirty = await Impact.getDirtyTreePaths({ cwd: PROJECT_ROOT });
    if (!dirty.ok) {
        ancestryVerified = false;
    } else if (dirty.paths.length > 0) {
        changed = [...changed, ...dirty.paths];
    }
    // #89 item 1b: the map file itself must not have changed between the
    // TRUSTED `--base` commit and `head` — a PR editing the map after it
    // was trusted at `--base` cannot be allowed to widen its own
    // selection. This is a *separate* diff from map.baseRevision..head
    // above: the map's own historical introduction between
    // map.baseRevision and `--base` is expected and must not trip this.
    let mapChanged = false;
    if (haveHead && /^[0-9a-f]{40}$/.test(impactArgs.base)) {
        const baseToHead = await Impact.getChangedPaths({ base: impactArgs.base, head: headRevision, cwd: PROJECT_ROOT });
        if (!baseToHead.ok) mapChanged = true; // can't prove the map is unchanged -> fail closed
        else mapChanged = baseToHead.changed.includes(impactArgs.select);
    }
    // The map's own path legitimately appears in the map.baseRevision..head
    // diff whenever the map was introduced after map.baseRevision (expected,
    // historical) — that question is already answered precisely by
    // `mapChanged` above (base..head only), so exclude it here to avoid a
    // spurious "unmapped-path" fallback on every selected run.
    const changedForSelection = changed.filter((p) => p !== impactArgs.select);
    const result = Impact.selectImpacted({
        map, changed: changedForSelection, allIds, optIn: true, headRevision, baseRevision: impactArgs.base, project: impactArgs.project,
        mandatoryIds, ancestryVerified, mapChanged,
    });
    return result;
}

/** Coverage totals derived from a page list, for callers that don't build their own. */
const deriveCoverage = (pages) => ({
    pagesDiscovered: pages.length,
    pagesTested: pages.filter((p) => p.status === "tested").length,
    pagesSkipped: pages.filter((p) => p.status === "skipped").length,
    pagesUnreachable: pages.filter((p) => p.status === "unreachable").length,
    scenariosGenerated: pages.reduce((n, p) => n + (p.scenariosGenerated || 0), 0),
    scenariosDeduplicated: pages.reduce((n, p) => n + (p.scenariosDeduplicated || 0), 0),
    budgetExhausted: false,
});

/**
 * Coerce whatever SiteSweep returned into the documented SweepResult shape.
 *
 * Everything downstream — the tally, the exit code, the coverage line —
 * indexes into this structure, and a missing array here would turn a
 * reporting gap into a crash that loses the whole run's results. This file
 * has guarded ClickExplorer's return value the same way since Phase 2.
 */
const normalizeSweep = (result, entryUrl) => {
    const raw = result && typeof result === "object" ? result : {};
    if (!Array.isArray(raw.pages)) {
        Logger.warning("⚠️  SiteSweep returned no page list — reporting the run as covering nothing.");
    }
    const pages = (Array.isArray(raw.pages) ? raw.pages : [])
        .filter((p) => p && typeof p === "object")
        .map((p) => ({
            ...p,
            results:  Array.isArray(p.results)  ? p.results  : [],
            uiIssues: Array.isArray(p.uiIssues) ? p.uiIssues : [],
        }));
    return {
        entryUrl: raw.entryUrl || entryUrl,
        pages,
        coverage: raw.coverage && typeof raw.coverage === "object"
            ? raw.coverage
            : deriveCoverage(pages),
    };
};

/** Phase 10 default: sweep the whole application from the entry URL. */
const runWholeApp = async (context, entryUrl, emit, opts) => {
    Logger.info(
        `🧭 Sweeping ${entryUrl} — up to ${opts.maxPages} page(s), ` +
        `${(opts.budgetMs / 1000).toFixed(0)} s budget, dedupe ${opts.dedupe ? "on" : "off"}, ` +
        `${opts.sameOriginOnly ? "same-origin only" : "cross-origin allowed"}, ` +
        `repeat=${opts.repeat ?? 1}…`
    );

    // pageStart/pageComplete stream straight through to the dashboard's
    // coverage panel; per-scenario events are emitted by the caller once the
    // sweep's results have been flattened.
    const sweep = new SiteSweep(context, { ...opts, onEvent: emit });
    const result = normalizeSweep(await sweep.run(entryUrl), entryUrl);

    for (const p of result.pages) emit("explorerPage", { url: p.url });
    return result;
};

/**
 * --single-page: the pre-Phase-10 pipeline, unchanged.
 *
 * Kept verbatim — same steps, same order, same log lines, same discarded
 * crawl — because the flag exists precisely for anyone whose scripts or
 * expectations are pinned to that behaviour. Its one page is returned in
 * SweepResult shape so the reporting path below stays common to both modes.
 */
const runEntryPageOnly = async (context, url, emit, repeatCount = 1, providerContext = null, savePlanPath = null) => {
    Logger.warning("⚠️  --single-page: only the entry page will be tested (pre-Phase-10 behaviour).");
    const startedAt = Date.now();

    const page = await context.newPage();
    await page.goto(url, { waitUntil: "load" });
    Logger.info(`✅ Loaded: ${url}`);
    emit("explorerPage", { url });

    // ── Step 1: Detect UI Issues ─────────────────────────────────────────────
    Logger.info("🔍 Step 1: Detecting UI issues with DOMIssueScanner…");
    const domIssueScanner = new DOMIssueScanner(page);
    let uiIssues = await domIssueScanner.detectUIIssues();
    if (!Array.isArray(uiIssues)) {
        Logger.warning("⚠️  detectUIIssues() did not return an array — defaulting to []");
        uiIssues = [];
    }
    Logger.info(`  → ${uiIssues.length} issue(s) found`);

    // ── Step 2: Explore Click Paths ──────────────────────────────────────────
    Logger.info("🔍 Step 2: Mapping site with ClickExplorer…");
    const clickExplorer = new ClickExplorer(page);
    await clickExplorer.explore();
    let visitedPages = clickExplorer.visitedPages;
    if (!(visitedPages instanceof Set)) {
        Logger.warning("⚠️  visitedPages is not a Set — defaulting to empty Set");
        visitedPages = new Set();
    }

    Array.from(visitedPages).forEach((u) => emit("explorerPage", { url: u }));
    Logger.info(`  → ${visitedPages.size} page(s) explored`);

    // ── Step 3: DOM-Driven Test Generation ───────────────────────────────────
    Logger.info("🔍 Step 3: Generating test scenarios from DOM analysis…");

    // Re-navigate to the root to generate scenarios from the main page
    await page.goto(url, { waitUntil: "domcontentloaded" }).catch(() => {});

    const generator = new TestGenerator(page);
    const testPlan  = await generator.generateTestScenarios();
    Logger.info(`  → ${testPlan.test_scenarios.length} scenario(s) generated for ${testPlan.url}`);
    if (savePlanPath) {
        await PlanFile.save(savePlanPath, testPlan);
        Logger.info(`💾 Test plan saved (${testPlan.test_scenarios.length} scenario(s)) — replay it with --plan.`);
    }

    // ── Step 4: Execute Generated Test Plan ──────────────────────────────────
    Logger.info(`▶  Step 4: Executing generated test scenarios (repeat=${repeatCount})…`);
    const results = await TestRunner.runRepeatedTestPlan(page, testPlan, repeatCount, { providerContext });

    const only = {
        url,
        status: "tested",
        scenariosGenerated: testPlan.test_scenarios.length,
        scenariosDeduplicated: 0,
        results,
        uiIssues,
        durationMs: Date.now() - startedAt,
    };
    // The crawl's own page list is reported as discovered-but-skipped rather
    // than dropped: --single-page is a deliberate narrowing, and the report
    // should say what that narrowing cost.
    // Compared normalized: the crawl records whatever URL the browser settled
    // on, so a `--url=https://x.com` entry comes back as `https://x.com/` and a
    // raw !== comparison would list the entry page as skipped alongside the
    // tested copy of itself.
    const entryKey = SiteSweep.normalizeUrl(url) ?? url;
    const skipped = Array.from(visitedPages)
        .filter((u) => (SiteSweep.normalizeUrl(u) ?? u) !== entryKey)
        .map((u) => ({
            url: u,
            status: "skipped",
            reason: "single-page",
            scenariosGenerated: 0,
            scenariosDeduplicated: 0,
            results: [],
            uiIssues: [],
            durationMs: 0,
        }));

    const pages = [only, ...skipped];
    return { entryUrl: url, pages, coverage: deriveCoverage(pages) };
};

/**
 * WP-77R: fixture identities for `accessEquals` assertions. Loaded only when
 * the bound contract actually needs one; any failure (missing file, bad JSON,
 * unsafe path) yields {} so the assertion fails closed as
 * `unavailable`/`identity_unknown` rather than silently substituting a
 * credential. Always returns a fresh deep copy so concurrent journeys never
 * share a mutable identity object. Never logged.
 *
 * `FALCON_IDENTITIES_PATH` (absolute path), when set, overrides the default
 * `fixtures/identities.json` lookup — the same pattern as
 * `FALCON_LOCATOR_SALT`: tests use this to point at a private, per-run file
 * instead of mutating the shared repo-root fixture (see GH #164: concurrent
 * regression files racing on that one shared file produced intermittent
 * `unavailable` accessEquals outcomes). Since this value can come from the
 * environment (including `.env`), it is deliberately restricted to the OS
 * temp directory — never an operator-chosen arbitrary path — checked by
 * realpath (so a `/var` -> `/private/var` symlink on macOS, or any other
 * symlink hop, is resolved before the containment check). An override
 * outside that boundary, or one that fails to resolve, is a hard
 * misconfiguration: falcon.js exits with a clear error rather than silently
 * falling back to the default path. The resolved override still also goes
 * through `LocalSource.readFileJson`'s own-directory confinement.
 */
const loadIdentitiesFor = async (binding) => {
    const needs = Boolean(
        binding && binding.ok
        && binding.contract.assertions.some((a) => a.check === "accessEquals")
    );
    if (!needs) return {};
    const path = require("path");
    const override = typeof process.env.FALCON_IDENTITIES_PATH === "string" ? process.env.FALCON_IDENTITIES_PATH.trim() : "";
    let relFile = "fixtures/identities.json";
    let baseDir = PROJECT_ROOT;
    if (override) {
        const fs = require("fs");
        const os = require("os");
        let realOverride, realTmp;
        try {
            realOverride = fs.realpathSync(override);
            realTmp = fs.realpathSync(os.tmpdir());
        } catch {
            Logger.error("❌ FALCON_IDENTITIES_PATH must point to an existing file; it did not resolve.");
            process.exit(2);
        }
        const rel = path.relative(realTmp, realOverride);
        const inside = rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
        if (!inside) {
            Logger.error("❌ FALCON_IDENTITIES_PATH must resolve inside the OS temp directory.");
            process.exit(2);
        }
        relFile = path.basename(realOverride);
        baseDir = path.dirname(realOverride);
    }
    try {
        const LocalSource = require("./src/core/outcome/LocalSource");
        const read = await LocalSource.readFileJson(relFile, baseDir);
        if (read.ok && read.body && typeof read.body === "object") return structuredClone(read.body);
    } catch {
        return {};
    }
    return {};
};

/** Every `--plan=<value>` occurrence, in order (the legacy reader rejects repeats). */
const collectPlanValues = (args) => {
    const values = [];
    for (const a of args.filter((x) => x.startsWith("--plan="))) {
        const v = a.slice("--plan=".length);
        if (v.trim() === "") {
            Logger.error("❌ --plan requires a value, e.g. --plan=<file>.");
            return { ok: false };
        }
        if (isKeyShapedValue(v)) {
            Logger.error("❌ --plan was given a credential-shaped value — a key must never be passed on the command line.");
            return { ok: false };
        }
        values.push(v);
    }
    return { ok: true, values };
};

/**
 * --plan=<file>: replay a saved plan through the same TestRunner → AIHealer
 * path every other mode uses. No discovery, no crawl: the plan is the test.
 */
const runSavedPlan = async (context, plan, emit, repeatCount = 1, providerContext = null, contractBinding = null, identities = {}, runnerOptions = {}) => {
    const startedAt = Date.now();
    const page = await context.newPage();
    await page.goto(plan.url, { waitUntil: "load" });
    Logger.info(`✅ Loaded: ${plan.url}`);
    emit("explorerPage", { url: plan.url });
    Logger.info(`▶  Running saved plan: ${plan.test_scenarios.length} step(s), repeat=${repeatCount}…`);
    const results = await TestRunner.runRepeatedTestPlan(page, plan, repeatCount, { providerContext, contractBinding, baseDir: PROJECT_ROOT, identities, ...runnerOptions });
    const only = {
        url: plan.url,
        status: "tested",
        scenariosGenerated: plan.test_scenarios.length,
        scenariosDeduplicated: 0,
        results,
        uiIssues: [],
        durationMs: Date.now() - startedAt,
    };
    return { entryUrl: plan.url, pages: [only], coverage: deriveCoverage([only]) };
};

(async () => {
    const args        = process.argv.slice(2);

    if (StrictCli.wantsStrict(args) && !StrictCli.discardPreviousReport()) {
        Logger.error("❌ Strict run refused: the previous report could not be removed.");
        await Logger.flush();
        process.exit(1);
    }

    // These commands exit before a decision exists; with strict flags an exit 0 would read as ALLOW.
    if (StrictCli.wantsStrict(args) && args.some((a) => /^(--contract-|--help$|-h$)/.test(a))) {
        Logger.error("❌ --require-verified cannot be combined with contract commands or --help.");
        await Logger.flush();
        process.exit(2);
    }

    // A key must never come from argv (AC: key-carrier flags). Checked first,
    // before any other parsing or logging touches these args.
    if (!rejectKeyCarrierFlags(args)) {
        await Logger.flush();
        process.exit(1);
    }

    if (CliArgs.wantsHelp(args)) {
        process.stdout.write(`${CliArgs.USAGE}\n`);
        return;
    }
    const argError = CliArgs.unknownArgError(args);
    if (argError) {
        Logger.error(`❌ ${argError}`);
        await Logger.flush();
        process.exit(2);
    }

    // D4: npm-only preflight and read-only proposal inspection. Both run
    // before any other argument is parsed, make no network call, and never
    // touch the dashboard/browser/provider paths below. Printed via
    // console.log/console.error directly (not Logger), the same way --help
    // above is — Logger lazily creates reports/execution.log in the project
    // directory on first write, a side effect these two bounded, read-mostly
    // commands must not have.
    if (args[0] === "preflight") {
        const Preflight = require("./src/core/integration/Preflight");
        const result = await Preflight.run(args.slice(1), process.env);
        // Exit only once the text has been flushed: exiting at once cuts off piped output.
        process.stdout.write(`${result.lines.join("\n")}\n`, () => process.exit(result.exitCode));
        return;
    }
    if (args[0] === "proposals") {
        const ReviewCli = require("./src/core/integration/ReviewCli");
        const { sanitizeField } = require("./src/core/util/OutputSafe");
        const sub = args[1];
        const fail = (message, code) => {
            console.error(`❌ ${message}`);
            process.exit(code);
        };
        if (sub !== "list" && sub !== "show") {
            fail("Unknown proposals command. Use: proposals list | proposals show <key>", 2);
        }
        if (sub === "show" && !args[2]) {
            fail("Usage: falcon proposals show <key>", 2);
        }
        if (sub === "list" && args.length > 2) {
            fail("Usage: falcon proposals list", 2);
        }
        if (sub === "show" && args.length > 3) {
            fail("Usage: falcon proposals show <key>", 2);
        }
        const read = ReviewCli.loadProposalsReadOnly(ReviewCli.locatorMemoryPath(process.env));
        if (!read.ok) fail(sanitizeField(read.error), 2);
        const ttlDays = ReviewCli.ttlDaysFromEnv(process.env);
        const deps = { ttlDays, isExpired: (seenAt) => ReviewCli.isProposalExpired(seenAt, ttlDays) };
        let text;
        if (sub === "list") {
            text = ReviewCli.printLocatorList(Array.from(read.entries.values()), deps);
        } else {
            const key = args[2];
            const entry = read.entries.get(key);
            if (!entry) fail(`No tracked identity for key "${sanitizeField(key)}".`, 1);
            text = ReviewCli.printLocatorEntry(entry, deps);
        }
        process.stdout.write(`${text}\n`, () => process.exit(0));
        return;
    }

    // #89/#91 (opt-in, Phase 17): --select-impacted/--base/--full-run and the
    // --max-*/--budget-global-cap flags are strict and validated before any
    // other work. Unset (the default) leaves every existing exit code and
    // behavior unchanged; a malformed value is rejected input (exit 2), the
    // same convention as --shard/--run-id above.
    const impactArgs = parseImpactArgs(args);
    if (!impactArgs.ok) {
        Logger.error(`❌ ${impactArgs.message}`);
        await Logger.flush();
        process.exit(2);
    }
    const budgetArgs = parseBudgetArgs(args);
    if (!budgetArgs.ok) {
        Logger.error(`❌ ${budgetArgs.message}`);
        await Logger.flush();
        process.exit(2);
    }
    const earlyShardArgs = parseParallelArgs(args);
    const shardTotalForBudget = earlyShardArgs.ok && earlyShardArgs.shard ? earlyShardArgs.shard.total : null;
    const unprovable = refuseIfUnprovable({ shardTotal: shardTotalForBudget, globalCapRequested: budgetArgs.globalCapRequested });
    if (unprovable.refuse) {
        Logger.error(`❌ --shard cannot be combined with --budget-global-cap: a single real-time cap across independent shard processes cannot be proven (${unprovable.reason}).`);
        await Logger.flush();
        process.exit(unprovable.exitCode);
    }
    // One RunBudget instance for the whole process (design 3.2): unset limits
    // (the default) leave today's unlimited behavior untouched.
    let runBudget = null;
    if (budgetArgs.hasAny) {
        try {
            runBudget = RunBudget.create(budgetArgs.limits);
        } catch (error) {
            Logger.error(`❌ ${error.message}`);
            await Logger.flush();
            process.exit(2);
        }
    }

    // Safe interaction default: destructive-looking controls are skipped unless the
    // operator opts in (--interaction=..., --allow-action=...). Resolved before any browser work.
    const InteractionPolicy = require("./src/core/InteractionPolicy");
    const interaction = InteractionPolicy.resolve(args, process.env);
    if (!interaction.ok) {
        Logger.error(`❌ ${interaction.message}`);
        await Logger.flush();
        process.exit(2);
    }
    InteractionPolicy.configure(interaction);
    if (interaction.mode !== "safe" || interaction.allow.length > 0) {
        Logger.info(`🛡  Interaction mode: ${interaction.mode}${interaction.allow.length ? ` (allow: ${interaction.allow.length} pattern(s))` : ""}`);
    }

    const contractCli = await ContractCli.run(args, {
        repoRoot: PROJECT_ROOT,
        stdin: process.stdin,
        stdout: process.stdout,
        isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    });
    if (contractCli.handled) {
        await Logger.flush();
        process.exit(contractCli.code);
    }

    let strictStart = null;
    if (StrictCli.wantsStrict(args)) {
        strictStart = StrictCli.begin(args);
        if (!strictStart.ok) {
            Logger.error(`❌ ${strictStart.message}`);
            await Logger.flush();
            process.exit(strictStart.exitCode);
        }
    }

    // Saved plans: a rejected plan is input the user must fix (exit 2), checked
    // before the dashboard or the browser exist.
    // WP-77I-S2: approved-contract multi-journey mode = more than one --plan,
    // or --plan with --workers N>1 (never with --shard: that stays refused).
    const planValues    = collectPlanValues(args);
    const earlyParallel = parseParallelArgs(args);
    if (!planValues.ok) {
        await Logger.flush();
        process.exit(1);
    }
    const multiJourney = planValues.values.length > 0 && earlyParallel.ok && earlyParallel.shard === null
        && (planValues.values.length > 1 || earlyParallel.workers > 1);
    const planFlag     = multiJourney ? { ok: true, value: undefined } : readStrictValueFlag(args, "plan");
    const savePlanFlag = readStrictValueFlag(args, "save-plan");
    if (!planFlag.ok || !savePlanFlag.ok) {
        await Logger.flush();
        process.exit(1);
    }
    const planPath     = planFlag.value;
    const savePlanPath = savePlanFlag.value;
    if (planPath && (savePlanPath || args.includes("--single-page"))) {
        Logger.error("❌ --plan replays a saved plan; it cannot be combined with --save-plan or --single-page.");
        await Logger.flush();
        process.exit(1);
    }
    if (savePlanPath && !args.includes("--single-page")) {
        Logger.error("❌ --save-plan needs --single-page: a sweep produces one plan per page.");
        await Logger.flush();
        process.exit(1);
    }
    if (multiJourney && (savePlanFlag.value || args.includes("--single-page"))) {
        Logger.error("❌ --plan replays a saved plan; it cannot be combined with --save-plan or --single-page.");
        await Logger.flush();
        process.exit(1);
    }
    let savedPlan = null;
    let contractBinding = null;
    if (planPath) {
        try {
            savedPlan = await PlanFile.load(planPath);
        } catch (error) {
            Logger.error(`❌ ${error.message}`);
            await Logger.flush();
            process.exit(error instanceof PlanFile.PlanError ? 2 : 1);
        }
        // GS12: the approved contract is bound (schema, digest, journey,
        // approval state) before any browser exists. A failed binding does
        // not stop the interaction steps; the verify step reports it unavailable.
        if (savedPlan.contract) {
            const storeRootFlag = readStrictValueFlag(args, "store-root");
            if (!storeRootFlag.ok) {
                await Logger.flush();
                process.exit(1);
            }
            contractBinding = await ExecutionBinding.bind({
                contractFile: savedPlan.contract.file,
                journeyId: savedPlan.contract.journeyId,
                storeRoot: storeRootFlag.value,
                repoRoot: PROJECT_ROOT,
            });
            if (contractBinding.ok) Logger.info(`🔐 Contract bound: journey ${contractBinding.journeyId}, ${contractBinding.digest}`);
            else Logger.warning(`⚠️ Contract not bound (${contractBinding.code}); business assertions will be reported unavailable.`);
        }
    }

    let strict = null;
    if (strictStart) {
        strict = StrictCli.bind(strictStart, contractBinding);
        if (!strict.ok) {
            Logger.error(`❌ ${strict.message}`);
            await Logger.flush();
            process.exit(strict.exitCode);
        }
    }

    let identities = await loadIdentitiesFor(contractBinding);

    const urlArg      = args.find((a) => a.startsWith("--url="));
    const rawUrl      = urlArg ? urlArg.slice("--url=".length) : (savedPlan ? savedPlan.url : "");
    const url         = !rawUrl || rawUrl.startsWith("http") ? rawUrl : `https://${rawUrl}`;
    // No default target: Falcon never crawls a site the operator did not name. `merge` crawls nothing.
    if (!urlArg && !savedPlan && !multiJourney && args[0] !== "merge") {
        Logger.error("❌ --url=<url> is required (or --plan=<file>). Run with --help.");
        await Logger.flush();
        process.exit(2);
    }
    if (savedPlan && new URL(url).origin !== new URL(savedPlan.url).origin) {
        Logger.error("❌ --url does not match the origin of the saved plan's URL.");
        await Logger.flush();
        process.exit(2);
    }
    // Opt-in authentication for the application under test. Resolved before any
    // browser work; secrets come only from the environment, never from argv.
    const authResolved = Authenticator.resolve(args, process.env);
    if (!authResolved.ok) {
        Logger.error(`❌ ${authResolved.message}`);
        await Logger.flush();
        process.exit(2);
    }
    const authConfig = authResolved.config;
    if (authConfig) {
        try {
            Authenticator.checkOrigins(authConfig, url);
            Authenticator.contextOptions(authConfig);
        } catch (error) {
            Logger.error(`❌ Authentication setup refused (${error.code || "error"}): ${error.message}`);
            await Logger.flush();
            process.exit(2);
        }
    }
    // Default off in CI (process.env.CI is the conventional signal nearly
    // every CI system sets) so a headless run never blocks on a dashboard
    // server nobody can see; --dashboard forces it back on if ever needed.
    const noDashboard = args.includes("--no-dashboard")
        || (process.env.CI === "true" && !args.includes("--dashboard"));

    // Sweep bounds. The defaults match SiteSweep's own so that passing
    // nothing and passing the documented default produce the same run.
    const singlePage       = args.includes("--single-page");
    const maxPages         = numericArg(args, "max-pages", 20);
    const budgetMs         = numericArg(args, "budget-ms", 600_000);
    const dedupe           = !args.includes("--no-dedupe");
    const sameOriginOnly   = !args.includes("--allow-cross-origin");

    // Phase 16: parallel/shard/merge flags are strict and parsed before the
    // dashboard or the browser. `merge` is a separate command with its own
    // exit codes (0/1 validated, 2 rejected input, 3 state not durable).
    const parallel = parseParallelArgs(args);
    if (args[0] === "merge") {
        const argError = ParallelRunner.checkMergeArgv(args) || (parallel.ok ? null : parallel.message);
        if (argError) {
            Logger.error(`❌ ${argError}`);
            await Logger.flush();
            process.exit(2);
        }
        const expect = ParallelRunner.parseMergeExpect(args);
        if (!expect.ok) {
            Logger.error(`❌ ${expect.message}`);
            await Logger.flush();
            process.exit(2);
        }
        const code = await ParallelRunner.runMerge({
            merge: { ...parallel.merge, expectRunId: expect.expectRunId, expectCommit: expect.expectCommit }, paths: ParallelRunner.defaultPaths(PROJECT_ROOT),
        });
        await Logger.flush();
        process.exit(code);
    }
    if (!parallel.ok) {
        Logger.error(`❌ ${parallel.message}`);
        await Logger.flush();
        process.exit(1);
    }
    const parallelRun = !multiJourney && (parallel.shard !== null || parallel.workers > 1);
    if (authConfig && (parallelRun || multiJourney)) {
        Logger.error("❌ --auth-* options are not supported with --workers, --shard or several approved-contract plans yet; refusing to run unauthenticated.");
        await Logger.flush();
        process.exit(2);
    }
    if (parallelRun && (singlePage || savedPlan)) {
        Logger.error("❌ --single-page and --plan cannot be combined with --workers or --shard.");
        await Logger.flush();
        process.exit(1);
    }

    // AC-02: unlike max-pages/budget-ms above, an invalid --repeat is a hard
    // failure — process.exit(1) here, before the dashboard starts or the
    // browser launches, so a typo'd flag never produces a partial run.
    const repeatCount = requireRepeatCount(args);
    if (repeatCount === null) {
        process.exit(1);
    }

    // BYOK (ADR-0019): resolve --llm-profile/--llm-provider/--llm-model once,
    // at startup, after argument validation and before any browser/page
    // work. `providerContext` stays `null` when no --llm-* flag was given at
    // all, which keeps the Phase 17 process-level default unchanged (AC23).
    const llmProfileFlag  = readStrictValueFlag(args, "llm-profile");
    const llmProviderFlag = readStrictValueFlag(args, "llm-provider");
    const llmModelFlag    = readStrictValueFlag(args, "llm-model");
    if (!llmProfileFlag.ok || !llmProviderFlag.ok || !llmModelFlag.ok) {
        await Logger.flush();
        process.exit(1);
    }

    const invocationResult = await InvocationContext.resolveFromFlags({
        llmProfile: llmProfileFlag.value,
        llmProvider: llmProviderFlag.value,
        llmModel: llmModelFlag.value,
    });
    if (!invocationResult.ok) {
        Logger.error(`❌ BYOK configuration error: ${invocationResult.errorCode}`);
        await Logger.flush();
        process.exit(1);
    }
    const providerContext = invocationResult.context;

    const headless = process.env.HEADLESS !== "false";

    // ── Dashboard ─────────────────────────────────────────────────────────────
    const dashboard = new Dashboard({ port: Number(process.env.DASHBOARD_PORT) || 3000 }); // host: DASHBOARD_HOST, default 127.0.0.1
    let dashboardUp = false;
    if (!noDashboard && !multiJourney) {
        try {
            await dashboard.start(); // prints http://localhost:3000
            dashboardUp = true;
        } catch (error) {
            // A refusal to expose an unauthenticated dashboard is a
            // configuration error, not a transient failure: running on
            // without it would hide the misconfiguration.
            if (error.code === "DASHBOARD_EXPOSED_WITHOUT_TOKEN") {
                Logger.error(`❌ ${error.message}`);
                process.exit(1);
            }
            Logger.warning(`⚠️  Dashboard failed to start (${error.message}) — continuing without it.`);
        }
    }

    const emit = (name, payload) => {
        if (dashboardUp) dashboard.emit(name, payload);
    };

    // ── WP-77I-S2: approved-contract journeys on in-process workers ─────────
    // Whole journeys are scheduled across workers by JourneyCoordinator; each
    // journey gets its own BrowserContext and its own deep-copied plan and
    // identities. Approval is re-checked at merge time and a report is only
    // trusted when every journey's revalidation succeeded.
    if (multiJourney) {
        const mFail = async (message) => {
            Logger.error(`❌ ${message}`);
            await Logger.flush();
            process.exit(1);
        };
        if (urlArg) await mFail("--url cannot be combined with several approved-contract plans; each plan carries its own URL.");
        const storeRootFlag = readStrictValueFlag(args, "store-root");
        if (!storeRootFlag.ok) {
            await Logger.flush();
            process.exit(1);
        }
        // #89 (opt-in): select-impacted ids map to plan file basenames here,
        // the only discrete "test id" this mode has. `--full-run` always
        // wins (computeImpactSelection returns null), which keeps every
        // journey in scope and matches today's unchanged default.
        const allJourneyIds = planValues.values.map((f) => require("path").basename(f));
        // #91 item 1b: ids named via --mandatory are gate ids that selection
        // can never skip, even when the impact map does not mention them.
        const selection = await computeImpactSelection({ impactArgs, allIds: allJourneyIds, mandatoryIds: impactArgs.mandatory || [] });
        const selectedIds = selection && selection.mode === "selected" ? new Set(selection.selected) : null;

        const journeys = [];
        const notTestedEntries = [];
        for (const file of planValues.values) {
            const id = require("path").basename(file);
            if (selectedIds && !selectedIds.has(id)) {
                // #91: a budget cap (coarse, one "pages" unit per journey —
                // JourneyCoordinator's loop is outside this file's allowed
                // scope, so this file can only gate which journeys enter it)
                // never turns an unselected journey into anything but
                // NOT_TESTED; selection and budget never produce PASS.
                notTestedEntries.push({ binding: { journeyId: id }, rows: [{ name: `Journey ${id}`, status: "skipped", reason: "NOT_TESTED" }], revalidation: null, notTested: true });
                continue;
            }
            if (runBudget) {
                const reservation = runBudget.reserve("pages", 1);
                if (!reservation || reservation.ok === false) {
                    notTestedEntries.push({ binding: { journeyId: id }, rows: [{ name: `Journey ${id}`, status: "skipped", reason: "budget-exhausted" }], revalidation: null, notTested: true });
                    continue;
                }
            }
            try {
                journeys.push({ planFile: file, plan: await PlanFile.load(file) });
            } catch (error) {
                Logger.error(`❌ ${error.message}`);
                await Logger.flush();
                process.exit(error instanceof PlanFile.PlanError ? 2 : 1);
            }
        }
        const configCheck = JourneyCoordinator.validateConfig({ journeys, workers: parallel.workers, shard: null });
        if (!configCheck.ok) await mFail(`Approved-contract run refused (${configCheck.code}).`);

        const mReport = new ReportManager();
        mReport.startRun();
        const mStartedAt = Date.now();
        let mBrowser;
        try {
            mBrowser = await chromium.launch({ headless });
            Logger.info(`▶  ${journeys.length} approved-contract journey(s) on ${Math.min(parallel.workers, journeys.length)} in-process worker(s)…`);
            const coordinated = await JourneyCoordinator.run({
                journeys,
                workers: parallel.workers,
                storeRoot: storeRootFlag.value,
                repoRoot: PROJECT_ROOT,
                // The context lifecycle (open, run, always close) lives in
                // JourneyCoordinator.runIsolated: a failed close() is flagged
                // as cleanupFailed and never replaces the journey's own result.
                executeJourney: ({ plan, binding }) => JourneyCoordinator.runIsolated(
                    () => mBrowser.newContext(),
                    async (jContext) => {
                        const jIdentities = await loadIdentitiesFor(binding);
                        const sweep = await runSavedPlan(jContext, plan, () => {}, repeatCount, providerContext, binding, jIdentities);
                        return { rows: sweep.pages.flatMap((p) => p.results), pages: sweep.pages };
                    }
                ),
            });
            if (!coordinated.ok) {
                Logger.error(`❌ Approved-contract run refused (${coordinated.code}).`);
                process.exitCode = 1;
            } else {
                for (const e of coordinated.entries) {
                    if (e.cleanupFailed) Logger.error(`❌ Journey ${e.journeyId}: execution context could not be closed (JOURNEY_CLEANUP_FAILED); isolation is uncertain, so this run cannot pass.`);
                }
                const allPages = coordinated.entries.flatMap((e) => (Array.isArray(e.pages) ? e.pages : []));
                const budgetSnapshot = runBudget ? runBudget.snapshot() : null;
                // #91 item 1c: any NOT_TESTED outcome (selection skip or
                // budget-exhausted skip) is a degraded run and must never
                // report VERIFIED/COMPLETE — only the existing non-verified
                // vocabulary (UNVERIFIED/PARTIAL) applies.
                const hasNotTested = notTestedEntries.length > 0;
                let runSummary = null;
                if (selection || budgetSnapshot || hasNotTested) {
                    runSummary = {
                        schema: "falcon.run-summary", version: 1, runId: mStartedAt.toString(36), project: null,
                        commit: "unknown", startedAt: new Date(mStartedAt).toISOString(), endedAt: new Date().toISOString(),
                        mode: "multi-journey",
                        verification: hasNotTested ? "UNVERIFIED" : "VERIFIED",
                        completion: hasNotTested ? "PARTIAL" : "COMPLETE",
                        outcomes: notTestedEntries.map((e) => ({ id: e.binding.journeyId, status: "NOT_TESTED" })),
                        ...(selection ? { selection: selection.provenance } : {}),
                    };
                    if (budgetSnapshot) runSummary = applyBudgetGate(runSummary, budgetSnapshot);
                }
                const report = mReport.generateReport({
                    tests: [],
                    uiIssues: allPages.flatMap((p) => p.uiIssues || []),
                    healingEvents: HealingReport._instance.logs,
                    coverage: deriveCoverage(allPages),
                    pages: allPages.map(pageBreakdown),
                    journeyEntries: [
                        ...coordinated.entries.map((e) => ({ binding: e.binding, rows: e.rows, revalidation: e.revalidation, ...(e.cleanupFailed ? { cleanupFailed: true } : {}) })),
                        ...notTestedEntries,
                    ],
                    requireRevalidation: true,
                    ...(runSummary ? { runSummary } : {}),
                });
                await recordRun({
                    incomplete: false, report, coverage: deriveCoverage(allPages), repeat: repeatCount, startedAt: mStartedAt,
                });
                // #91: an exhausted budget is PARTIAL/UNVERIFIED and must never
                // exit success, even when every journey that did run passed.
                if (budgetSnapshot && budgetSnapshot.status === "EXHAUSTED") process.exitCode = 1;
            }
        } catch (error) {
            Logger.error(`❌ Fatal error: ${error && error.code ? error.code : "error"}`);
            process.exitCode = 1;
        } finally {
            await Logger.flush();
            if (mBrowser) await mBrowser.close();
        }
        return;
    }

    // ── Phase 16: sharded / multi-worker run (never reached by default) ──────
    if (parallelRun) {
        let pBrowser;
        try {
            pBrowser = await chromium.launch({ headless });
            let commit = "unknown";
            try { commit = require("./src/core/history/GitInfo").getGitInfo().sha; } catch { /* unknown */ }
            process.exitCode = await ParallelRunner.run({
                browser: pBrowser, parsed: parallel, url, emit, repoRoot: PROJECT_ROOT, commit,
                startedAt: Date.now(),
                sweepOpts: { maxPages, budgetMs, dedupe, sameOriginOnly, repeat: repeatCount, providerContext },
            });
        } catch (error) {
            Logger.error(`❌ Fatal error: ${error.message}`);
            process.exitCode = 1;
        } finally {
            await Logger.flush();
            if (pBrowser) await pBrowser.close();
            if (dashboardUp) await dashboard.stop();
        }
        return;
    }

    // ── Browser ───────────────────────────────────────────────────────────────
    let browser;
    const reportManager = new ReportManager();
    reportManager.startRun();
    const runStartedAt = Date.now();

    Logger.info(`🌍 Navigating to ${url}…`);

    try {
        browser = await chromium.launch({ headless });
        const context = await browser.newContext(Authenticator.contextOptions(authConfig));
        if (authConfig) {
            const authSummary = await Authenticator.authenticate(context, authConfig, process.env, url);
            Logger.info(`🔑 Authenticated for the run (${authSummary.mode}${authSummary.savedState ? ", state saved" : ""}).`);
        }

        const sweep = savedPlan
            ? await runSavedPlan(context, savedPlan, emit, repeatCount, providerContext, contractBinding, identities,
                strict ? { strict: true, settleMs: strict.settleMs, onObserved: strict.onObserved, healerOptions: StrictCli.healerOptions() } : {})
            : singlePage
            ? await runEntryPageOnly(context, url, emit, repeatCount, providerContext, savePlanPath)
            : await runWholeApp(context, url, emit, {
                maxPages,
                budgetMs,
                dedupe,
                sameOriginOnly,
                repeat: repeatCount,
                providerContext,
            });

        // One flat array for ReportManager: the tally, the pass/fail branch
        // and the exit code are properties of the run, not of any one page.
        // The per-page breakdown rides alongside in `pages`.
        const results  = sweep.pages.flatMap((p) => p.results);
        const uiIssues = sweep.pages.flatMap((p) => p.uiIssues);

        // Emit each result to the dashboard. "deduped" is deliberately not
        // emitted: it is a bookkeeping entry for a scenario that was never
        // executed on this page, so surfacing it as a test lifecycle event
        // would inflate the live counters with work that did not happen.
        for (const r of results) {
            if (r.status === "passed") {
                emit("testPass", { name: r.name, duration: r.duration });
            } else if (r.status === "failed") {
                emit("testFail", { name: r.name, error: r.error });
            } else if (r.status === "skipped") {
                emit("testSkip", { name: r.name, reason: r.reason });
            } else if (r.status === "quarantined") {
                emit("testQuarantined", { name: r.name, error: r.error });
            } else if (r.status === "unavailable") {
                // Phase 12: a target the healing chain could not resolve at
                // all. The dashboard has no dedicated "unavailable" lifecycle
                // event, and it would need its own contract change to gain
                // one; "testFail" already renders the failure honestly (name
                // + error) without the live view silently dropping the row,
                // which is what a missing branch here would do.
                emit("testFail", { name: r.name, error: r.error });
            }
        }

        // The numbered step banners only describe the single-page pipeline;
        // a sweep has no fixed step count, so it gets an unnumbered line
        // rather than a stale "Step 5".
        Logger.info(singlePage
            ? "📊 Step 5: Writing exploratory report…"
            : "📊 Writing exploratory report…");
        // executeExploratoryTest() only formats and writes the summary — it
        // never touches this.page — and SiteSweep has already closed the
        // pages it opened, so there is no live page to hand it here.
        await new TestRunner(null, null, { providerContext }).executeExploratoryTest({
            uiIssues,
            exploredPages: sweep.pages.map((p) => p.url),
        });

        const report = reportManager.generateReport({
            tests: results,
            uiIssues,
            healingEvents: HealingReport._instance.logs,
            coverage: sweep.coverage,
            pages: sweep.pages.map(pageBreakdown),
            ...(strict ? { strict: { runId: strict.runId, decide: (r) => strict.decide({ rows: results, report: r }) } } : {}),
        });
        if (strict) emit("releaseDecision", report.strictDecision);
        await recordRun({
            incomplete: false, report, coverage: sweep.coverage, repeat: repeatCount, startedAt: runStartedAt,
        });
    } catch (error) {
        const crashReport = reportManager.generateReport({
            tests: [{ name: "falcon.js", status: "failed", error: strict ? "the run did not finish" : error.message }],
            ...(strict ? { strict: { runId: strict.runId, decide: (r) => strict.decide({ rows: [], report: r }) } } : {}),
        });
        if (strict) emit("releaseDecision", crashReport.strictDecision);
        await recordRun({
            incomplete: true, report: crashReport, coverage: null, repeat: repeatCount, startedAt: runStartedAt,
        });
        const fatal = strict ? "the run did not finish" : error.message;
        Logger.error(`❌ Fatal error: ${fatal}`);
        if (!strict) console.error(error);
        emit("testFail", { name: "falcon.js", error: fatal });
    } finally {
        await Logger.flush();
        if (browser) await browser.close();

        if (dashboardUp) {
            const lingerMs = Number(process.env.DASHBOARD_LINGER_MS) || 60_000;
            Logger.info(`🖥  Dashboard will stay up for ${(lingerMs / 1000).toFixed(0)} s — open ${dashboard.safeUrl} to review results.`);
            Logger.info("    Press Ctrl-C to exit early.");
            await new Promise((r) => setTimeout(r, lingerMs));
            await dashboard.stop();
        }
    }
})();
