"use strict";

/**
 * AllureDecision.js — the one rendering of a strict release decision.
 *
 * Every surface (terminal, report JSON, CI job summary, dashboard, Allure)
 * shows this block as built; none of them decides anything again. It holds
 * codes and counts only, never an expected or observed value. Anything that
 * does not look like the block renders as unavailable, never as ALLOW.
 */

const DECISIONS = Object.freeze(["ALLOW", "HOLD", "BLOCK"]);
const LEVELS = Object.freeze(["BUSINESS_VERIFIED", "INTERACTION_ONLY", "UNVERIFIED", "FAILED"]);
const COUNTS = Object.freeze(["required", "pass", "fail", "inconclusive", "refused", "notTested"]);
const UNAVAILABLE = "Release decision: unavailable (treat as not allowed and run the check again)";
const NEXT = Object.freeze({
    HOLD: 'Next: do not release yet. There is not enough proof; look up the codes under "What to do" in the strict verification guide, fix and run again.',
    BLOCK: 'Next: do not release. Something was wrong or forbidden; look up the codes under "What to do" in the strict verification guide.',
});

function renderBlock(verification, decided) {
    const assertions = (verification && verification.assertions) || {};
    return {
        level: LEVELS.includes(verification && verification.level) ? verification.level : "UNVERIFIED",
        decision: decided.decision,
        reasons: [...decided.reasons],
        counts: Object.fromEntries(COUNTS.map((k) => [k, Number.isSafeInteger(assertions[k]) ? assertions[k] : 0])),
        expectationDigest: decided.expectationDigest,
        runId: decided.runId,
    };
}

function isBlock(b) {
    return Boolean(b) && typeof b === "object"
        && DECISIONS.includes(b.decision)
        && LEVELS.includes(b.level)
        && !(b.decision === "ALLOW" && b.level === "FAILED") // contradictory: never shown as ALLOW
        && Array.isArray(b.reasons) && b.reasons.every((r) => /^[A-Z_]{1,64}$/.test(r))
        && Boolean(b.counts) && COUNTS.every((k) => Number.isSafeInteger(b.counts[k]) && b.counts[k] >= 0);
}

function lines(block) {
    if (!isBlock(block)) return [UNAVAILABLE];
    const c = block.counts;
    return [
        `Release decision: ${block.decision}${block.reasons.length ? ` (${block.reasons.join(", ")})` : ""}`,
        `Verification level: ${block.level}`,
        `Required assertions: ${c.required} (passed ${c.pass}, failed ${c.fail}, could not be checked ${c.inconclusive}, refused ${c.refused}, not tested ${c.notTested})`,
        ...(NEXT[block.decision] ? [NEXT[block.decision]] : []),
    ];
}

/** Attaches this run's decision to a Playwright test, so Allure carries it. */
async function attach(testInfo, report) {
    await testInfo.attach("release-decision", {
        body: lines(report && report.strictDecision).join("\n"),
        contentType: "text/plain",
    });
}

module.exports = { UNAVAILABLE, renderBlock, isBlock, lines, attach };
