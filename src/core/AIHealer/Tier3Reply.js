"use strict";

/**
 * Tier 3 reply parsing, shared by AIHealer and the live provider checks
 * (tests/live/) so both exercise the same rule.
 *
 * A reply is accepted only if, after trimming, it is a bare 1-3 digit
 * candidate number inside the offered range. Everything else is rejected
 * with a fixed reason code:
 *   - model_declined:     empty or "null" (case-insensitive)
 *   - invalid_reply:      not a string, or not a bare 1-3 digit number
 *   - index_out_of_range: a number outside [0, candidateCount)
 *
 * @param {*} reply raw model text
 * @param {number} candidateCount number of candidates offered in the prompt
 * @returns {{accepted:true, index:number}|{accepted:false, reason:string}}
 */
function parseTier3Reply(reply, candidateCount) {
    const trimmed = typeof reply === "string" ? reply.trim() : null;
    if (trimmed !== null && (trimmed === "" || trimmed.toLowerCase() === "null")) {
        return { accepted: false, reason: "model_declined" };
    }
    const match = trimmed === null ? null : /^(\d{1,3})$/.exec(trimmed);
    if (!match) {
        return { accepted: false, reason: "invalid_reply" };
    }
    const index = Number(match[1]);
    if (!Number.isInteger(candidateCount) || index >= candidateCount) {
        return { accepted: false, reason: "index_out_of_range" };
    }
    return { accepted: true, index };
}

module.exports = { parseTier3Reply };
