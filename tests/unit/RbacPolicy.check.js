/**
 * RbacPolicy.check.js — unit tests for the pure RBAC matrix (issue #92).
 *
 * src/core/auth/RbacPolicy.js has no HTTP/storage dependency, so every case
 * below exercises `can()`/`evaluate()` directly: positive (allowed roles),
 * negative (deny-by-default for an unlisted pair), boundary (unknown role,
 * unknown action, missing role/action), and separation-of-duties (proposer
 * cannot approve own proposal; approver cannot roll back their own
 * approval unless admin + note).
 */

const assert = require("assert");
const RbacPolicy = require("../../src/core/auth/RbacPolicy");

let failures = 0;
function check(label, condition, detail) {
    if (condition) {
        console.log(`✅ ${label}`);
    } else {
        failures++;
        console.error(`❌ ${label}${detail ? `: ${detail}` : ""}`);
    }
}

// --- Positive cases -------------------------------------------------------

check("approver may healing.approve", RbacPolicy.can("approver", "healing.approve") === true);
check("approver may locator.rollback", RbacPolicy.can("approver", "locator.rollback") === true);
check("reviewer may healing.reject", RbacPolicy.can("reviewer", "healing.reject") === true);
check("admin may locator.legacy.delete", RbacPolicy.can("admin", "locator.legacy.delete") === true);
check(
    "evaluate() allows approver to approve with no SoD conflict",
    RbacPolicy.evaluate({ role: "approver", action: "healing.approve", actorId: "alice", context: {} }).allow === true
);

// --- Negative cases (deny-by-default) --------------------------------------

check("viewer may not healing.approve", RbacPolicy.can("viewer", "healing.approve") === false);
check("reviewer may not locator.legacy.delete", RbacPolicy.can("reviewer", "locator.legacy.delete") === false);
check("approver may not locator.legacy.delete", RbacPolicy.can("approver", "locator.legacy.delete") === false);
check(
    "evaluate() denies reviewer trying healing.approve, with a reason",
    (() => {
        const d = RbacPolicy.evaluate({ role: "reviewer", action: "healing.approve", actorId: "bob" });
        return d.allow === false && typeof d.reason === "string" && d.reason.length > 0;
    })()
);

// --- Boundary cases: unknown role / unknown action / missing role ---------

check("unknown role string is denied", RbacPolicy.can("superuser", "healing.approve") === false);
check("empty string role is denied", RbacPolicy.can("", "healing.approve") === false);
check("undefined role is denied", RbacPolicy.can(undefined, "healing.approve") === false);
check("null role is denied", RbacPolicy.can(null, "healing.approve") === false);
check("unknown action is denied even for admin", RbacPolicy.can("admin", "nuke.everything") === false);
check("isKnownRole rejects a role-string-injection style value", RbacPolicy.isKnownRole("admin; drop") === false);
check(
    "evaluate() with unknown role reports an explicit reason, not a silent allow",
    RbacPolicy.evaluate({ role: "superuser", action: "healing.approve", actorId: "x" }).allow === false
);
check(
    "evaluate() with missing action is denied",
    RbacPolicy.evaluate({ role: "admin", action: undefined, actorId: "x" }).allow === false
);

// --- Separation of duties ---------------------------------------------------

check(
    "RBAC-SOD-01: proposer cannot approve their own proposal, even as approver",
    RbacPolicy.evaluate({
        role: "approver", action: "healing.approve", actorId: "alice",
        context: { proposedBy: "alice" },
    }).allow === false
);
check(
    "SoD does not block a different actor approving",
    RbacPolicy.evaluate({
        role: "approver", action: "healing.approve", actorId: "carol",
        context: { proposedBy: "alice" },
    }).allow === true
);
check(
    "RBAC-SOD-02: approver cannot roll back their own approval",
    RbacPolicy.evaluate({
        role: "approver", action: "locator.rollback", actorId: "alice",
        context: { approvedBy: "alice" },
    }).allow === false
);
check(
    "RBAC-SOD-02 boundary: admin rolling back their own approval is still denied without a note",
    RbacPolicy.evaluate({
        role: "admin", action: "locator.rollback", actorId: "alice",
        context: { approvedBy: "alice" },
    }).allow === false
);
check(
    "admin rolling back their own approval is allowed WITH a recorded note",
    RbacPolicy.evaluate({
        role: "admin", action: "locator.rollback", actorId: "alice",
        context: { approvedBy: "alice", note: "two-person-equivalent override: on-call incident #42" },
    }).allow === true
);
check(
    "an approver (non-admin) with a note still cannot roll back their own approval",
    RbacPolicy.evaluate({
        role: "approver", action: "locator.rollback", actorId: "alice",
        context: { approvedBy: "alice", note: "please let me" },
    }).allow === false
);
check(
    "a different actor rolling back is unaffected by SoD",
    RbacPolicy.evaluate({
        role: "approver", action: "locator.rollback", actorId: "dave",
        context: { approvedBy: "alice" },
    }).allow === true
);

// --- Never throws on malformed input ---------------------------------------

check("evaluate() with a non-object context does not throw", (() => {
    try {
        const d = RbacPolicy.evaluate({ role: "admin", action: "healing.approve", actorId: "x", context: "not-an-object" });
        return d.allow === true;
    } catch (_) {
        return false;
    }
})());
check("evaluate() with no arguments does not throw and denies", (() => {
    try {
        return RbacPolicy.evaluate().allow === false;
    } catch (_) {
        return false;
    }
})());

assert.ok(Array.isArray(RbacPolicy.ROLES) && RbacPolicy.ROLES.length === 4, "ROLES should list exactly 4 roles");
assert.ok(Array.isArray(RbacPolicy.ACTIONS) && RbacPolicy.ACTIONS.length > 0, "ACTIONS should be non-empty");

if (failures > 0) {
    console.error(`\n❌ RbacPolicy: ${failures} case(s) failed`);
    process.exitCode = 1;
} else {
    console.log("\n✅ RbacPolicy: all cases passed");
}
