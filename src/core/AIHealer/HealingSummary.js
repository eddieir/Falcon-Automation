"use strict";

/**
 * Pure summary of a run's healing events, so a healed pass is reported as its
 * own category and never looks like a plain verified pass.
 *
 * healed:   every event that resolved a target through a heal tier
 *           (t2 approved reuse, t25 locator memory accepted, t3 AI suggestion),
 *           with the evidence behind it and who, if anyone, approved it.
 * refusals: how often the matcher declined to guess, why, what happened to
 *           that target in that scenario, and what a person later decided
 *           about any fix that took its place.
 *
 * `lookup(event, tier)` is optional and supplied by the caller (it reads the
 * review stores). It returns `{ state: "approved"|"rejected"|"pending"|"rolled_back", by, at }`
 * or null. Without it the summary uses only what the event itself carries.
 */

const MEMORY = "LocatorMemory";
const MAX_CASES = 50;
const UNATTRIBUTED = "dashboard"; // the shared-token label: someone approved, nobody is named

function healKey(e) {
    if (!e || typeof e !== "object" || !e.resolved) return null;
    if (e.tier === MEMORY && e.status === "approved_reuse") return "t2";
    if (e.tier === MEMORY && e.status === "accepted") return "t25";
    if (e.tier === "LLM" && e.trust === "pending") return "t3";
    return null;
}

function evidenceFor(key, e) {
    if (key === "t2") return { basis: "approved selector replayed; stored evidence unchanged and every live safety gate passed" };
    if (key === "t25") return { basis: "matcher accepted the candidate", ...(typeof e.score === "number" ? { score: e.score } : {}) };
    return { basis: "AI suggestion; the action succeeded with it live; no matcher evidence" };
}

function safeLookup(lookup, e, key) {
    if (typeof lookup !== "function") return null;
    try { const r = lookup(e, key); return r && typeof r === "object" ? r : null; } catch { return null; }
}

// approved | approved_unattributed | rejected | rolled_back | unapproved
function approvalOf(key, e, found) {
    if (found && (found.state === "rejected" || found.state === "rolled_back")) {
        return { state: found.state, by: typeof found.by === "string" ? found.by : null, at: found.at || null };
    }
    const by = found && found.state === "approved" && typeof found.by === "string" && found.by
        ? found.by
        : key === "t2" && typeof e.approvedBy === "string" && e.approvedBy ? e.approvedBy : null;
    if (!by) return { state: "unapproved", by: null, at: null };
    return { state: by === UNATTRIBUTED ? "approved_unattributed" : "approved", by, at: (found && found.at) || null };
}

function sameScenario(a, b) {
    return a.original === b.original && (a.description || "") === (b.description || "");
}

// Phase 28: how long an unapproved heal has been waiting. `proposedAt` is
// never invented — it is only ever the store's own `firstSeen` for that
// proposal, passed through by the lookup. `waitingMs` is derived from it and
// the run's own clock; either is null when the time is unknown or the clock
// is before the proposal (never a negative wait).
function waitingMsFor(proposedAt, now) {
    if (typeof proposedAt !== "string") return null;
    const t = Date.parse(proposedAt);
    if (!Number.isFinite(t) || !Number.isFinite(now) || now < t) return null;
    return now - t;
}

function summarizeHealing(events, opts = {}) {
    const lookup = opts && opts.lookup;
    const now = typeof opts.now === "number" && Number.isFinite(opts.now) ? opts.now : Date.now();
    const list = Array.isArray(events) ? events.filter((e) => e && typeof e === "object") : [];

    const healed = [];
    for (const e of list) {
        const key = healKey(e);
        if (!key) continue;
        const found = safeLookup(lookup, e, key);
        const a = approvalOf(key, e, found);
        const waiting = a.state === "unapproved"; // rejected and rolled-back heals are decided
        const proposedAt = waiting && found && typeof found.proposedAt === "string" ? found.proposedAt : null;
        healed.push({
            original: e.original,
            resolved: e.resolved,
            scenario: e.description || null,
            tier: key,
            approvalState: a.state,
            approvedBy: a.state === "approved" || a.state === "approved_unattributed" ? a.by : null,
            decidedBy: a.by,
            decidedAt: a.at,
            evidence: evidenceFor(key, e),
            ...(waiting ? { proposedAt, waitingMs: waitingMsFor(proposedAt, now) } : {}),
        });
    }
    const unapproved = healed.filter((h) => h.approvalState !== "approved").length;
    const unapprovedWaits = healed
        .filter((h) => h.approvalState === "unapproved" && typeof h.waitingMs === "number")
        .map((h) => h.waitingMs);
    const healedUnapprovedOldestWaitingMs = unapprovedWaits.length > 0 ? Math.max(...unapprovedWaits) : null;

    const byReason = {};
    const outcomes = { escalated_unapproved: 0, test_failed: 0, unresolved: 0 };
    const cases = [];
    let refused = 0, noCandidate = 0, accepted = 0, mismatched = 0;
    list.forEach((e, i) => {
        // F5: Tier 1's own look-alike check (AIHealer._healAndPerform) —
        // a different tier label from Tier 2.5's LocatorMemory, counted
        // separately so a Tier 1 refusal is never confused with a Tier 2.5
        // one, but still surfaced in the same refusals block.
        if (e.tier === "Tier1" && e.status === "tier1_evidence_mismatch") {
            mismatched++;
            return;
        }
        if (e.tier !== MEMORY) return;
        if (e.status === "accepted") accepted++;
        if (e.status !== "refused" && e.status !== "no_candidate") return;
        let reason = null;
        if (e.status === "refused") {
            refused++;
            reason = typeof e.reason === "string" && e.reason ? e.reason : "unspecified";
            byReason[reason] = (byReason[reason] || 0) + 1;
        } else noCandidate++;
        const later = list.slice(i + 1).filter((x) => sameScenario(x, e));
        const escalated = later.find((x) => x.tier === "LLM" && x.resolved);
        let outcome = "unresolved";
        let followUp = null;
        if (escalated) {
            outcome = "escalated_unapproved";
            const found = safeLookup(lookup, escalated, "t3");
            followUp = found && found.state ? { state: found.state, by: found.by || null, at: found.at || null } : { state: "pending", by: null, at: null };
        } else if (later.some((x) => x.tier === "exhausted")) outcome = "test_failed";
        outcomes[outcome]++;
        if (cases.length < MAX_CASES) {
            cases.push({ original: e.original, scenario: e.description || null, status: e.status, reason, outcome, followUp });
        }
    });
    const decisions = accepted + refused;
    return {
        healedCount: healed.length,
        unapprovedCount: unapproved,
        healedUnapprovedOldestWaitingMs,
        healed,
        refusals: {
            refused,
            noCandidate,
            mismatched,
            matcherDecisions: decisions,
            refusalRate: decisions > 0 ? refused / decisions : null,
            byReason,
            outcomes,
            cases,
        },
        review: unapproved > 0 ? "REVIEW_REQUIRED" : "CLEAN",
    };
}

module.exports = { summarizeHealing };
