"use strict";
/** Tier 2.5 locator review routes. Called with the Dashboard as `this`. */
const Logger = require("../../../utils/Logger");
const { decisionText } = require("./events-shape");

module.exports = function register(app, authLimiter) {
    // Phase 14 — Tier 2.5 scoped locator evidence review surfaces, kept
    // in their own `/locator/...` namespace rather than folded into
    // `/healing/...` above: Tier 2.5 entries are keyed by SCOPED
    // identity (application/origin/pathname/action/selector) and carry
    // their own three-state trust (trusted/unproven/revoked), which is
    // a structurally different thing from Tier 3's flat
    // original->suggested pending list. Keeping the namespace separate
    // means a reviewer can never mistake one listing for the other.
    // Same token gate and rate limiter as every route above: these
    // read and act on what the framework will trust as a locator
    // repair, which is exactly the class of state this dashboard's
    // auth exists to protect.
    app.get("/locator/entries", authLimiter, (req, res) => {
        if (!this._isAuthorized(this._tokenFromRequest(req))) {
            return res.status(401).json({ error: "Unauthorized — missing or invalid DASHBOARD_TOKEN." });
        }
        // Keyed object (not an array) — mirrors LocatorMemory.list()
        // directly so a key an operator picks from this listing can be
        // passed straight back to approve/reject/rollback below.
        res.json(this._locatorMemory.list());
    });

    app.get("/locator/legacy", authLimiter, (req, res) => {
        if (!this._isAuthorized(this._tokenFromRequest(req))) {
            return res.status(401).json({ error: "Unauthorized — missing or invalid DASHBOARD_TOKEN." });
        }
        // Read-only by design: a legacy row is quarantined because it
        // failed basic shape/schema validation on load, is never read by
        // the matcher, and the only route that ever touches it again is
        // the explicit delete below — nothing here ever promotes one
        // back into `entries`.
        res.json(this._locatorMemory.listLegacy());
    });

    for (const kind of ["approve", "reject", "rollback"]) {
        app.post(`/locator/${kind}`, authLimiter, async (req, res) => {
            const { key, proposalId, expectedRevision, note } = req.body || {};
            if (typeof key !== "string") return res.status(400).json({ error: "An identity key is required." });
            const { reason } = req.body || {};
            const text = kind === "reject" ? reason : note;
            const cleanNote = typeof text === "string" ? text : undefined;
            // Separation of duties (locator.rollback): an approver may
            // not roll back their own approval. The `approvedBy`
            // context comes from the entry's own recorded history —
            // never from the request — so it cannot be forged.
            const context = {};
            if (kind === "rollback") {
                const current = this._locatorMemory.list()?.[key];
                const approvedBy = current?.approvedAlternative?.actor;
                if (typeof approvedBy === "string" && approvedBy) {
                    context.approvedBy = approvedBy;
                    context.note = cleanNote;
                }
            }
            const actor = this._authorizeAction(req, res, `locator.${kind}`, context);
            if (!actor) return;
            try {
                const decision = await this._locatorMemory.decide(kind, key, {
                    proposalId, expectedRevision, actor: actor.id, note: cleanNote,
                });
                if (!decision.ok) {
                    // 409/stale responses carry `currentRevision` so an
                    // authorized caller can refresh instead of guessing
                    // (M85-2: only ever surfaced here, behind the token
                    // check above — a 401 above never reaches this line).
                    const body = { error: decision.error };
                    if (typeof decision.currentRevision === "string") body.currentRevision = decision.currentRevision;
                    return res.status(decision.status).json(body);
                }
                try {
                    const e = decision.entry || {};
                    const id = e.identity || {};
                    const last = Array.isArray(e.decisionHistory) ? e.decisionHistory[e.decisionHistory.length - 1] : null;
                    const resolved = e.approvedAlternative?.selector || e.pendingCandidate?.selector || last?.proposal?.selector;
                    this.emit("locatorDecision", {
                        kind: decisionText(kind),
                        original: decisionText(id.originalSelector),
                        resolved: decisionText(resolved),
                        action: decisionText(id.action),
                        pathname: decisionText(id.pathname),
                        status: decisionText(e.trust),
                        actor: decisionText(actor.id),
                        actorRole: actor.unattributed ? null : decisionText(actor.role),
                    });
                } catch (error) {
                    Logger.error(`Dashboard: could not emit locatorDecision — ${error.message}`);
                }
                return res.json(decision.entry);
            } catch (_) {
                return res.status(503).json({ error: "Locator decision could not be persisted." });
            }
        });
    }

    app.post("/locator/legacy/delete", authLimiter, (req, res) => {
        const actor = this._authorizeAction(req, res, "locator.legacy.delete");
        if (!actor) return;
        const { id } = req.body || {};
        const deleted = typeof id === "string" ? this._locatorMemory.deleteLegacy(id, { actor: actor.id }) : false;
        if (!deleted) return res.status(404).json({ error: "No legacy row for that id." });
        res.json({ deleted: true });
    });
};
