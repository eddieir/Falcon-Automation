"use strict";

/**
 * Pure decision for the always-running aggregate job of
 * .github/workflows/codeql-dependabot.yml (#137).
 *
 * decide({ prAuthor, needsResults }) -> { verdict, applicable, reason }
 *   verdict: "PASS" | "FAIL"; applicable=false means "not applicable", which
 *   is a pass that makes NO claim that analysis ran.
 * needsResults: array of matrix leg results, or a single result string
 *   (GitHub exposes needs.<job>.result as one aggregate for a matrix job).
 */

const DEPENDABOT = "dependabot[bot]";

function decide({ prAuthor, needsResults } = {}) {
    if (prAuthor !== DEPENDABOT) {
        return { verdict: "PASS", applicable: false, reason: "NOT_APPLICABLE_NON_DEPENDABOT" };
    }
    const list = Array.isArray(needsResults) ? needsResults : [needsResults];
    if (list.length === 0 || list.some((r) => typeof r !== "string" || r === "")) {
        return { verdict: "FAIL", applicable: true, reason: "MISSING_RESULT" };
    }
    const bad = list.find((r) => r !== "success");
    if (bad !== undefined) {
        return { verdict: "FAIL", applicable: true, reason: `LEG_${bad.toUpperCase()}` };
    }
    return { verdict: "PASS", applicable: true, reason: "ALL_LEGS_SUCCESS" };
}

if (require.main === module) {
    const raw = process.env.NEEDS_RESULTS || "";
    const d = decide({ prAuthor: process.env.PR_AUTHOR, needsResults: raw.split(",").map((s) => s.trim()).filter(Boolean) });
    if (!d.applicable) {
        process.stdout.write("CodeQL Dependabot gate: not applicable (PR not authored by dependabot[bot]); no CodeQL analysis was claimed.\n");
    } else {
        process.stdout.write(`CodeQL Dependabot gate: ${d.verdict} (${d.reason})\n`);
    }
    process.exit(d.verdict === "PASS" ? 0 : 1);
}

module.exports = { decide };
