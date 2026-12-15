/**
 * RbacPolicy — pure deny-by-default role/action matrix for the Falcon
 * dashboard's review actions (issue #92, see
 * docs/architecture/rbac-actor-attribution-design.md).
 *
 * This module has no side effects and no dependency on Dashboard, Express,
 * or any storage layer: it is a pure function of (role, action, context) so
 * it can be unit-tested directly and reused anywhere a decision needs to be
 * checked (including tests that never touch an HTTP server).
 *
 * Deny-by-default: any (role, action) pair not explicitly listed is denied.
 * An unknown role, an unknown action, or a missing role is always denied —
 * never "allow" by omission.
 */

"use strict";

const ROLES = Object.freeze(["viewer", "reviewer", "approver", "admin"]);

// Mirrors the matrix in docs/architecture/rbac-actor-attribution-design.md
// section 3. Read-only actions (list/history/entries) are intentionally not
// modeled here: every role that can authenticate may read; this matrix only
// governs the state-changing "review" actions wired into Dashboard routes.
const ROLE_ACTIONS = Object.freeze({
    viewer: Object.freeze(new Set([])),
    reviewer: Object.freeze(new Set([
        "healing.reject",
        "locator.reject",
        "flakiness.quarantine",
        "flakiness.unquarantine",
    ])),
    approver: Object.freeze(new Set([
        "healing.approve",
        "healing.reject",
        "locator.approve",
        "locator.reject",
        "locator.rollback",
        "flakiness.quarantine",
        "flakiness.unquarantine",
    ])),
    admin: Object.freeze(new Set([
        "healing.approve",
        "healing.reject",
        "locator.approve",
        "locator.reject",
        "locator.rollback",
        "locator.legacy.delete",
        "flakiness.quarantine",
        "flakiness.unquarantine",
    ])),
});

const ACTIONS = Object.freeze([
    "healing.approve", "healing.reject",
    "locator.approve", "locator.reject", "locator.rollback", "locator.legacy.delete",
    "flakiness.quarantine", "flakiness.unquarantine",
]);

/** True if `role` is one of the known, modeled roles. */
function isKnownRole(role) {
    return typeof role === "string" && Object.prototype.hasOwnProperty.call(ROLE_ACTIONS, role);
}

/**
 * Base matrix lookup only (no separation-of-duties). Deny-by-default:
 * unknown role, unknown action, or no entry in the set => false.
 */
function can(role, action) {
    if (typeof action !== "string" || !action) return false;
    if (!isKnownRole(role)) return false;
    return ROLE_ACTIONS[role].has(action);
}

/**
 * Full decision including separation-of-duties. `context` carries whatever
 * the caller already knows about the action being reviewed:
 *   - `proposedBy`: the identity that produced the proposal under review
 *     (when known) — an approver may not approve their own proposal.
 *   - `approvedBy`: the identity that previously approved the entry a
 *     `locator.rollback` would revert — an approver may not roll back their
 *     own approval, unless `role === "admin"` AND a non-empty `note` is
 *     supplied (recorded two-person-equivalent override).
 *   - `note`: free-text justification, only meaningful for the admin
 *     rollback-own-approval override above.
 *
 * Returns `{ allow: boolean, reason: string|null }`. Never throws — any
 * malformed input is treated as deny.
 */
function evaluate({ role, action, actorId, context = {} } = {}) {
    if (typeof action !== "string" || !action) {
        return { allow: false, reason: "unknown action" };
    }
    if (!isKnownRole(role)) {
        return { allow: false, reason: `unknown or missing role "${role}"` };
    }
    if (!can(role, action)) {
        return { allow: false, reason: `role "${role}" may not perform "${action}"` };
    }
    const ctx = context && typeof context === "object" ? context : {};

    // Separation of duties: the proposer of a change cannot also approve it.
    if (typeof ctx.proposedBy === "string" && ctx.proposedBy.length > 0
        && typeof actorId === "string" && ctx.proposedBy === actorId) {
        return { allow: false, reason: "separation of duties: proposer may not approve their own proposal" };
    }

    // Separation of duties: an approver cannot roll back their own approval,
    // unless an admin supplies a recorded note (two-person-equivalent
    // override, logged at the caller).
    if (action === "locator.rollback"
        && typeof ctx.approvedBy === "string" && ctx.approvedBy.length > 0
        && typeof actorId === "string" && ctx.approvedBy === actorId) {
        const adminOverride = role === "admin" && typeof ctx.note === "string" && ctx.note.trim().length > 0;
        if (!adminOverride) {
            return { allow: false, reason: "separation of duties: approver may not roll back their own approval" };
        }
    }

    return { allow: true, reason: null };
}

module.exports = { ROLES, ACTIONS, isKnownRole, can, evaluate };
