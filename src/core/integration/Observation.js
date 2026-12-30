"use strict";

/**
 * Observation — pure, read-only projection of "what the locator memory says
 * about this failure", for display only. No fs, no page, no provider
 * transport: `project(failure, snapshot)` is a plain function of its two
 * arguments and nothing else, so it can never dispatch a provider call,
 * write state, or re-enter the action/retry loop (D3).
 *
 * `failure` is a plain descriptor; the only field read here is
 * `identityKey` — the canonical LocatorIdentity key (see
 * `LocatorIdentity.serialiseIdentity`) for the element that failed. The
 * caller (Reporter) is expected to leave this `null`/absent whenever it
 * cannot honestly reconstruct that key (Reporter has no page access, so in
 * its normal passive flow it usually cannot) — this module never guesses a
 * key from a selector string or title, because a guessed key could silently
 * match the wrong entry and show a misleading "approved" replacement.
 *
 * `snapshot` is `{entries: Map}` from ReviewCli.loadProposalsReadOnly, or
 * `null`. This module never touches disk itself.
 */

// "unavailable" is produced by Reporter (not this module) when the store
// itself could not be read; listed here because it is part of the same
// proposal-state vocabulary shown to a user.
const STATES = Object.freeze(["approved", "pending", "stale", "refused", "none", "unavailable"]);

const NONE = Object.freeze({ state: "none", key: null, proposedSelector: null, revision: null, source: "memory" });

function _isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function _revisionOf(entry) {
  return typeof entry.revision === "string" ? entry.revision : null;
}

/**
 * @param {{identityKey?: string|null}} failure
 * @param {{entries: Map<string, object>}|null} snapshot validated read-only load
 * @param {(seenAt: string) => boolean} [isExpired] pending-proposal expiry
 */
function project(failure, snapshot, isExpired = () => false) {
  const key = failure && typeof failure.identityKey === "string" && failure.identityKey.length > 0 ? failure.identityKey : null;
  if (!key) return { ...NONE };
  const entry = snapshot && snapshot.entries instanceof Map ? snapshot.entries.get(key) : undefined;
  if (!_isPlainObject(entry)) return { ...NONE, key };

  const result = (state, proposedSelector = null) => ({ state, key, proposedSelector, revision: _revisionOf(entry), source: "memory" });
  if (entry.trust === "revoked") return result("refused");
  // Mirrors LocatorMemory#getTrusted: an approved alternative is only live
  // evidence when trust === "trusted" (not e.g. "unproven") — see
  // LocatorMemory.js's `if (!entry || entry.trust !== "trusted") return null;`.
  if (entry.trust === "trusted" && typeof entry.approvedAlternative?.selector === "string") return result("approved", entry.approvedAlternative.selector);
  if (typeof entry.pendingCandidate?.selector === "string") {
    return isExpired(entry.pendingCandidate.firstSeen) ? result("stale") : result("pending", entry.pendingCandidate.selector);
  }
  return { ...NONE, key };
}

module.exports = { project, STATES };
