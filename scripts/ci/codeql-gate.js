"use strict";

/**
 * Pure classifier for CodeQL (and generic CI) check-run/job conclusions.
 * #137 — Dependabot CodeQL gap. No network, no side effects.
 *
 * Input shape (subset of GitHub check-run API fields we rely on):
 *   {
 *     status: "completed" | "in_progress" | "queued",
 *     conclusion: "success" | "failure" | "neutral" | "skipped" |
 *                 "cancelled" | "timed_out" | "action_required" | null,
 *     headSha: string,           // SHA the check ran against
 *     expectedSha: string,       // SHA we expect (current PR head)
 *     output: { title, summary } // optional free text, used only to detect
 *                                 // the known "2 configurations not found"
 *                                 // neutral case so it is reported distinctly
 *                                 // from a generic neutral
 *     languages: string[],       // languages this run actually analyzed
 *     expectedLanguages: string[] // languages required for a full pass
 *   }
 *
 * Output: { verdict: "PASS" | "FAIL", reason: <string code> }
 *
 * Contract: neutral and skipped are NEVER PASS. Missing/absent check data is
 * FAIL (MISSING). A stale SHA (headSha !== expectedSha) is FAIL (STALE),
 * even if the conclusion is "success" — a success recorded against the
 * wrong commit proves nothing about the current commit.
 */

const REASONS = Object.freeze({
    MISSING: "MISSING",
    STALE: "STALE",
    NOT_COMPLETED: "NOT_COMPLETED",
    NEUTRAL_CONFIG_NOT_FOUND: "NEUTRAL_CONFIG_NOT_FOUND",
    NEUTRAL: "NEUTRAL",
    SKIPPED: "SKIPPED",
    CANCELLED: "CANCELLED",
    TIMED_OUT: "TIMED_OUT",
    ACTION_REQUIRED: "ACTION_REQUIRED",
    FAILURE: "FAILURE",
    PARTIAL_LANGUAGE: "PARTIAL_LANGUAGE",
    UNKNOWN_CONCLUSION: "UNKNOWN_CONCLUSION",
    FULL_PASS: "FULL_PASS",
});

const CONFIG_NOT_FOUND_RE = /configurations?\s+not\s+found/i;

function classify(input) {
    if (!input || typeof input !== "object") {
        return { verdict: "FAIL", reason: REASONS.MISSING };
    }

    const { status, conclusion, headSha, expectedSha, output, languages, expectedLanguages } = input;

    if (typeof expectedSha === "string" && expectedSha.length > 0) {
        if (typeof headSha !== "string" || headSha.length === 0) {
            return { verdict: "FAIL", reason: REASONS.MISSING };
        }
        if (headSha !== expectedSha) {
            return { verdict: "FAIL", reason: REASONS.STALE };
        }
    }

    if (status !== "completed") {
        return { verdict: "FAIL", reason: REASONS.NOT_COMPLETED };
    }

    if (conclusion === "skipped") {
        return { verdict: "FAIL", reason: REASONS.SKIPPED };
    }
    if (conclusion === "cancelled") {
        return { verdict: "FAIL", reason: REASONS.CANCELLED };
    }
    if (conclusion === "timed_out") {
        return { verdict: "FAIL", reason: REASONS.TIMED_OUT };
    }
    if (conclusion === "action_required") {
        return { verdict: "FAIL", reason: REASONS.ACTION_REQUIRED };
    }
    if (conclusion === "failure") {
        return { verdict: "FAIL", reason: REASONS.FAILURE };
    }
    if (conclusion === "neutral") {
        const text = `${(output && output.title) || ""} ${(output && output.summary) || ""}`;
        if (CONFIG_NOT_FOUND_RE.test(text)) {
            return { verdict: "FAIL", reason: REASONS.NEUTRAL_CONFIG_NOT_FOUND };
        }
        return { verdict: "FAIL", reason: REASONS.NEUTRAL };
    }
    if (conclusion !== "success") {
        return { verdict: "FAIL", reason: REASONS.UNKNOWN_CONCLUSION };
    }

    // conclusion === "success" from here on.
    if (Array.isArray(expectedLanguages) && expectedLanguages.length > 0) {
        const got = new Set(Array.isArray(languages) ? languages : []);
        const missing = expectedLanguages.filter((l) => !got.has(l));
        if (missing.length > 0) {
            return { verdict: "FAIL", reason: REASONS.PARTIAL_LANGUAGE, missing };
        }
    }

    return { verdict: "PASS", reason: REASONS.FULL_PASS };
}

/**
 * Classify a set of check runs for one commit and reduce to a single gate
 * decision. PASS only if every entry PASSes; otherwise FAIL with the list of
 * non-passing reasons (never silently ignores an empty/missing set).
 */
function classifyAll(entries, expectedSha, expectedLanguages) {
    if (!Array.isArray(entries) || entries.length === 0) {
        return { verdict: "FAIL", reason: REASONS.MISSING, details: [] };
    }
    const details = entries.map((e) => classify({ ...e, expectedSha, expectedLanguages }));
    const failing = details.filter((d) => d.verdict !== "PASS");
    if (failing.length > 0) {
        return { verdict: "FAIL", reason: failing[0].reason, details };
    }
    return { verdict: "PASS", reason: REASONS.FULL_PASS, details };
}

module.exports = { classify, classifyAll, REASONS };
