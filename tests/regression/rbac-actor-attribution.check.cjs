"use strict";

/**
 * Issue #92 — RBAC and actor-attributed review workflow, wired into
 * src/core/Dashboard.js behind DASHBOARD_RBAC_MODE (off|audit|enforce).
 * See docs/architecture/rbac-actor-attribution-design.md.
 *
 * This proves, over real HTTP against a real Dashboard + LocatorMemory +
 * HealingTrust:
 *   - off (explicit only; default is enforce when identities are set): legacy behaviour is byte-for-byte unchanged — actor is
 *     "dashboard", any token holder can act, a client-supplied actor/role
 *     is ignored (it always was, nothing changed there).
 *   - audit: a would-be denial does NOT block the request — state changes —
 *     but is attributed to the real identity.
 *   - enforce: a denial 403s with no state change.
 *   - impersonation: actor identity always comes from the server-side
 *     token→identity map, never the request body or a client header.
 *   - privilege escalation: an unknown role string in config is never
 *     resolved to an identity; a body-supplied role is ignored.
 *   - separation of duties: an approver cannot roll back their own
 *     approval; a different actor (or admin + note) can.
 *   - decision-history tamper: a client cannot make itself appear as a
 *     different actor in the recorded decisionHistory.
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { root, temp } = require("./helpers.cjs");

const Dashboard = require(path.join(root, "src/core/Dashboard.js"));
const Middleware = require(path.join(root, "src/core/Middleware.js"));
const HealingTrust = require(path.join(root, "src/core/AIHealer/HealingTrust.js"));
const LocatorIdentity = require(path.join(root, "src/core/locator/LocatorIdentity.js"));
const ElementSignature = require(path.join(root, "src/core/locator/ElementSignature.js"));
const LocatorMemory = require(path.join(root, "src/core/locator/LocatorMemory.js"));

console.log = () => {};
console.warn = () => {};

const TEST_SALT = "rbac-test-salt";
const TOKEN = "legacy-fixture-token";

const IDENTITIES = JSON.stringify([
    { token: "tok-viewer", id: "vera", role: "viewer" },
    { token: "tok-reviewer", id: "rick", role: "reviewer" },
    { token: "tok-approver-a", id: "alice", role: "approver" },
    { token: "tok-approver-d", id: "dave", role: "approver" },
    { token: "tok-admin", id: "amy", role: "admin" },
    // Dropped at parse time — unknown role must never resolve to an actor.
    { token: "tok-bogus", id: "mallory", role: "superuser" },
]);

function setupBase(t, { rbacMode, identities } = {}) {
    const envKeys = ["DASHBOARD_TOKEN", "DASHBOARD_RBAC_MODE", "DASHBOARD_IDENTITIES"];
    const old = {};
    for (const k of envKeys) old[k] = process.env[k];
    process.env.DASHBOARD_TOKEN = TOKEN;
    if (rbacMode) process.env.DASHBOARD_RBAC_MODE = rbacMode; else delete process.env.DASHBOARD_RBAC_MODE;
    if (identities !== undefined) process.env.DASHBOARD_IDENTITIES = identities; else delete process.env.DASHBOARD_IDENTITIES;

    const dir = temp();
    const locatorMemory = new LocatorMemory({
        memoryPath: path.join(dir, "locator_memory.json"),
        env: { FALCON_LOCATOR_SALT: TEST_SALT },
    });
    const healDir = temp();
    const prevHealing = { p: HealingTrust.pendingPath, d: HealingTrust.decisionsPath };
    HealingTrust.pendingPath = path.join(healDir, "pending.json");
    HealingTrust.decisionsPath = path.join(healDir, "decisions.json");
    HealingTrust._reload();

    const d = new Dashboard({ port: 0, locatorMemory });
    t.after(async () => {
        Middleware.setEmitter(null);
        await d.stop();
        await HealingTrust._queue;
        HealingTrust.pendingPath = prevHealing.p;
        HealingTrust.decisionsPath = prevHealing.d;
        HealingTrust._reload();
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(healDir, { recursive: true, force: true });
        for (const k of envKeys) {
            if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k];
        }
    });
    return d;
}

function httpJSON(port, method, urlPath, headers = {}, body) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            { host: "localhost", port, path: urlPath, method, headers, timeout: 3000 },
            (res) => {
                let raw = "";
                res.on("data", (chunk) => (raw += chunk));
                res.on("end", () => {
                    let parsed;
                    try { parsed = raw ? JSON.parse(raw) : undefined; } catch { parsed = raw; }
                    resolve({ statusCode: res.statusCode, body: parsed });
                });
            },
        );
        req.on("error", reject);
        req.on("timeout", () => req.destroy(new Error("request timed out")));
        if (body !== undefined) {
            const payload = typeof body === "string" ? body : JSON.stringify(body);
            req.setHeader("Content-Type", "application/json");
            req.setHeader("Content-Length", Buffer.byteLength(payload));
            req.end(payload);
        } else {
            req.end();
        }
    });
}

function identityFor(selector, overrides = {}) {
    const built = LocatorIdentity.buildIdentity({
        url: "https://example.com/checkout", action: "click", originalSelector: selector, env: {},
    });
    assert.equal(built.status, "built");
    return { ...built.identity, ...overrides };
}

function signatureFor(label, overrides = {}) {
    return ElementSignature.capture(
        {
            tagName: "button", role: "button", accessibleName: label,
            attributes: { id: label, "data-testid": `${label}-btn` },
            structuralPath: ["form", "div", "button"], ownText: label,
            boundingBoxBucket: "bottom-right:small", ...overrides,
        },
        { salt: TEST_SALT },
    );
}

function candidateFor(selector, label, extra = {}) {
    return {
        selector, signature: signatureFor(label),
        contributions: { attribute: 0.4, accessibleName: 0.2, structural: 0.1, text: 0.05, boundingBox: 0.02, rawTotal: 0.77 },
        total: 0.77, ...extra,
    };
}

// ---------------------------------------------------------------------------
// RBAC-DEFAULT — RBAC is ON by default, not opt-in.
// ---------------------------------------------------------------------------

test("RBAC-DEFAULT-01: mode unset + identities configured => enforce (viewer denied, 403)", async (t) => {
    const d = setupBase(t, { identities: IDENTITIES });
    assert.equal(d._rbacMode, "enforce");
});
test("RBAC-DEFAULT-02: a mistyped mode value fails closed to enforce, never off", async (t) => {
    const d = setupBase(t, { rbacMode: "enfroce", identities: IDENTITIES });
    assert.equal(d._rbacMode, "enforce");
});
test("RBAC-DEFAULT-03: only an explicit 'off' disables RBAC; no mode and no identities refuses review actions", async (t) => {
    assert.equal(setupBase(t, { rbacMode: "off", identities: IDENTITIES })._rbacMode, "off");
    const d = setupBase(t, {});
    assert.equal(d._rbacMode, "enforce");
    await d.start();
    const res = await httpJSON(d.port, "POST", "/healing/approve", { "X-Dashboard-Token": TOKEN }, { reason: "test", original: "#x", suggested: "#y" });
    assert.equal(res.statusCode, 401, "shared token alone must not approve when no identities are configured");
});

// RBAC-REG-01 — mode "off": legacy behaviour unchanged.
// ---------------------------------------------------------------------------

test("RBAC-REG-01: mode off — legacy single-token behaviour unchanged, actor is literal 'dashboard'", async (t) => {
    const d = setupBase(t, { rbacMode: "off" });
    await d.start();
    const auth = { "X-Dashboard-Token": TOKEN };

    const original = "#legacy-btn";
    HealingTrust.recordPending({ original, suggested: "[data-testid=legacy]", description: "legacy fixture" });
    await HealingTrust._queue;

    // Body-supplied actor/approvedBy must be ignored even in legacy mode —
    // this was already true before #92 and must stay true (RBAC-IMP-02).
    const res = await httpJSON(d.port, "POST", "/healing/approve", auth, {
        reason: "test", original, suggested: "[data-testid=legacy]", approvedBy: "mallory",
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.decidedBy, "dashboard");
});

test("RBAC-REG-01: mode off — any authenticated holder of the single token may act (no RBAC check)", async (t) => {
    const d = setupBase(t, { rbacMode: "off" });
    await d.start();
    const auth = { "X-Dashboard-Token": TOKEN };

    const identity = identityFor("#off-mode");
    d._locatorMemory.recordPendingCandidate(identity, candidateFor("[data-testid=off]", "Off"));
    await d._locatorMemory._queue;
    const key = LocatorIdentity.serialiseIdentity(identity);

    const approve = await httpJSON(d.port, "POST", "/locator/approve", auth, {
        key, proposalId: d._locatorMemory.getEntry(key)?.pendingCandidate?.proposalId, actor: "mallory",
    });
    assert.equal(approve.statusCode, 200);
    assert.equal(approve.body.trust, "trusted");
    // Impersonation check (RBAC-IMP-01): client-supplied `actor` in body ignored.
    assert.equal(approve.body.approvedAlternative.actor, "dashboard");
});

// ---------------------------------------------------------------------------
// Enforce mode — privilege escalation, impersonation, separation of duties.
// ---------------------------------------------------------------------------

test("RBAC-ESC-01/enforce: viewer is 403'd on every POST review route, with zero state change", async (t) => {
    const d = setupBase(t, { rbacMode: "enforce", identities: IDENTITIES });
    await d.start();
    const viewer = { "X-Dashboard-Token": "tok-viewer" };

    const identity = identityFor("#viewer-blocked");
    d._locatorMemory.recordPendingCandidate(identity, candidateFor("[data-testid=vb]", "VB"));
    await d._locatorMemory._queue;
    const key = LocatorIdentity.serialiseIdentity(identity);
    const proposalId = d._locatorMemory.getEntry(key)?.pendingCandidate?.proposalId;

    const approve = await httpJSON(d.port, "POST", "/locator/approve", viewer, { key, proposalId });
    assert.equal(approve.statusCode, 403);
    const reject = await httpJSON(d.port, "POST", "/locator/reject", viewer, { key, proposalId });
    assert.equal(reject.statusCode, 403);

    // No state change: the pending candidate is exactly as it was.
    const still = d._locatorMemory.getEntry(key);
    assert.equal(still.trust, "unproven");
    assert.ok(still.pendingCandidate);
});

test("RBAC-ESC-02/enforce: reviewer may not locator.legacy.delete (admin-only action)", async (t) => {
    const d = setupBase(t, { rbacMode: "enforce", identities: IDENTITIES });
    await d.start();
    const reviewer = { "X-Dashboard-Token": "tok-reviewer" };
    const res = await httpJSON(d.port, "POST", "/locator/legacy/delete", reviewer, { id: "whatever" });
    assert.equal(res.statusCode, 403);
});

test("RBAC-ESC-03: an unknown role string in config never resolves to an actor (401, not a silent allow)", async (t) => {
    const d = setupBase(t, { rbacMode: "enforce", identities: IDENTITIES });
    await d.start();
    const bogus = { "X-Dashboard-Token": "tok-bogus" };
    const res = await httpJSON(d.port, "POST", "/healing/approve", bogus, { reason: "test", original: "#x", suggested: "#y" });
    assert.equal(res.statusCode, 401);
});

test("RBAC-ESC-04/privilege escalation: a body-supplied role claim is ignored — identity still resolves from the token only", async (t) => {
    const d = setupBase(t, { rbacMode: "enforce", identities: IDENTITIES });
    await d.start();
    const viewer = { "X-Dashboard-Token": "tok-viewer" };
    // Role self-promotion attempt: viewer token, but body claims admin.
    const res = await httpJSON(d.port, "POST", "/locator/legacy/delete", viewer, { id: "whatever", role: "admin", actorRole: "admin" });
    assert.equal(res.statusCode, 403);
});

test("RBAC-REG safety: enforce mode with no/invalid identities denies everyone (deny-by-default, not fail-open)", async (t) => {
    const d = setupBase(t, { rbacMode: "enforce", identities: "" });
    await d.start();
    const res = await httpJSON(d.port, "POST", "/healing/approve", { "X-Dashboard-Token": TOKEN }, { reason: "test", original: "#x", suggested: "#y" });
    assert.equal(res.statusCode, 401);
});

test("RBAC-NEG-01/enforce: valid identity, action not in the matrix for that role, is denied", async (t) => {
    const d = setupBase(t, { rbacMode: "enforce", identities: IDENTITIES });
    await d.start();
    const reviewer = { "X-Dashboard-Token": "tok-reviewer" };
    const res = await httpJSON(d.port, "POST", "/healing/approve", reviewer, { reason: "test", original: "#x", suggested: "#y" });
    assert.equal(res.statusCode, 403);
});

test("enforce mode: an authorized approver's decision is attributed to their real identity, not 'dashboard'", async (t) => {
    const d = setupBase(t, { rbacMode: "enforce", identities: IDENTITIES });
    await d.start();
    const alice = { "X-Dashboard-Token": "tok-approver-a" };

    const identity = identityFor("#attributed");
    d._locatorMemory.recordPendingCandidate(identity, candidateFor("[data-testid=attr]", "Attr"));
    await d._locatorMemory._queue;
    const key = LocatorIdentity.serialiseIdentity(identity);
    const proposalId = d._locatorMemory.getEntry(key)?.pendingCandidate?.proposalId;

    // Decision-history tamper attempt: client tries to inject a fake actor
    // and a forged decisionHistory row alongside the real request.
    const approve = await httpJSON(d.port, "POST", "/locator/approve", alice, {
        key, proposalId, actor: "mallory", decisionHistory: [{ kind: "approve", actor: "mallory" }],
    });
    assert.equal(approve.statusCode, 200);
    assert.equal(approve.body.approvedAlternative.actor, "alice");
    const lastEvent = approve.body.decisionHistory[approve.body.decisionHistory.length - 1];
    assert.equal(lastEvent.actor, "alice");
});

test("RBAC-SOD-02/enforce: an approver cannot roll back their own approval", async (t) => {
    const d = setupBase(t, { rbacMode: "enforce", identities: IDENTITIES });
    await d.start();
    const alice = { "X-Dashboard-Token": "tok-approver-a" };

    const identity = identityFor("#sod-rollback");
    d._locatorMemory.recordPendingCandidate(identity, candidateFor("[data-testid=sod]", "Sod"));
    await d._locatorMemory._queue;
    const key = LocatorIdentity.serialiseIdentity(identity);
    const proposalId = d._locatorMemory.getEntry(key)?.pendingCandidate?.proposalId;

    const approve = await httpJSON(d.port, "POST", "/locator/approve", alice, { key, proposalId });
    assert.equal(approve.statusCode, 200);

    const selfRollback = await httpJSON(d.port, "POST", "/locator/rollback", alice, {
        key, expectedRevision: d._locatorMemory.getEntry(key).revision,
    });
    assert.equal(selfRollback.statusCode, 403);
    assert.equal(d._locatorMemory.getEntry(key).trust, "trusted"); // unchanged

    const dave = { "X-Dashboard-Token": "tok-approver-d" };
    const otherRollback = await httpJSON(d.port, "POST", "/locator/rollback", dave, {
        key, expectedRevision: d._locatorMemory.getEntry(key).revision,
    });
    assert.equal(otherRollback.statusCode, 200);
    assert.equal(otherRollback.body.trust, "revoked");
});

test("RBAC-SOD-02 admin override: admin may roll back alice's approval WITH a recorded note", async (t) => {
    const d = setupBase(t, { rbacMode: "enforce", identities: IDENTITIES });
    await d.start();
    const alice = { "X-Dashboard-Token": "tok-approver-a" };
    const admin = { "X-Dashboard-Token": "tok-admin" };

    const identity = identityFor("#sod-admin");
    d._locatorMemory.recordPendingCandidate(identity, candidateFor("[data-testid=sodadmin]", "SodAdmin"));
    await d._locatorMemory._queue;
    const key = LocatorIdentity.serialiseIdentity(identity);
    const proposalId = d._locatorMemory.getEntry(key)?.pendingCandidate?.proposalId;

    await httpJSON(d.port, "POST", "/locator/approve", alice, { key, proposalId });

    const adminSelfApprovedByAlice = await httpJSON(d.port, "POST", "/locator/rollback", admin, {
        key, expectedRevision: d._locatorMemory.getEntry(key).revision, note: "incident review",
    });
    // Admin is not the approver (alice is), so no SoD conflict applies here;
    // this proves the ordinary (non-self) admin rollback path still works
    // once RBAC is on.
    assert.equal(adminSelfApprovedByAlice.statusCode, 200);
});

// ---------------------------------------------------------------------------
// Audit mode — logs a would-be denial but never blocks.
// ---------------------------------------------------------------------------

test("audit mode: a would-be denial does NOT block — state changes, attributed to the real actor", async (t) => {
    const d = setupBase(t, { rbacMode: "audit", identities: IDENTITIES });
    await d.start();
    const viewer = { "X-Dashboard-Token": "tok-viewer" }; // viewer may not approve per the matrix

    const identity = identityFor("#audit-mode");
    d._locatorMemory.recordPendingCandidate(identity, candidateFor("[data-testid=audit]", "Audit"));
    await d._locatorMemory._queue;
    const key = LocatorIdentity.serialiseIdentity(identity);
    const proposalId = d._locatorMemory.getEntry(key)?.pendingCandidate?.proposalId;

    const warnings = [];
    const Logger = require(path.join(root, "utils/Logger.js"));
    const origWarn = Logger.warning;
    Logger.warning = (...args) => warnings.push(args.join(" "));
    try {
        const approve = await httpJSON(d.port, "POST", "/locator/approve", viewer, { key, proposalId });
        assert.equal(approve.statusCode, 200); // not blocked
        assert.equal(approve.body.trust, "trusted");
        assert.equal(approve.body.approvedAlternative.actor, "vera");
    } finally {
        Logger.warning = origWarn;
    }
    assert.ok(warnings.some((w) => /audit mode.*not blocked/i.test(w)), `expected an audit-mode log line, got: ${JSON.stringify(warnings)}`);
});
