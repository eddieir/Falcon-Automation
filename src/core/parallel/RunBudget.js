"use strict";

/**
 * src/core/parallel/RunBudget.js — unified execution/AI-cost run budget (#91).
 *
 * Shape contract (feeds `budget` of falcon.run-summary v1, design 3.3):
 *   snapshot() -> {
 *     limits: { maxWallMs?, maxPages?, maxBrowsers?, maxProviderAttempts?,
 *               maxTokensPerStep?, maxTokensRun?, maxRetriesPerStep? },
 *     spent: { <kind>: { estimated, observed, unknown } },
 *     estimated: number, observed: number, unknownUsage: number,
 *     pricing: { currency: null, assumption: string },
 *     exhausted: string[],              // reason codes, empty when WITHIN
 *     status: "WITHIN" | "EXHAUSTED",
 *   }
 *
 * One RunBudget instance is the single accounting authority for a process.
 * reserve() is synchronous and atomic (no await between check and charge),
 * so concurrent callers in the same process can never jointly exceed a
 * limit. settle()/release() each resolve a token exactly once. Unknown
 * usage after settle() keeps the estimate charged and increments
 * `unknown` — it is never treated as zero spend.
 */

const Logger = require("../../../utils/Logger");

const DIVISIBLE_KINDS = Object.freeze(["maxPages", "maxBrowsers", "maxProviderAttempts", "maxTokensRun"]);
const CAPACITY_KINDS = Object.freeze(["pages", "browsers"]);
const ALL_LIMIT_KEYS = Object.freeze([
    "maxWallMs", "maxPages", "maxBrowsers", "maxProviderAttempts",
    "maxTokensPerStep", "maxTokensRun", "maxRetriesPerStep",
]);

function isPositiveSafeInt(n) {
    return typeof n === "number" && Number.isSafeInteger(n) && n > 0;
}

/**
 * Validate a limits object. Unset/undefined keys mean "unlimited" (today's
 * default behavior, off). Any present key must be a positive safe integer;
 * 0, negative, NaN, Infinity, strings and non-integers are rejected.
 */
function validateLimits(limits) {
    if (limits === null || limits === undefined) return { ok: true, value: {} };
    if (typeof limits !== "object" || Array.isArray(limits)) {
        return { ok: false, reason: "invalid-limits" };
    }
    const out = {};
    for (const key of Object.keys(limits)) {
        if (!ALL_LIMIT_KEYS.includes(key)) return { ok: false, reason: `unknown-limit-key:${key}` };
        const v = limits[key];
        if (v === undefined) continue;
        if (!isPositiveSafeInt(v)) return { ok: false, reason: `invalid-limit:${key}` };
        out[key] = v;
    }
    return { ok: true, value: out };
}

function freshLedger() {
    return { estimated: 0, observed: 0, unknown: 0 };
}

/**
 * A settle()-reported `observed` value is usable only if it is a finite,
 * non-negative number. NaN, +/-Infinity, negative numbers, and anything
 * that is not a `number` at all (string, null, object, undefined-but-not-
 * missing) are all treated as unknown usage: the estimate that was already
 * charged stays charged (never zeroed, never replaced by a bogus number),
 * and the kind's `unknown` counter increments (#91 item 2).
 */
function isUsableObserved(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

class RunBudget {
    constructor(limits, { now = Date.now, pricingAssumption = "no pricing data configured; spend is in request/token units only" } = {}) {
        this.limits = Object.freeze({ ...limits });
        this._now = now;
        this.startedAt = now();
        this.closed = false;
        this.pricingAssumption = pricingAssumption;
        this._ledger = {};
        for (const k of ["pages", "browsers", "providerAttempts", "tokensRun"]) this._ledger[k] = freshLedger();
        this._inUse = { pages: 0, browsers: 0 };
        this._retriesPerStep = new Map();
        this._reservations = new Map();
        this._exhausted = new Set();
        this._tokenSeq = 0;
    }

    static create(limits, opts) {
        const v = validateLimits(limits);
        if (!v.ok) {
            const err = new Error(v.reason);
            err.code = v.reason;
            throw err;
        }
        return new RunBudget(v.value, opts);
    }

    _wallExceeded() {
        if (this.limits.maxWallMs === undefined) return false;
        return this._now() - this.startedAt >= this.limits.maxWallMs;
    }

    /**
     * Probe-only deadline check: records a "wall-clock" exhaustion reason
     * (visible in snapshot().exhausted/status) without reserving or
     * charging any resource. Safe to call any number of times, including
     * when no maxWallMs limit is configured (always returns true then).
     */
    checkDeadline() {
        if (this._wallExceeded()) {
            this._exhausted.add("wall-clock");
            return false;
        }
        return true;
    }

    /**
     * Reserve `amount` units of `kind` before scheduling/dispatching work.
     * kind: "pages" | "browsers" | "providerAttempts" | "tokensRun" | "tokensPerStep" | "retriesPerStep"
     * Returns {ok:true, token} or {ok:false, reason}. Never throws on a
     * capacity/limit refusal — only on programmer error (bad kind/amount).
     */
    reserve(kind, amount, { stepId } = {}) {
        if (!isPositiveSafeInt(amount)) {
            const err = new Error(`invalid-amount:${amount}`);
            throw err;
        }
        if (this.closed) return { ok: false, reason: "closed" };
        if (this._wallExceeded()) {
            this._exhausted.add("wall-clock");
            return { ok: false, reason: "wall-clock" };
        }

        if (kind === "browsers") {
            // Concurrency/capacity kind: a slot is freed on settle(), so the
            // cap bounds how many browsers are open at once, not a running
            // total (mirrors existing browser-lifecycle bounding).
            const limit = this.limits.maxBrowsers;
            if (limit !== undefined && this._inUse.browsers + amount > limit) {
                this._exhausted.add("browsers-limit");
                return { ok: false, reason: "browsers-limit" };
            }
            this._inUse.browsers += amount;
            this._ledger.browsers.estimated += amount;
        } else if (kind === "pages") {
            // Cumulative kind: bounds the total pages visited/run over the
            // whole run (mirrors Falcon's existing --max-pages crawl budget),
            // never released back by settle().
            const limit = this.limits.maxPages;
            const charged = this._ledger.pages.estimated + this._ledger.pages.observed;
            if (limit !== undefined && charged + amount > limit) {
                this._exhausted.add("pages-limit");
                return { ok: false, reason: "pages-limit" };
            }
            this._ledger.pages.estimated += amount;
        } else if (kind === "providerAttempts") {
            const limit = this.limits.maxProviderAttempts;
            const charged = this._ledger.providerAttempts.estimated + this._ledger.providerAttempts.observed;
            if (limit !== undefined && charged + amount > limit) {
                this._exhausted.add("provider-attempts-limit");
                return { ok: false, reason: "provider-attempts-limit" };
            }
            this._ledger.providerAttempts.estimated += amount;
        } else if (kind === "tokensRun") {
            const limit = this.limits.maxTokensRun;
            const charged = this._ledger.tokensRun.estimated + this._ledger.tokensRun.observed;
            if (limit !== undefined && charged + amount > limit) {
                this._exhausted.add("tokens-run-limit");
                return { ok: false, reason: "tokens-run-limit" };
            }
            const perStep = this.limits.maxTokensPerStep;
            if (perStep !== undefined && amount > perStep) {
                this._exhausted.add("tokens-per-step-limit");
                return { ok: false, reason: "tokens-per-step-limit" };
            }
            this._ledger.tokensRun.estimated += amount;
        } else if (kind === "retriesPerStep") {
            if (!stepId) throw new Error("retriesPerStep requires stepId");
            const limit = this.limits.maxRetriesPerStep;
            const current = this._retriesPerStep.get(stepId) || 0;
            if (limit !== undefined && current + amount > limit) {
                this._exhausted.add("retries-per-step-limit");
                return { ok: false, reason: "retries-per-step-limit" };
            }
            this._retriesPerStep.set(stepId, current + amount);
        } else {
            throw new Error(`unknown-kind:${kind}`);
        }

        const token = { id: ++this._tokenSeq, kind, amount, stepId: stepId || null, resolved: false };
        this._reservations.set(token.id, token);
        return { ok: true, token };
    }

    _resolve(token) {
        const rec = token && this._reservations.get(token.id);
        if (!rec || rec.resolved) return null;
        rec.resolved = true;
        this._reservations.delete(token.id);
        return rec;
    }

    /**
     * Resolve a reservation with real usage. Exactly-once: a second call for
     * the same token returns {ok:false, reason:"already-settled"}.
     * {observed:n} replaces the estimate with the real number.
     * {missing:true} means usage could not be observed: the estimate stays
     * charged (never zeroed) and the kind's `unknown` counter increments.
     */
    settle(token, { observed, missing = false } = {}) {
        const rec = this._resolve(token);
        if (!rec) return { ok: false, reason: "already-settled" };

        // A malformed observed value (NaN/+-Infinity/negative/non-number)
        // is indistinguishable from "could not observe usage": keep the
        // estimate charged and count it as unknown, exactly like missing:true.
        const treatAsMissing = missing || (observed !== undefined && !isUsableObserved(observed));
        if (rec.kind === "browsers") {
            this._inUse.browsers = Math.max(0, this._inUse.browsers - rec.amount);
            const ledger = this._ledger.browsers;
            ledger.estimated -= rec.amount;
            if (treatAsMissing) {
                ledger.estimated += rec.amount;
                ledger.unknown += 1;
            } else {
                ledger.observed += isUsableObserved(observed) ? observed : rec.amount;
            }
            return { ok: true };
        }
        const ledgerKey = rec.kind === "pages" ? "pages" : rec.kind === "providerAttempts" ? "providerAttempts" : rec.kind === "tokensRun" ? "tokensRun" : null;
        if (ledgerKey) {
            const ledger = this._ledger[ledgerKey];
            ledger.estimated -= rec.amount;
            if (treatAsMissing) {
                ledger.estimated += rec.amount;
                ledger.unknown += 1;
            } else {
                ledger.observed += isUsableObserved(observed) ? observed : rec.amount;
            }
        }
        // retriesPerStep has no observed/estimated split: reservation itself is the record.
        return { ok: true };
    }

    /** Cancel a reservation that never ran: full refund, no charge, no unknown flag. */
    release(token) {
        const rec = this._resolve(token);
        if (!rec) return { ok: false, reason: "already-settled" };
        if (rec.kind === "browsers") {
            this._inUse.browsers = Math.max(0, this._inUse.browsers - rec.amount);
            this._ledger.browsers.estimated -= rec.amount;
        } else if (rec.kind === "pages" || rec.kind === "providerAttempts" || rec.kind === "tokensRun") {
            this._ledger[rec.kind].estimated -= rec.amount;
        } else if (rec.kind === "retriesPerStep") {
            const current = this._retriesPerStep.get(rec.stepId) || 0;
            this._retriesPerStep.set(rec.stepId, Math.max(0, current - rec.amount));
        }
        return { ok: true };
    }

    /** Close the budget: no further reserve() succeeds; drain in-flight work by releasing it. */
    drain() {
        this.closed = true;
        const released = [];
        for (const token of [...this._reservations.values()]) {
            this.release(token);
            released.push(token.id);
        }
        return released;
    }

    snapshot() {
        const spent = {};
        let estimated = 0;
        let observed = 0;
        let unknownUsage = 0;
        for (const k of Object.keys(this._ledger)) {
            const l = this._ledger[k];
            spent[k] = { ...l };
            estimated += l.estimated;
            observed += l.observed;
            unknownUsage += l.unknown;
        }
        const exhausted = [...this._exhausted];
        return {
            limits: { ...this.limits },
            spent,
            estimated,
            observed,
            unknownUsage,
            pricing: { currency: null, assumption: this.pricingAssumption },
            exhausted,
            status: exhausted.length > 0 ? "EXHAUSTED" : "WITHIN",
        };
    }
}

/**
 * Parent-side shard split: divides each divisible, summable limit by floor,
 * with the remainder assigned to the lowest-indexed shard (shard 1). Caps
 * that are per-step (maxTokensPerStep, maxRetriesPerStep) or wall-clock
 * (maxWallMs, independent per process) are NOT divided — each shard keeps
 * the full value, since they do not represent a run-wide summed pool.
 */
function divideForShards(limits, shardTotal) {
    if (!isPositiveSafeInt(shardTotal)) throw new Error(`invalid-shard-total:${shardTotal}`);
    const v = validateLimits(limits);
    if (!v.ok) throw new Error(v.reason);
    const out = [];
    for (let i = 0; i < shardTotal; i++) out.push({});
    for (const key of ALL_LIMIT_KEYS) {
        const limitKeyToKind = { maxPages: "pages", maxBrowsers: "browsers", maxProviderAttempts: "providerAttempts", maxTokensRun: "tokensRun" };
        const value = v.value[key];
        if (value === undefined) continue;
        if (DIVISIBLE_KINDS.includes(key)) {
            const base = Math.floor(value / shardTotal);
            const remainder = value - base * shardTotal;
            for (let i = 0; i < shardTotal; i++) out[i][key] = base + (i === 0 ? remainder : 0);
            void limitKeyToKind;
        } else {
            for (let i = 0; i < shardTotal; i++) out[i][key] = value;
        }
    }
    return out;
}

/**
 * Can a given set of limits be proven sound under sharding? Our model can
 * only enforce a hard global cap on DIVISIBLE_KINDS by splitting the number
 * across shard processes up front; a caller asking us to additionally
 * enforce a single shared real-time global cap across independent shard
 * processes (e.g. `globalCapRequested`) cannot be proven by this in-process
 * module, so it must be refused rather than silently under-enforced.
 */
function refuseIfUnprovable({ shardTotal, globalCapRequested }) {
    if (isPositiveSafeInt(shardTotal) && shardTotal > 1 && globalCapRequested) {
        return { refuse: true, exitCode: 2, reason: "global-cap-unshardable" };
    }
    return { refuse: false };
}

/**
 * Merge shard snapshots on the parent side after a sharded run. Sums spend
 * per kind; flags any divisible kind whose merged spend exceeds the
 * original global limit value as `exceeds`. A shard that never reported
 * (missing) contributes `unknownUsage` rather than being treated as zero.
 */
function mergeShardSpend(shardSnapshots, globalLimits) {
    const v = validateLimits(globalLimits);
    if (!v.ok) throw new Error(v.reason);
    const merged = {};
    for (const k of ["pages", "browsers", "providerAttempts", "tokensRun"]) merged[k] = freshLedger();
    let missingShards = 0;
    for (const snap of shardSnapshots) {
        if (!snap || !snap.spent) {
            missingShards += 1;
            continue;
        }
        for (const k of Object.keys(merged)) {
            const l = snap.spent[k];
            if (!l) continue;
            merged[k].estimated += l.estimated || 0;
            merged[k].observed += l.observed || 0;
            merged[k].unknown += l.unknown || 0;
        }
    }
    const exceeds = [];
    const limitKeyByKind = { pages: "maxPages", browsers: "maxBrowsers", providerAttempts: "maxProviderAttempts", tokensRun: "maxTokensRun" };
    for (const [kind, limitKey] of Object.entries(limitKeyByKind)) {
        const limit = v.value[limitKey];
        if (limit === undefined) continue;
        const total = merged[kind].estimated + merged[kind].observed;
        if (total > limit) exceeds.push(kind);
    }
    const unknownUsage = Object.values(merged).reduce((a, l) => a + l.unknown, 0) + missingShards;
    const status = exceeds.length > 0 || missingShards > 0 ? "EXHAUSTED" : "WITHIN";
    if (status === "EXHAUSTED") Logger.warning(`RunBudget: shard merge exhausted (${exceeds.join(",") || "missing-shard"})`);
    return { spent: merged, exceeds, missingShards, unknownUsage, status };
}

/**
 * Pure builder for the `budget` section of falcon.run-summary v1 (3.3).
 * Exhaustion forces verification UNVERIFIED and completion PARTIAL on the
 * caller's draft summary — never a silent PASS/COMPLETE.
 */
function applyBudgetGate(summaryDraft, budgetSnapshot) {
    const draft = { ...summaryDraft, budget: budgetSnapshot };
    if (budgetSnapshot.status === "EXHAUSTED") {
        draft.verification = "UNVERIFIED";
        draft.completion = "PARTIAL";
        draft.outcomes = Array.isArray(draft.outcomes)
            ? draft.outcomes.map((o) => (o.status === "UNKNOWN" || o.status === "NOT_TESTED" ? o : o))
            : draft.outcomes;
    }
    return draft;
}

module.exports = {
    RunBudget,
    validateLimits,
    divideForShards,
    refuseIfUnprovable,
    mergeShardSpend,
    applyBudgetGate,
    ALL_LIMIT_KEYS,
    DIVISIBLE_KINDS,
    CAPACITY_KINDS,
};
