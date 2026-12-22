"use strict";
/** Strict shapes for events accepted from HTTP or in-process emitters. */

const HEALING_STAGES = new Set(["original_failed", "recovery_started", "candidate_selected", "action_completed", "proposal_pending"]);
const STAGE_STRING_FIELDS = ["original", "description", "tier", "action", "resolved", "proposalId", "via"];
const STAGE_NUMBER_FIELDS = ["score", "margin", "attempts", "timeoutMs"];
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
const cleanText = (v) => v.replace(CONTROL_CHARS, "");

/** Strict schema for healingStage (live-healing narration). Rebuilt field by field; null when invalid. */
function validateHealingStage(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    if (typeof payload.stage !== "string" || !HEALING_STAGES.has(payload.stage)) return null;
    const out = { stage: payload.stage };
    for (const key of STAGE_STRING_FIELDS) {
        const v = payload[key];
        if (v === undefined) continue;
        if (typeof v !== "string" || v.length > 300) return null;
        out[key] = cleanText(v);
    }
    for (const key of STAGE_NUMBER_FIELDS) {
        const v = payload[key];
        if (v === undefined) continue;
        if (typeof v !== "number" || !Number.isFinite(v)) return null;
        out[key] = v;
    }
    if (payload.reasons !== undefined) {
        const r = payload.reasons;
        if (!Array.isArray(r) || r.length > 8) return null;
        if (r.some((x) => typeof x !== "string" || x.length > 120)) return null;
        out.reasons = r.map(cleanText);
    }
    return out;
}

const DECISION_STRING_MAX = 300;
const decisionText = (v) => (typeof v === "string" ? cleanText(v).slice(0, DECISION_STRING_MAX) : "");
const RUN_MODES = new Set(["sequential", "parallel", "sharded"]);
const MAX_COUNT = 100000;
const isCount = (v) => Number.isInteger(v) && v >= 0 && v <= MAX_COUNT;

/**
 * Strict schema for the Phase 16 run-state events. Returns a rebuilt payload
 * (only known fields) or null when anything is out of shape or out of bounds.
 */
function validateRunEvent(name, payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    if (name === "runPlan") {
        const { mode, workers, shard, pagesTotal } = payload;
        if (!RUN_MODES.has(mode) || !isCount(workers) || !isCount(pagesTotal)) return null;
        let cleanShard = null;
        if (shard !== null && shard !== undefined) {
            if (typeof shard !== "object" || Array.isArray(shard)) return null;
            if (!isCount(shard.index) || !isCount(shard.total)) return null;
            cleanShard = { index: shard.index, total: shard.total };
        }
        return { mode, workers, shard: cleanShard, pagesTotal };
    }
    const out = {};
    for (const key of ["configured", "active", "completed", "pending", "failed"]) {
        if (!isCount(payload[key])) return null;
        out[key] = payload[key];
    }
    return out;
}

module.exports = { cleanText, decisionText, validateHealingStage, validateRunEvent };
