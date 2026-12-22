"use strict";
/** Run events, coverage and history routes. Called with the Dashboard as `this`. */
const { validateHealingStage, validateRunEvent } = require("./events-shape");

// POST /emit accepts only the event names the framework itself produces
// (falcon.js, SiteSweep, FlakinessTracker, HealingTrust, HealingReport,
// Middleware) and bounds the request body.
const EMIT_ALLOWED_EVENTS = new Set([
    "testStart", "testEnd", "testPass", "testFail", "testSkip", "testQuarantined",
    "healingEvent", "healingPending", "healingApproved", "healingRejected",
    "explorerPage", "pageStart", "pageComplete", "sweepComplete",
    "flakyDetected", "scenarioQuarantined", "scenarioUnquarantined",
    "runPlan", "workerState", "healingStage",
]);

module.exports = function register(app, authLimiter) {
    app.get("/events", authLimiter, (req, res) => {
        if (!this._isAuthorized(this._tokenFromRequest(req))) {
            return res.status(401).json({ error: "Unauthorized — missing or invalid DASHBOARD_TOKEN." });
        }
        res.json(this._events);
    });

    // Lets a separate `node` process (e.g. tests/ui/LoginTest.js run on
    // its own) report into this already-running dashboard by POSTing
    // here — see Middleware.emit()'s DASHBOARD_URL fallback.
    app.post("/emit", authLimiter, (req, res) => {
        if (!this._isAuthorized(this._tokenFromRequest(req))) {
            return res.status(401).json({ error: "Unauthorized — missing or invalid DASHBOARD_TOKEN." });
        }
        const { name, payload } = req.body || {};
        if (typeof name !== "string" || !EMIT_ALLOWED_EVENTS.has(name)) {
            return res.status(400).json({ error: "Unknown event name." });
        }
        let clean = payload || {};
        if (name === "healingStage") {
            clean = validateHealingStage(payload);
            if (!clean) return res.status(400).json({ error: "Invalid event payload." });
        } else if (name === "runPlan" || name === "workerState") {
            clean = validateRunEvent(name, payload);
            if (!clean) return res.status(400).json({ error: "Invalid event payload." });
        }
        this.emit(name, clean);
        res.status(204).end();
    });

    // Phase 10 — whole-app coverage. Read-only view of the current sweep,
    // for a tab that joined mid-run. Same token gate and rate limiter as
    // every other route: this exposes the full list of URLs Falcon found
    // in the application under test, which is exactly the kind of thing
    // the token exists to keep off an open port.
    app.get("/coverage", authLimiter, (req, res) => {
        if (!this._isAuthorized(this._tokenFromRequest(req))) {
            return res.status(401).json({ error: "Unauthorized — missing or invalid DASHBOARD_TOKEN." });
        }
        res.json(this.coverageSnapshot());
    });

    // Phase 15 — run history. Read-only, GET-only, no parameter of any
    // kind (query, path or body) reaches the filesystem or the trend
    // settings. Same token gate and rate limiter as every route above; the
    // Host/Origin guard already ran. A hosted ledger is never repaired or
    // moved from here (see historySnapshot).
    app.get("/history", authLimiter, async (req, res) => {
        if (!this._isAuthorized(this._tokenFromRequest(req))) {
            return res.status(401).json({ error: "Unauthorized — missing or invalid DASHBOARD_TOKEN." });
        }
        let body;
        try {
            body = await this.historySnapshot();
        } catch (_) {
            body = { runs: [], error: "unavailable" };
        }
        res.setHeader("Cache-Control", "no-store");
        res.json(body);
    });
};
