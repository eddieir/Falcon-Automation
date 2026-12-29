const fs = require("fs");
const path = require("path");
const { summarizeHealing } = require("./AIHealer/HealingSummary");
const Verification = require("./outcome/Verification");
const FailureClusters = require("./FailureClusters");
const Logger = require("../../utils/Logger");

/**
 * ReportManager — produces an accurate, structured test-run summary.
 *
 * Accepts the full results array from TestRunner and tallies real outcomes.
 * The report is written to ./reports/test-report.json and a human-readable
 * summary is printed to stdout.
 *
 * Phase 6 fix — CI results were not actually gating anything.
 *   Every scenario test file (LoginTest, CheckoutTest, UserApiTest,
 *   ProductApiTest, UserDBTest, OrderDBTest) reports its outcome by calling
 *   this method and then lets the Node process exit naturally. Node exits
 *   0 unless something explicitly sets a non-zero code or an exception
 *   escapes every try/catch — and every one of these files wraps its whole
 *   run in try/catch, so a real test failure was still reported as
 *   "FAILED" on screen and in test-report.json, but the process itself
 *   always exited 0. Since CI steps are plain `run: node tests/...js`
 *   commands with no separate result check, this meant a genuine failure
 *   never turned a CI step red — the pipeline was only ever failing on an
 *   actual crash, not on a failed assertion.
 *
 *   Fixed by setting `process.exitCode` here based on the tallied result.
 *   `process.exitCode` (not `process.exit()`) is used deliberately: it lets
 *   the event loop drain naturally — any pending async Logger writes or
 *   file I/O still complete — while still producing the correct exit code
 *   once Node has nothing left to do.
 *
 * Report schema:
 * {
 *   "runId":      "<ISO timestamp>",
 *   "duration":   "<seconds>s",
 *   "summary": {
 *     "total":       <n>,
 *     "passed":      <n>,
 *     "failed":      <n>,
 *     "skipped":     <n>,
 *     "quarantined": <n>,
 *     "deduped":     <n>,
 *     "unavailable": <n>
 *   },
 *   "result":  "PASSED" | "FAILED" | "PARTIAL" | "NO_TESTS_RUN",
 *   "tests":   [ { name, status, duration, error? }, … ],
 *   "uiIssues":        [ … ],
 *   "healingEvents":   [ … ],
 *   "healing":         { healedCount, unapprovedCount, healed[], refusals{}, review } (only when events exist),
 *   "coverage":        { … } | null,
 *   "pages":           [ { url, status, reason?, … }, … ]
 * }
 *
 * Phase 9 — "quarantined" is a fourth valid status (FlakinessTracker):
 * TestRunner reports a scenario this way instead of "failed" when a human
 * has explicitly quarantined it. It is deliberately excluded from the
 * `failed` tally and from the pass/fail branches below, so a run with only
 * quarantined failures (and zero real ones) still reports PASSED and exits
 * 0 — that's the entire point of quarantining. It is never merged into
 * `passed` either: a quarantined scenario that is still actually failing
 * stays visible as its own bucket, not silently counted as green.
 *
 * Phase 10 — "deduped" is a fifth valid status, and a reporting-only one.
 * SiteSweep records it for a scenario whose instruction (action + locator +
 * value) is byte-identical to one already run on an earlier page — a nav bar
 * repeated across eleven pages. Such a scenario is never executed a second
 * time, so it has no outcome to tally: it is excluded from `passed`,
 * `failed`, `skipped` and `quarantined` alike, it takes no part in the
 * pass/fail branches, and it can never change the exit code. It is counted
 * in its own bucket for the same reason quarantined is — the deduplication
 * is a claim about coverage, and a claim you can't count is not auditable.
 *
 * Phase 11 — "skipped" joins "deduped" as a status that proves nothing on
 * its own. Before this phase, a run whose scenarios were all `skipped` (a
 * target the healer never even got to try, back when a missing target
 * short-circuited before reaching AIHealer) still reported PASSED, because
 * `failed` was zero — the exact class of false green Phase 6 exists to
 * kill, just reached through `skipped` instead of a swallowed exception.
 * `passed`, `failed` and `quarantined` are the only statuses that describe a
 * scenario this run actually reached a verdict on; a run where none of them
 * occurred — everything `skipped` and/or `deduped` — verified nothing and
 * must report NO_TESTS_RUN and exit 1 exactly as an empty run does, even
 * though `total` is nonzero.
 *
 * Phase 12 — "unavailable" is a sixth valid status: a target the AI-healing
 * chain could not resolve at all (AIHealer's chain-exhausted throws, marked
 * `error.code === "TARGET_UNAVAILABLE"`), as distinct from "skipped" (a
 * genuinely unknown action, never attempted) and from an ordinary "failed"
 * (resolved but the interaction itself broke). It behaves like "failed" for
 * gating — `unavailable` counts toward `verified` and a nonzero count means
 * the run cannot report PASSED — but is tallied and printed in its own
 * bucket so the two failure kinds stay distinguishable. A quarantined
 * scenario whose underlying outcome was "unavailable" still reports status
 * "quarantined" (unchanged); the underlying detail rides along as a
 * `outcome: "unavailable"` field on that row rather than a new compound
 * status.
 *
 * `coverage` and `pages` are persisted verbatim as the sweep reported them
 * (see the SweepResult shape in docs/governance/PHASE-PLANS.md). Nothing here derives or
 * second-guesses them: the run's tally comes from `tests`, and a report that
 * recomputed coverage from a different source could disagree with itself.
 */
const StrictCli = require("./outcome/StrictCli");
const DecisionRender = require("./outcome/AllureDecision");

class ReportManager {
    constructor() {
        this._startTime = null;
    }

    /**
     * One-line coverage summary, e.g.
     *   Pages: 11 tested, 2 skipped (max-pages) | Scenarios: 184 generated, 93 deduped
     *
     * The skip reasons are named rather than just counted. "2 skipped" invites
     * the reader to assume a crawl limitation; "(max-pages)" tells them it was
     * their own bound and that raising it would cover more, which is the whole
     * difference between a coverage report and a coverage excuse. Exposed as a
     * static so a test can assert the wording without parsing stdout.
     *
     * @param {Object} coverage - SweepResult.coverage
     * @param {Array}  [pages]  - per-page rows, read only for their skip reasons
     */
    static coverageLine(coverage = {}, pages = []) {
        const reasons = [...new Set(
            (Array.isArray(pages) ? pages : [])
                .filter((p) => p && p.status === "skipped" && p.reason)
                .map((p) => p.reason)
        )];
        const skipped = coverage.pagesSkipped || 0;
        const unreachable = coverage.pagesUnreachable || 0;
        return `Pages: ${coverage.pagesTested || 0} tested, ${skipped} skipped` +
            (skipped > 0 && reasons.length > 0 ? ` (${reasons.join(", ")})` : "") +
            (unreachable > 0 ? `, ${unreachable} unreachable` : "") +
            (coverage.budgetExhausted ? " [budget exhausted]" : "") +
            ` | Scenarios: ${coverage.scenariosGenerated || 0} generated, ` +
            `${coverage.scenariosDeduplicated || 0} deduped`;
    }

    /** Call once before the test suite starts to enable duration tracking. */
    startRun() {
        this._startTime = Date.now();
    }

    /**
     * Write a complete, honest report based on actual test outcomes.
     *
     * @param {Object} opts
     * @param {Array}  opts.tests        - Array of { name, status, duration?, error? }
     *                                     status must be one of: "passed" | "failed" |
     *                                     "skipped" | "quarantined" | "deduped" | "unavailable"
     * @param {Array}  [opts.uiIssues]   - Issues detected by DOMIssueScanner (optional)
     * @param {Array}  [opts.healingEvents] - Events from HealingReport (optional)
     * @param {Object} [opts.coverage]   - SweepResult.coverage from SiteSweep (optional)
     * @param {Array}  [opts.pages]      - SweepResult per-page breakdown (optional)
     */
    /**
     * Pure report construction (Phase 16): no clock, no console, no file I/O,
     * no exit code. The caller supplies `runId` and `duration`. The same
     * validation and tally rules as generateReport, which delegates here.
     *
     * WP-77IS (repair): `tests` and `journeyEntries` are mutually exclusive.
     * When `journeyEntries` is supplied (non-empty), `tests` MUST be empty
     * or omitted — the sanitized, contract-derived rows `journeyEntries`
     * produces become `report.tests`, so `summary.total === tests.length`
     * always holds, in both modes, for every caller. Mixing the two would
     * let a caller's raw `tests` rows disagree with what was actually
     * tallied. Legacy callers that never pass `journeyEntries` are
     * byte-identical to prior behaviour: `report.tests` is exactly the
     * `tests` array they supplied.
     *
     * Trust boundary (not reachable by untrusted data today): without
     * `journeyEntries`, a bound row's own `required` claim is trusted as-is
     * — nothing here cross-checks it against an approved contract. Every
     * current caller (TestRunner.runVerify/_skipRemaining, ShardMerge via
     * `verificationProvenance: "unproven"`) is in-process trusted code; no
     * external file or shard bundle can inject a row with a forged
     * `required` claim into this path. Callers that need contract-derived
     * `required` for untrusted/merged rows MUST use `journeyEntries`.
     */
    static buildReport({ tests = [], uiIssues = [], healingEvents = [], coverage = null, pages = [], runId, duration, timings = null, verificationProvenance, journeyEntries, requireRevalidation, runSummary = null, requireApprovedHeals = false, healingLookup = null, now = null } = {}) {
        if (!Array.isArray(tests) || !Array.isArray(uiIssues) || !Array.isArray(healingEvents) || !Array.isArray(pages)) {
            throw new TypeError("Report results, issues, healing events and pages must be arrays");
        }
        if (coverage !== null && (typeof coverage !== "object" || Array.isArray(coverage))) {
            throw new TypeError("Report coverage must be an object or null");
        }
        if (tests.some(result => !result || !["passed", "failed", "skipped", "quarantined", "deduped", "unavailable"].includes(result.status))) {
            throw new TypeError("Each test result must have a valid status");
        }
        // WP-77I/S4: additive opt-in. When callers supply `journeyEntries`
        // (one or more `{ binding, rows }` pairs, each binding proven by
        // ExecutionBinding.bind() and recorded in BindingRegistry), tally
        // from the sanitized, contract-derived rows instead of the raw
        // `tests` rows — so a row's own `required` claim can never override
        // what its journey's APPROVED contract actually says. Default
        // (`journeyEntries` omitted/empty) keeps every byte of prior
        // behaviour: `tallyRows` is simply `tests`.
        const hasJourneyEntries = Array.isArray(journeyEntries) && journeyEntries.length > 0;
        if (hasJourneyEntries && tests.length > 0) {
            throw new TypeError("tests and journeyEntries are mutually exclusive");
        }
        // WP-77IS: evidence-integrity breaches (untrusted binding, unknown
        // or duplicate evidence) travel on their own channel: they are not
        // contract assertions, so they never add a fabricated PASS/FAIL row,
        // but they keep the technical result non-PASSED.
        let integrityBreaches = 0;
        let tallyRows = tests;
        let journeyOptionalIdx = null;
        const verifyOpts = { approvalProvenance: verificationProvenance, ...(requireRevalidation ? { requireRevalidation: true } : {}) };
        if (hasJourneyEntries) {
            const reconciled = Verification.reconcileJourneys(journeyEntries, verifyOpts);
            tallyRows = reconciled.rows;
            integrityBreaches = reconciled.integrityBreaches;
            // WP-77I-S2: optional membership was decided per journey, so
            // journeys with different valid digests do not reclassify each
            // other's optional rows.
            journeyOptionalIdx = reconciled.optionalIndexes;
        }

        // Tally real outcomes
        // Trusted optional (required: false) rows that failed/are unavailable/
        // quarantined are warnings, not gating failures: exclude them from the
        // counts that drive `verified`/`overallResult`, but keep them in
        // `total` (they still ran) and leave passed optional rows in `passed`.
        const optionalIdx = journeyOptionalIdx || Verification.trustedOptionalIndexes(tallyRows, { approvalProvenance: verificationProvenance });
        const isExcludedOptional = (t, idx) => optionalIdx.has(idx) && ["failed", "unavailable", "quarantined"].includes(t.status);

        const passed      = tallyRows.filter((t) => t.status === "passed").length;
        const failed      = tallyRows.filter((t, idx) => t.status === "failed" && !isExcludedOptional(t, idx)).length;
        const skipped     = tallyRows.filter((t) => t.status === "skipped").length;
        const quarantined = tallyRows.filter((t, idx) => t.status === "quarantined" && !isExcludedOptional(t, idx)).length;
        const deduped     = tallyRows.filter((t) => t.status === "deduped").length;
        const unavailable = tallyRows.filter((t, idx) => t.status === "unavailable" && !isExcludedOptional(t, idx)).length;
        const total        = tallyRows.length;
        const optionalNotPassed = tallyRows.filter((t, idx) => isExcludedOptional(t, idx)).length;
        // A trusted optional PASS must not soften a failing run into PARTIAL:
        // the PASSED/FAILED/PARTIAL branches below weigh only non-optional passes.
        // `summary.passed` still counts every passed row.
        const optionalPassed = tallyRows.filter((t, idx) => optionalIdx.has(idx) && t.status === "passed").length;
        const gatingPassed = passed - optionalPassed;
        // WP-77I/S6: a quarantined row that Verification classifies as a
        // REQUIRED bound business assertion (own id/digest, not a trusted
        // optional) is never just a warning — a quarantine must never be
        // able to hide a real business failure. Plain UI quarantine and a
        // plain (unbound) `expect` quarantine are unaffected: they stay
        // counted only in `quarantined`, as before.
        const gatingQuarantine = tallyRows.filter((t, idx) =>
            t.status === "quarantined" && !optionalIdx.has(idx) && Verification.isBoundRow(t)
        ).length;

        // `deduped` and (as of Phase 11) `skipped` are the statuses that
        // describe work this run never actually reached a verdict on:
        // `deduped` because it was byte-identical to a scenario already run
        // on an earlier page, `skipped` because it named an action nobody
        // implements. `passed`, `failed` and `quarantined` are the only
        // statuses that mean this run genuinely exercised the scenario. The
        // branches below therefore gate on `verified` rather than `total` —
        // a run whose rows are all deduped and/or skipped tested nothing,
        // and must stay NO_TESTS_RUN (exit 1) exactly as an empty run does.
        // Gating on `total` would hand back a green exit code for a run
        // that verified not one scenario.
        //
        // Phase 12 — "unavailable" (a target the healing chain could not
        // resolve at all) joins `passed`/`failed`/`quarantined` in `verified`:
        // it is a real verdict this run reached, not a claim it never tested.
        // It behaves like `failed` for the PASSED/FAILED/PARTIAL branches
        // below (a nonzero `unavailable` count is a failure), so an
        // only-unavailable run reports FAILED rather than a false PASSED.
        const verified = passed + failed + quarantined + unavailable;

        // Top-level result: PASSED only if every executed test passed, AND
        // (WP-77I/S6) no quarantine is hiding a required bound business
        // assertion failure.
        let overallResult;
        if (verified === 0) {
            overallResult = "NO_TESTS_RUN";
        } else if (failed === 0 && unavailable === 0 && gatingQuarantine === 0 && integrityBreaches === 0) {
            overallResult = "PASSED";
        } else if (gatingPassed === 0) {
            overallResult = "FAILED";
        } else {
            // `result` is the technical-execution summary (non-PASSED => exit 1);
            // `verification.level` is the business-correctness verdict.
            overallResult = "PARTIAL"; // some passed, some failed/unavailable
        }

        // Healed passes are their own category: a scenario that only passed
        // because a selector was repaired is not the same as a verified pass.
        // Additive: the block is absent when nothing healed and nothing was refused.
        const healingNow = now ?? Date.parse(runId);
        const rawHealing = healingEvents.length > 0
            ? summarizeHealing(healingEvents, { lookup: healingLookup, now: Number.isFinite(healingNow) ? healingNow : Date.now() })
            : null;
        const healing = rawHealing && (rawHealing.healedCount > 0 || rawHealing.refusals.refused + rawHealing.refusals.noCandidate + rawHealing.refusals.mismatched > 0) ? rawHealing : null;
        // On-by-default gate (FALCON_REQUIRE_APPROVED_HEALS=0 opts out): a run
        // that relies on a heal nobody named as approved cannot report PASSED.
        if (requireApprovedHeals && healing && healing.unapprovedCount > 0 && overallResult === "PASSED") overallResult = "PARTIAL";

        const report = {
            runId,
            duration,
            summary: {
                total, passed, failed, skipped, quarantined, deduped, unavailable,
                ...(healing && healing.healedCount > 0 ? {
                    healed: healing.healedCount,
                    healedUnapproved: healing.unapprovedCount,
                    ...(Number.isFinite(healing.healedUnapprovedOldestWaitingMs) ? { healedUnapprovedOldestWaitingMs: healing.healedUnapprovedOldestWaitingMs } : {}),
                } : {}),
                ...(optionalNotPassed > 0 ? { optionalNotPassed } : {}),
                ...(gatingQuarantine > 0 ? { quarantineGating: gatingQuarantine } : {}),
                ...(integrityBreaches > 0 ? { integrityBreaches } : {}),
            },
            result: overallResult,
            // WP-77IS (repair): `tests` is always exactly the rows that were
            // counted above, so `summary.total === tests.length` can never
            // disagree with a caller-supplied array. In legacy mode that is
            // `tests` itself (byte-identical to prior behaviour); in
            // `journeyEntries` mode it is the sanitized rows.
            tests: tallyRows,
            uiIssues,
            healingEvents,
            ...(healing ? { healing } : {}),
            coverage,
            pages,
            // WP-79a: additive verification classification block, a pure
            // function of `tests` (or, since WP-77I/S4, of `journeyEntries`
            // when supplied). Does not change `summary`, `result` or any
            // existing key; legacy callers are unaffected.
            verification: hasJourneyEntries
                ? Verification.aggregateJourneys(journeyEntries, verifyOpts)
                : Verification.aggregateRun(tests, { approvalProvenance: verificationProvenance }),
        };

        // VOLATILE, parallel/shard runs only: stage wall times in ms. Strip
        // `execution` before comparing reports for equivalence.
        if (timings && typeof timings === "object") report.execution = { timings };

        // #90, additive and opt-in: when a caller supplies a falcon.run-summary
        // v1 object, attach its deterministic failure clustering as its own
        // section. Never computed from `tests`/`tallyRows` directly (clustering
        // needs the run-summary failure shape), never changes any existing
        // report key, and is omitted entirely when `runSummary` is not passed —
        // legacy callers are byte-identical to prior behaviour.
        if (runSummary && typeof runSummary === "object") {
            try {
                report.failureClusters = FailureClusters.clusterFailures(runSummary);
            } catch (e) {
                Logger.warning(`ReportManager: failureClusters hook failed: ${e && e.message}`);
            }
        }

        return report;
    }

    /**
     * Reads the review stores so a heal a person approved or rejected after it
     * was made (even while the run was still going) is reported with who and
     * when. Never throws: a store that cannot be read means "not reviewed".
     */
    static reviewLookup(stores = {}) {
        const since = (v) => (typeof v === "string" ? { proposedAt: v } : {});
        return (event, tier) => {
            try {
                if (tier === "t3") {
                    const HealingTrust = require("./AIHealer/HealingTrust");
                    const source = stores.decisions || HealingTrust.decisions;
                    const rows = Array.isArray(source) ? source : [];
                    for (let i = rows.length - 1; i >= 0; i--) {
                        const r = rows[i];
                        if (r && r.original === event.original && r.suggested === event.resolved) {
                            return {
                                state: r.decision === "approved" ? "approved" : "rejected",
                                by: r.decidedBy, at: r.decidedAt,
                                ...since(r.proposedAt),
                            };
                        }
                    }
                    const pending = (stores.pending || (typeof HealingTrust.list === "function" ? HealingTrust.list() : []))
                        .find((p) => p && p.original === event.original && p.suggested === event.resolved);
                    return { state: "pending", ...since(pending?.firstSeen) };
                }
                const mem = stores.memory || require("./locator/sharedLocatorMemory").shared();
                for (const entry of Object.values(mem.list())) {
                    if (!entry || typeof entry !== "object") continue;
                    const hist = Array.isArray(entry.decisionHistory) ? entry.decisionHistory : [];
                    for (let i = hist.length - 1; i >= 0; i--) {
                        const h = hist[i];
                        if (h && h.proposal && h.proposal.selector === event.resolved) {
                            const state = h.kind === "approve" ? "approved" : h.kind === "reject" ? "rejected" : "rolled_back";
                            return { state, by: h.actor, at: h.at, ...since(h.proposal.firstSeen) };
                        }
                    }
                    if (entry.pendingCandidate && entry.pendingCandidate.selector === event.resolved) {
                        return { state: "pending", ...since(entry.pendingCandidate.firstSeen) };
                    }
                }
            } catch { /* store unreadable: leave unreviewed */ }
            return null;
        };
    }

    static withoutValues(row) {
        if (!row || !row.assertion) return row;
        const { expected, actual, ...assertion } = row.assertion;
        return { ...row, assertion };
    }

    generateReport({ tests = [], uiIssues = [], healingEvents = [], coverage = null, pages = [], journeyEntries, requireRevalidation, runSummary = null, strict = null } = {}) {
        const endTime = Date.now();
        const durationSeconds = this._startTime
            ? ((endTime - this._startTime) / 1000).toFixed(2)
            : "unknown";
        const report = ReportManager.buildReport({
            // Strict reports are value-free: check steps otherwise keep page text here.
            tests: strict ? tests.map(ReportManager.withoutValues) : tests,
            uiIssues, healingEvents, coverage, pages, journeyEntries, requireRevalidation, runSummary,
            requireApprovedHeals: process.env.FALCON_REQUIRE_APPROVED_HEALS !== "0",
            healingLookup: ReportManager.reviewLookup(),
            runId: strict ? strict.runId : new Date().toISOString(),
            duration: `${durationSeconds}s`,
        });
        const { summary, result: overallResult } = report;
        const { total, passed, failed, skipped, quarantined, deduped, unavailable } = summary;

        // Ensure the reports directory exists
        const reportsDir = path.join(process.cwd(), "reports");
        if (!fs.existsSync(reportsDir)) {
            fs.mkdirSync(reportsDir, { recursive: true });
        }

        const reportPath = path.join(reportsDir, "test-report.json");
        if (strict) {
            report.strictDecision = DecisionRender.renderBlock(report.verification, strict.decide(report));
            // Whole or absent: a killed run must not leave half a report behind.
            fs.writeFileSync(`${reportPath}.tmp`, JSON.stringify(report, null, 2));
            fs.renameSync(`${reportPath}.tmp`, reportPath);
        } else {
            fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
        }

        // Human-readable summary to stdout — this is the CLI's output
        // contract (the operator-facing run summary), not debug logging, so
        // console.log is used directly rather than Logger (which also
        // writes to reports/execution.log, which would duplicate the file).
        /* eslint-disable no-console */
        const icon = overallResult === "PASSED" ? "✅" : overallResult === "FAILED" ? "❌" : "⚠️";
        console.log(`\n${icon} Test Run Complete — ${overallResult}`);
        // A run of three clicks and zero assertions still printed as a bare
        // PASSED, which reads as "the business outcome was checked" even
        // though nothing was. `verification.level`/`assertions.required` are
        // already computed by buildReport — never re-derived from `passed`
        // here — so this line can only ever say what was actually reported.
        if (report.verification) {
            const { level, assertions } = report.verification;
            const required = assertions ? assertions.required : 0;
            console.log(`   Business verification — ${level} · ${required} required assertion${required === 1 ? "" : "s"}`);
            const qualifier = ReportManager.VERIFICATION_QUALIFIERS[level];
            if (qualifier) console.log(`   ${qualifier}`);
        }
        console.log(
            `   Total: ${total}  |  Passed: ${passed}  |  Failed: ${failed}  |  Skipped: ${skipped}` +
            (quarantined > 0 ? `  |  Quarantined: ${quarantined}` : "") +
            (deduped > 0 ? `  |  Deduped: ${deduped}` : "") +
            (unavailable > 0 ? `  |  Unavailable: ${unavailable}` : "")
        );
        if (summary.integrityBreaches > 0) {
            console.log(`   Evidence integrity breaches: ${summary.integrityBreaches} (run cannot pass)`);
        }
        if (summary.optionalNotPassed > 0) {
            console.log(`   Optional assertions not passed (warnings): ${summary.optionalNotPassed}`);
        }
        if (coverage) {
            console.log(`   ${ReportManager.coverageLine(coverage, pages)}`);
        }
        console.log(`   Duration: ${durationSeconds}s`);
        if (uiIssues.length > 0) {
            console.log(`   UI Issues detected: ${uiIssues.length}`);
        }
        // "Self-healing events: 22" reads as 22 selectors repaired. It wasn't:
        // every healing attempt is logged, and an attempt that resolved
        // nothing — Tier 3 asked with no API key configured, say — is logged
        // exactly like one that worked. A run where the healer resolved not a
        // single selector was reporting a number that looked like success, so
        // the line now separates what was repaired from what was merely tried.
        if (healingEvents.length > 0) {
            const resolved = healingEvents.filter((event) => event && event.resolved).length;
            const unresolved = healingEvents.length - resolved;
            console.log(
                `   Self-healing: ${resolved} selector(s) repaired` +
                (unresolved > 0 ? `, ${unresolved} attempt(s) that resolved nothing` : "")
            );
        }
        if (report.healing) {
            const h = report.healing, rf = h.refusals;
            if (h.healedCount > 0) {
                const oldest = Number.isFinite(h.healedUnapprovedOldestWaitingMs)
                    ? `, oldest waiting ${Math.round(h.healedUnapprovedOldestWaitingMs / 3600000)}h`
                    : "";
                console.log(`   Healed (not verified as authored): ${h.healedCount}, of which ${h.unapprovedCount} without a named approver${oldest}. Review before go/no-go.`);
            }
            if (rf.refused + rf.noCandidate > 0) {
                const rate = rf.refusalRate === null ? "n/a" : `${Math.round(rf.refusalRate * 100)}%`;
                console.log(`   Healer declined to guess: ${rf.refused} refused (${rate} of matcher decisions), ${rf.noCandidate} no candidate; then ${rf.outcomes.escalated_unapproved} escalated to an unapproved AI fix, ${rf.outcomes.test_failed} failed the test, ${rf.outcomes.unresolved} unresolved.`);
            }
            if (rf.mismatched > 0) {
                console.log(`   Tier 1 blocked ${rf.mismatched} look-alike match(es) against stored evidence before acting.`);
            }
        }
        console.log(`   Report written to: ${reportPath}\n`);
        /* eslint-enable no-console */

        // Anything other than a clean PASSED must fail the process — this is
        // what actually lets CI gate merges on real test outcomes rather
        // than on "did the script crash."
        process.exitCode = overallResult === "PASSED" ? 0 : 1;
        if (strict) {
            const { decision } = report.strictDecision;
            const rendered = DecisionRender.lines(report.strictDecision);
            // eslint-disable-next-line no-console
            console.log(rendered.join("\n"));
            const summaryFile = process.env.GITHUB_STEP_SUMMARY;
            if (summaryFile) {
                try {
                    fs.appendFileSync(summaryFile, `## Falcon release decision\n\n${rendered.map((l) => `- ${l}`).join("\n")}\n`);
                } catch {
                    Logger.warning("⚠️ The CI job summary could not be written.");
                }
            }
            // A native failure keeps exit 1; the decision can only make a passing run fail.
            if (overallResult === "PASSED") process.exitCode = StrictCli.EXIT[decision] ?? StrictCli.EXIT.BLOCK;
        }

        return report;
    }
}

// One plain, true qualifier per verification level that actually exists
// (see src/core/outcome/Verification.js aggregateRun/aggregateJourneys —
// levels are FAILED, UNVERIFIED, INTERACTION_ONLY, BUSINESS_VERIFIED).
ReportManager.VERIFICATION_QUALIFIERS = Object.freeze({
    BUSINESS_VERIFIED: "Every required business assertion passed.",
    INTERACTION_ONLY: "The interactions completed. No business outcome was verified.",
    UNVERIFIED: "The business outcome could not be verified.",
    FAILED: "A required business assertion or interaction failed.",
});

module.exports = ReportManager;
