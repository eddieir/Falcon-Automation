"use strict";
/** Token, actor and Host/Origin checks, mixed into Dashboard.prototype. */
const crypto = require("crypto");
const Logger = require("../../../utils/Logger");
const RbacPolicy = require("../auth/RbacPolicy");

module.exports = {
    /**
     * Resolve the authenticated actor for a request. The actor's identity
     * ALWAYS comes from the server-side token lookup below — never from the
     * request body or an `X-Actor`/`X-Role`-style header a client could
     * forge — closing the impersonation gap called out as T4/T7 in the
     * design doc. Returns `null` when the request is not authenticated at
     * all (callers answer 401 — same as the pre-existing behaviour).
     */
    _resolveActor(req) {
        const candidate = this._tokenFromRequest(req);
        if (this._rbacMode === "off") {
            if (!this._isAuthorized(candidate)) return null;
            // Legacy behaviour, preserved exactly: the single shared token
            // has no per-user identity, so the actor is labeled
            // "unattributed" rather than impersonating a real reviewer.
            return { id: "dashboard", role: null, unattributed: true };
        }
        if (!Array.isArray(this._identities) || this._identities.length === 0) return null;
        if (typeof candidate !== "string" || !candidate) return null;
        const candidateHash = crypto.createHash("sha256").update(candidate).digest();
        for (const identity of this._identities) {
            const hash = crypto.createHash("sha256").update(identity.token).digest();
            if (crypto.timingSafeEqual(hash, candidateHash)) {
                return { id: identity.id, role: identity.role, unattributed: false };
            }
        }
        return null;
    },

    /**
     * Central gate for every state-changing review route. Resolves the
     * actor, then — only when RBAC is on — checks `RbacPolicy.evaluate`.
     *   - mode "off": legacy behaviour; any authenticated caller may act.
     *   - mode "audit": a would-be denial is logged but NOT blocked (Stage 2
     *     of the migration — see design doc section 7); the response
     *     proceeds exactly as if RBAC were off.
     *   - mode "enforce": a denial answers 403 with no state change; the
     *     caller returns before touching any storage.
     * Returns the resolved actor object on success, or `null` after writing
     * the appropriate 401/403 response itself (callers must `return` on null).
     */
    _authorizeAction(req, res, action, context = {}) {
        const actor = this._resolveActor(req);
        if (!actor) {
            res.status(401).json({ error: "Unauthorized — missing or invalid DASHBOARD_TOKEN." });
            return null;
        }
        if (this._rbacMode === "off") return actor;
        const decision = RbacPolicy.evaluate({ role: actor.role, action, actorId: actor.id, context });
        if (decision.allow) return actor;
        if (this._rbacMode === "audit") {
            Logger.warning(`Dashboard RBAC (audit mode — not blocked): actor=${actor.id} role=${actor.role} action=${action} would be denied (${decision.reason}).`);
            return actor;
        }
        Logger.warning(`Dashboard RBAC: denied actor=${actor.id} role=${actor.role} action=${action} (${decision.reason}).`);
        res.status(403).json({ error: `Forbidden — ${decision.reason}.` });
        return null;
    },

    _tokenFromRequest(req) {
        return this.constructor._tokenFromHeaders(req.headers);
    },

    /**
     * True if `candidate` matches the configured token. No-op (always true)
     * when auth is off. Both sides are hashed to a fixed 32 bytes first, so
     * the timing-safe comparison never branches on length.
     */
    _isAuthorized(candidate) {
        if (!this._token) return true;
        if (typeof candidate !== "string") return false;
        if (this._tokenHashFor !== this._token) {
            this._tokenHash = crypto.createHash("sha256").update(this._token).digest();
            this._tokenHashFor = this._token;
        }
        const received = crypto.createHash("sha256").update(candidate).digest();
        return crypto.timingSafeEqual(received, this._tokenHash);
    },

    /** Host header values accepted while bound to loopback (port resolved lazily). */
    _allowedHosts() {
        const port = this._server?.address()?.port ?? this.port;
        const hosts = [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`];
        // A loopback DASHBOARD_HOST other than the defaults (e.g. 127.0.0.5)
        // is how its own visitors address it, so it is allowed too.
        const own = String(this.host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
        if (own) hosts.push(own.includes(":") ? `[${own}]:${port}` : `${own}:${port}`);
        // Browsers omit the default port from Host, so on port 80 the bare
        // names are what a legitimate request carries.
        if (Number(port) === 80) hosts.push(...hosts.map((h) => h.replace(/:80$/, "")));
        return [...new Set(hosts)];
    },

    /**
     * DNS-rebinding guard. Returns true when the request may proceed. Only
     * enforced on a loopback bind (a non-loopback bind always requires the
     * token). `checkOrigin` additionally validates an Origin header if present.
     */
    _isRequestAllowed(headers, { checkOrigin }) {
        if (!this.constructor.isLoopbackHost(this.host)) return true;
        const hosts = this._allowedHosts();
        const host = typeof headers.host === "string" ? headers.host.toLowerCase() : "";
        if (!hosts.includes(host)) return false;
        if (checkOrigin && headers.origin !== undefined) {
            const origin = String(headers.origin).toLowerCase();
            const configured = process.env.DASHBOARD_ALLOWED_ORIGIN;
            const ok = hosts.some((h) => origin === `http://${h}`) || (configured && headers.origin === configured);
            if (!ok) return false;
        }
        return true;
    },
};
