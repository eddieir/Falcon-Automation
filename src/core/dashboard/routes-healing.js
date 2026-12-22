"use strict";
/** Tier 3 healing review and flakiness routes. Called with the Dashboard as `this`. */
const HealingTrust = require("../AIHealer/HealingTrust");
const HealingReport = require("../AIHealer/HealingReport");
const FlakinessTracker = require("../FlakinessTracker");
const REHAB_CANDIDATE_WINDOW_DEFAULT = 5;
const HEALING_PENDING_STALE_DAYS_DEFAULT = 14;
const FLAKY_UNREVIEWED_STALE_DAYS_DEFAULT = 14;

module.exports = function register(app, authLimiter) {
    // Phase 8 — healing trust gate. Same token gate and rate limiter as
    // /emit and /events above: these read and act on the audit trail of
    // AI-suggested selector fixes, so they get exactly the same
    // protection as everything else that can read or write run state.
    app.get("/healing/pending", authLimiter, (req, res) => {
        if (!this._isAuthorized(this._tokenFromRequest(req))) {
            return res.status(401).json({ error: "Unauthorized — missing or invalid DASHBOARD_TOKEN." });
        }
        res.json(HealingTrust.list());
    });

    app.get("/healing/trend", authLimiter, (req, res) => {
        if (!this._isAuthorized(this._tokenFromRequest(req))) {
            return res.status(401).json({ error: "Unauthorized — missing or invalid DASHBOARD_TOKEN." });
        }
        res.json(HealingReport.summary());
    });

    app.post("/healing/approve", authLimiter, (req, res) => {
        const actor = this._authorizeAction(req, res, "healing.approve");
        if (!actor) return;
        const { original, suggested, reason } = req.body || {};
        let decision = null;
        try {
            decision = typeof original === "string" && typeof suggested === "string"
                ? HealingTrust.approve(original, { approvedBy: actor.id, suggested, reason })
                : null;
        } catch (error) {
            if (error && error.status === 429) return res.status(429).json({ error: "Approval rate limit reached; try again later." });
            if (error && error.status === 409) return res.status(409).json({ error: error.message });
            if (error && error.status === 400) return res.status(400).json({ error: error.message });
            throw error;
        }
        if (!decision) return res.status(404).json({ error: "No pending healing entry for that selector." });
        res.json(decision);
    });

    app.post("/healing/reject", authLimiter, (req, res) => {
        const actor = this._authorizeAction(req, res, "healing.reject");
        if (!actor) return;
        const { original, reason } = req.body || {};
        let decision = null;
        try {
            decision = typeof original === "string" ? HealingTrust.reject(original, { rejectedBy: actor.id, reason }) : null;
        } catch (error) {
            if (error && error.status === 400) return res.status(400).json({ error: error.message });
            throw error;
        }
        if (!decision) return res.status(404).json({ error: "No pending healing entry for that selector." });
        res.json(decision);
    });

    // A reviewer opened a proposal's evidence; feeds dwell time. Only
    // someone who may reject it can record that.
    app.post("/review/open", authLimiter, (req, res) => {
        const { kind, key, proposalId, original } = req.body || {};
        if (kind !== "locator" && kind !== "healing") return res.status(400).json({ error: "Unknown review kind." });
        const actor = this._authorizeAction(req, res, `${kind}.reject`);
        if (!actor) return;
        const recorded = kind === "locator"
            ? typeof key === "string" && this._locatorMemory.recordOpen(key, proposalId, actor.id)
            : typeof original === "string" && HealingTrust.recordOpen(original, actor.id);
        if (!recorded) return res.status(404).json({ error: "No pending proposal." });
        res.json({ ok: true });
    });

    // Phase 9 — flaky-test detection. Same token gate and rate limiter
    // as every other read/write-state route above.
    app.get("/flakiness/scenarios", authLimiter, (req, res) => {
        if (!this._isAuthorized(this._tokenFromRequest(req))) {
            return res.status(401).json({ error: "Unauthorized — missing or invalid DASHBOARD_TOKEN." });
        }
        const classification = typeof req.query?.classification === "string" ? req.query.classification : undefined;
        const entries = FlakinessTracker.list({ classification });
        // Phase 13 — additive field only: never rename/remove anything an
        // existing consumer of this route already relies on.
        let rehabWindow;
        try {
            rehabWindow = this.constructor._resolveIntSetting("REHAB_CANDIDATE_WINDOW", { min: 1, max: 20 }, REHAB_CANDIDATE_WINDOW_DEFAULT);
        } catch (error) {
            if (error.code !== "INVALID_CONFIG") throw error;
            return res.status(500).json({ error: error.message, setting: error.setting });
        }
        const rehabKeys = new Set(FlakinessTracker.rehabilitationCandidates({ windowSize: rehabWindow }).map((c) => c.key));
        res.json(entries.map((entry) => ({ ...entry, rehabilitationCandidate: rehabKeys.has(entry.key) })));
    });

    app.post("/flakiness/quarantine", authLimiter, (req, res) => {
        const actor = this._authorizeAction(req, res, "flakiness.quarantine");
        if (!actor) return;
        const { key } = req.body || {};
        let entry = null;
        try {
            entry = typeof key === "string" ? FlakinessTracker.quarantine(key, { by: actor.id }) : null;
        } catch (error) {
            // A scenario that has never passed is a regression, not a
            // flake. Refusing it here is the point of the route, so it
            // answers 409 with the reason rather than a bare 500.
            if (error.code === "QUARANTINE_REFUSED") {
                return res.status(409).json({
                    error: error.message,
                    classification: error.entry?.classification ?? null,
                });
            }
            throw error;
        }
        if (!entry) return res.status(404).json({ error: "No tracked scenario for that key." });
        res.json(entry);
    });

    app.post("/flakiness/unquarantine", authLimiter, (req, res) => {
        const actor = this._authorizeAction(req, res, "flakiness.unquarantine");
        if (!actor) return;
        const { key } = req.body || {};
        const entry = typeof key === "string" ? FlakinessTracker.unquarantine(key, { by: actor.id }) : null;
        if (!entry) return res.status(404).json({ error: "That scenario isn't currently quarantined." });
        res.json(entry);
    });

    // Phase 13 — "decisions can't rot". Three read-only routes exposing
    // the same staleness/rehabilitation views as scripts/review/status.js,
    // for a dashboard viewer rather than a CI job. Thresholds/window are
    // resolved server-side from ConfigManager on EVERY request, never
    // taken from a query parameter — a client must not be able to forge
    // a lax threshold to hide staleness (security condition: no
    // query-param override). An invalid setting answers 500 naming the
    // setting rather than crashing the whole dashboard process.
    app.get("/healing/pending/stale", authLimiter, (req, res) => {
        if (!this._isAuthorized(this._tokenFromRequest(req))) {
            return res.status(401).json({ error: "Unauthorized — missing or invalid DASHBOARD_TOKEN." });
        }
        let thresholdDays;
        try {
            thresholdDays = this.constructor._resolveIntSetting("HEALING_PENDING_STALE_DAYS", { min: 1, max: 3650 }, HEALING_PENDING_STALE_DAYS_DEFAULT);
        } catch (error) {
            if (error.code !== "INVALID_CONFIG") throw error;
            return res.status(500).json({ error: error.message, setting: error.setting });
        }
        res.json(HealingTrust.unreviewedStale({ thresholdDays }));
    });

    app.get("/flakiness/unreviewed/stale", authLimiter, (req, res) => {
        if (!this._isAuthorized(this._tokenFromRequest(req))) {
            return res.status(401).json({ error: "Unauthorized — missing or invalid DASHBOARD_TOKEN." });
        }
        let thresholdDays;
        try {
            thresholdDays = this.constructor._resolveIntSetting("FLAKY_UNREVIEWED_STALE_DAYS", { min: 1, max: 3650 }, FLAKY_UNREVIEWED_STALE_DAYS_DEFAULT);
        } catch (error) {
            if (error.code !== "INVALID_CONFIG") throw error;
            return res.status(500).json({ error: error.message, setting: error.setting });
        }
        res.json(FlakinessTracker.unreviewedFlakyStale({ thresholdDays }));
    });

    app.get("/flakiness/rehabilitation", authLimiter, (req, res) => {
        if (!this._isAuthorized(this._tokenFromRequest(req))) {
            return res.status(401).json({ error: "Unauthorized — missing or invalid DASHBOARD_TOKEN." });
        }
        let windowSize;
        try {
            windowSize = this.constructor._resolveIntSetting("REHAB_CANDIDATE_WINDOW", { min: 1, max: 20 }, REHAB_CANDIDATE_WINDOW_DEFAULT);
        } catch (error) {
            if (error.code !== "INVALID_CONFIG") throw error;
            return res.status(500).json({ error: error.message, setting: error.setting });
        }
        res.json(FlakinessTracker.rehabilitationCandidates({ windowSize }));
    });
};
