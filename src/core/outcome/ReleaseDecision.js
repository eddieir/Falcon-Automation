"use strict";

/**
 * ReleaseDecision.js — M3/C2 conservative release evaluator (WP-79/#79, #95).
 *
 * Pure function `evaluate`: trusted expectation (re-derived from its own
 * body, never from a caller-supplied digest) + raw evidence `records` (this
 * module runs ingest itself — it never trusts a caller-built ingest result)
 * + a legacy technical verdict + approvals => one of BLOCK | HOLD | ALLOW.
 * BLOCK > HOLD > ALLOW. Never throws (catch-all => HOLD INCONCLUSIVE). Never
 * echoes observed/expected values in its reasons or output — see the
 * in-memory-only comment below.
 *
 * ALLOW requires explicit completeness proof: every shard x journey x
 * mandatory assertion present and matching, every forbidden effect observed
 * at zero on every shard that declares a mandatory cell or an effect, a
 * fresh unchanged (re-derived) expectation, a current well-formed passing
 * legacy technical result bound to the same run/commit, and a valid,
 * unambiguous, exact-revision approval per journey. Quarantine and
 * filtering can only ever ADD a HOLD reason; they can never erase a BLOCK
 * or manufacture an ALLOW.
 *
 * Cross-attempt history (a later attempt that passes under a NEW
 * expectation while an earlier attempt BLOCKed) is intentionally out of
 * scope here: `evaluate` only ever judges the one (expectation, records)
 * pair it is given. The C3 CLI caller must decide, per run, which attempt's
 * expectation/records it feeds in, and must never let a stale attempt's
 * ALLOW stand in for the current one.
 */

const RM = require("./ReleaseManifest");

const LEGACY_LEVELS = Object.freeze(["FAILED", "UNVERIFIED", "INTERACTION_ONLY", "BUSINESS_VERIFIED"]);
const LEGACY_RESULTS = Object.freeze(["PASSED", "FAILED", "PARTIAL", "NO_TESTS_RUN"]);

const REASONS = Object.freeze({
    BLOCK: Object.freeze([
        "WRONG_VALUE", "NATIVE_FAILURE", "FORBIDDEN_EFFECT", "CHANGED_EXPECTATION",
        "BAD_REPORT_IDENTITY", "NO_CURRENT_REPORT", "CONFLICTING_EVENT", "UNKNOWN_EVIDENCE",
    ]),
    HOLD: Object.freeze([
        "INCOMPLETE_EVIDENCE", "NO_REQUIRED_ASSERTIONS", "QUARANTINED_REQUIRED", "MISSING_SHARD",
        "STALE_APPROVAL", "APPROVAL_UNPROVEN", "INCONCLUSIVE", "UNSUPPORTED_VERSION",
        // StrictRun (W5a/C3): a run that healed any step (locator-memory or an
        // AI tier) is never trusted for a strict decision — see StrictRun.js.
        "HEALED_STEP",
    ]),
});

const SEVERITY = { BLOCK: 3, HOLD: 2, ALLOW: 1 };
const severityOf = (code) => (REASONS.BLOCK.includes(code) ? "BLOCK" : (REASONS.HOLD.includes(code) ? "HOLD" : null));

function isPlainObject(v) {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isFiniteNumber(v) {
    return typeof v === "number" && Number.isFinite(v);
}

function freeze(obj) {
    return Object.freeze({ ...obj, reasons: Object.freeze([...obj.reasons]) });
}

function hold(reasons, expectationDigest, runId) {
    return freeze({ decision: "HOLD", reasons: [...new Set(reasons)].sort(), expectationDigest: expectationDigest || null, runId: runId || null });
}

function quarantineKeyOf(journeyId, shard, assertionId) {
    return `${journeyId}\u0001${shard}\u0001${assertionId}`;
}

function isQuarantined(quarantined, journeyId, shard, assertionId) {
    if (!quarantined) return false;
    const key = quarantineKeyOf(journeyId, shard, assertionId);
    if (quarantined instanceof Set) return quarantined.has(key) || quarantined.has(`${journeyId}\u0001${assertionId}`);
    if (Array.isArray(quarantined)) {
        return quarantined.some((q) => {
            if (typeof q === "string") return q === key || q === `${journeyId}\u0001${assertionId}`;
            if (isPlainObject(q)) {
                return q.journeyId === journeyId && q.assertionId === assertionId && (q.shard === undefined || q.shard === shard);
            }
            return false;
        });
    }
    return false;
}

/**
 * Approval status for one journey: approvals must bind to this exact
 * journeyId, expectationDigest, commit, runId AND proposalRevision (a
 * higher revision does not cover an older one — it approved different
 * content). More than one exact match is ambiguous and never trusted.
 */
function approvalStatusFor(approvals, expectation, journey, now) {
    const list = Array.isArray(approvals) ? approvals : [];
    const bound = list.filter((a) => isPlainObject(a)
        && a.journeyId === journey.journeyId
        && a.expectationDigest === expectation.expectationDigest
        && a.commit === expectation.commit
        && a.runId === expectation.runId
        && Number.isInteger(a.proposalRevision) && a.proposalRevision > 0
        && isFiniteNumber(a.issuedAt)
        && a.issuedAt <= now);
    const exact = bound.filter((a) => a.proposalRevision === journey.proposalRevision);
    if (exact.length === 1) return "ok";
    if (exact.length > 1) return "ambiguous";
    if (bound.some((a) => a.proposalRevision < journey.proposalRevision)) return "stale";
    return "unproven";
}

function wellFormedLegacyVerification(v) {
    if (!isPlainObject(v) || !LEGACY_LEVELS.includes(v.level)) return false;
    if (!isPlainObject(v.journeys)) return false;
    for (const k of ["total", "businessVerified", "interactionOnly", "unverified", "failed"]) {
        if (!isFiniteNumber(v.journeys[k])) return false;
    }
    if (!isPlainObject(v.assertions)) return false;
    for (const k of ["required", "pass", "fail", "inconclusive", "refused", "notTested", "proposedUnapproved"]) {
        if (!isFiniteNumber(v.assertions[k])) return false;
    }
    if (!Array.isArray(v.reasonCodes) || !v.reasonCodes.every((r) => typeof r === "string")) return false;
    if (v.perJourney !== undefined) {
        if (!Array.isArray(v.perJourney)) return false;
        if (!v.perJourney.every((p) => isPlainObject(p) && LEGACY_LEVELS.includes(p.level))) return false;
    }
    return true;
}

/**
 * The native/legacy technical gate is an ALLOWLIST: only a well-formed
 * block bound to this run/commit, with level BUSINESS_VERIFIED, a passing
 * (or absent) `result`, and no FAILED perJourney entry, ever counts as
 * passing. Everything else is either a hard failure (NATIVE_FAILURE),
 * identity-mismatched (BAD_REPORT_IDENTITY), or simply inconclusive.
 * Returns one of: "pass" | "NATIVE_FAILURE" | "BAD_REPORT_IDENTITY" |
 * "NO_CURRENT_REPORT" | "INCONCLUSIVE".
 */
function legacyGateResult(legacy, expectation) {
    if (!isPlainObject(legacy)) return "NO_CURRENT_REPORT";
    const { runId, commit, verification, result } = legacy;
    if (runId !== expectation.runId || commit !== expectation.commit) return "BAD_REPORT_IDENTITY";
    if (!wellFormedLegacyVerification(verification)) return "NO_CURRENT_REPORT";
    if (result !== undefined && !LEGACY_RESULTS.includes(result)) return "NO_CURRENT_REPORT";

    const perJourneyFailed = Array.isArray(verification.perJourney) && verification.perJourney.some((p) => p.level === "FAILED");
    if (verification.level === "FAILED" || result === "FAILED" || perJourneyFailed) return "NATIVE_FAILURE";
    // A verdict that covers fewer journeys than expected could be hiding a native failure in the missing one.
    const required = expectation.journeys.filter((j) => j.assertions.some((x) => x.mandatory)).length;
    if (verification.journeys.businessVerified < required) return "INCONCLUSIVE";
    if (verification.level === "BUSINESS_VERIFIED" && (result === undefined || result === "PASSED")) return "pass";
    return "INCONCLUSIVE";
}

/**
 * shortcut: approvals and quarantine markers are matched by plain identity
 * fields (journeyId/shard/assertionId/commit/runId/expectationDigest), not
 * by a cryptographic binding to the evidence itself — upgrade to a signed
 * approval record if this evaluator is ever exposed to an untrusted approval
 * source instead of a server-side approvals store.
 */
function evaluate(input) {
    try {
        const { expectation: expectationInput, records, expectationStamp, legacy, approvals, quarantined, now } = isPlainObject(input) ? input : {};

        if (!isFiniteNumber(now)) return hold(["INCONCLUSIVE"], null, null);

        // Never trust a caller-supplied expectationDigest/schema/version:
        // re-derive the whole expectation from its own body (identical
        // validation to buildExpectation, including duplicate-id and
        // shard checks) and use ONLY the recomputed digest from here on.
        const built = RM.buildExpectation(expectationInput);
        if (!built.ok) return hold(["INCONCLUSIVE"], null, null);
        const expectation = built.expectation;

        const digest = expectation.expectationDigest;
        const runId = expectation.runId;
        const reasonSet = new Set();
        let worst = "ALLOW";
        const raise = (code) => {
            const sev = severityOf(code);
            if (!sev) return;
            reasonSet.add(code);
            if (SEVERITY[sev] > SEVERITY[worst]) worst = sev;
        };

        // 9: a run that never stamped (or restamped a different) expectation
        // digest can never be judged against this expectation. Recomputing
        // the digest above means any tamper to the expectation body itself
        // (dropped journey, changed expected value, flipped mandatory flag)
        // also surfaces here, since the stamp was taken against the
        // ORIGINAL content.
        if (typeof expectationStamp !== "string" || expectationStamp !== digest) {
            raise("CHANGED_EXPECTATION");
        }

        // 3/4: the native/legacy technical verdict is an allowlist gate; it
        // never substitutes for strict evidence, only gates alongside it.
        switch (legacyGateResult(legacy, expectation)) {
            case "pass": break;
            case "NATIVE_FAILURE": raise("NATIVE_FAILURE"); break;
            case "BAD_REPORT_IDENTITY": raise("BAD_REPORT_IDENTITY"); break;
            case "NO_CURRENT_REPORT": raise("NO_CURRENT_REPORT"); break;
            default: raise("INCONCLUSIVE"); break;
        }

        // 1: this evaluator runs ingest itself, against the re-derived
        // expectation, from raw records — a caller-built ingest result is
        // never consulted.
        const ing = RM.ingest(expectation, records);
        const accepted = Array.isArray(ing.accepted) ? ing.accepted : [];
        const rejected = Array.isArray(ing.rejected) ? ing.rejected : [];
        const conflicts = Array.isArray(ing.conflicts) ? ing.conflicts : [];

        if (conflicts.length > 0) raise("CONFLICTING_EVENT");
        for (const r of rejected) {
            switch (r && r.code) {
                case "BAD_REPORT_IDENTITY": raise("BAD_REPORT_IDENTITY"); break;
                case "UNKNOWN_EVIDENCE": raise("UNKNOWN_EVIDENCE"); break;
                case "UNSUPPORTED_VERSION": raise("UNSUPPORTED_VERSION"); break;
                default: raise("INCOMPLETE_EVIDENCE"); break;
            }
        }

        const assertionByCell = new Map();
        const effectByCell = new Map();
        const shardsWithEvidence = new Set();
        const journeys = Array.isArray(expectation.journeys) ? expectation.journeys : [];
        const mandatoryJourneyShards = new Set(journeys.filter((j) => j.assertions.some((a) => a.mandatory)).map((j) => j.shard));
        const effects = Array.isArray(expectation.forbiddenEffects) ? expectation.forbiddenEffects : [];
        const effectShards = effects.length > 0 ? new Set(expectation.shards) : new Set();

        for (const rec of accepted) {
            if (rec.kind === "assertion") {
                assertionByCell.set([rec.journey, rec.shard, rec.assertion].join("\u0001"), rec);
                // 6: a shard counts as present only via a MANDATORY cell.
                const j = journeys.find((jj) => jj.journeyId === rec.journey);
                const a = j && j.assertions.find((aa) => aa.id === rec.assertion);
                if (a && a.mandatory) shardsWithEvidence.add(rec.shard);
            } else if (rec.kind === "forbidden_effect") {
                effectByCell.set([rec.shard, rec.effect].join("\u0001"), rec);
                // 6: ...or an expected forbidden-effect observer.
                if (effectShards.has(rec.shard)) shardsWithEvidence.add(rec.shard);
            }
        }

        let mandatoryCount = 0;

        for (const shard of expectation.shards) {
            const expectedHere = mandatoryJourneyShards.has(shard) || effectShards.has(shard);
            if (expectedHere && !shardsWithEvidence.has(shard)) raise("MISSING_SHARD");
        }

        for (const journey of journeys) {
            const { journeyId, shard, assertions } = journey;
            const hasMandatory = assertions.some((a) => a.mandatory);
            if (hasMandatory) {
                switch (approvalStatusFor(approvals, expectation, journey, now)) {
                    case "ok": break;
                    case "stale": raise("STALE_APPROVAL"); break;
                    case "ambiguous": raise("APPROVAL_UNPROVEN"); break;
                    default: raise("APPROVAL_UNPROVEN"); break;
                }
            }

            for (const a of assertions) {
                if (!a.mandatory) continue;
                mandatoryCount++;
                if (isQuarantined(quarantined, journeyId, shard, a.id)) {
                    raise("QUARANTINED_REQUIRED");
                }
                const rec = assertionByCell.get([journeyId, shard, a.id].join("\u0001"));
                if (!rec) {
                    raise("INCOMPLETE_EVIDENCE");
                    continue;
                }
                if (rec.status === "fail") {
                    raise("WRONG_VALUE");
                } else if (rec.status === "pass") {
                    if (rec.observed !== a.expected) raise("WRONG_VALUE");
                } else {
                    raise("INCOMPLETE_EVIDENCE");
                }
            }
        }

        if (journeys.length === 0 || mandatoryCount === 0) raise("NO_REQUIRED_ASSERTIONS");

        for (const shard of expectation.shards) {
            for (const eff of effects) {
                const rec = effectByCell.get([shard, eff.id].join("\u0001"));
                if (!rec) {
                    raise("INCOMPLETE_EVIDENCE");
                } else if (rec.observed > 0) {
                    raise("FORBIDDEN_EFFECT");
                }
            }
        }

        const decision = worst;
        return freeze({ decision, reasons: [...reasonSet].sort(), expectationDigest: digest, runId });
    } catch {
        return hold(["INCONCLUSIVE"], null, null);
    }
}

module.exports = { evaluate, REASONS };
