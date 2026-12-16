"use strict";

/**
 * src/core/locator/AccountabilityReport.js — pure core for the repair
 * accountability report (docs/plans/repair-accountability-report.md, #1).
 *
 * `buildAccountability` is intentionally I/O-free: no filesystem, no clock
 * read, no logging of actor/selector values. The caller (scripts/healing/
 * review.js) reads LocatorMemory/HealingTrust, resolves `now`, parses flags,
 * and does any printing or writing. That split is what makes this module
 * cheaply unit-testable against fixed inputs.
 *
 * Data sources (see plan section 1):
 *   - LocatorMemory.list() entries' `decisionHistory[]` rows:
 *     { kind: "approve"|"reject"|"rollback", actor, at,
 *       proposal: { proposalId, firstSeen, ... }, priorTrust }
 *   - HealingTrust.decisions[] rows: { decision: "approved"|"rejected",
 *     decidedBy, decidedAt } — no proposal time, so time-to-decision is
 *     always `"n/a"` for this source.
 *
 * Metric definitions are fixed here (plan section 1) so no other file needs
 * to redefine them:
 *   - decided = approve + reject rows in the window; pending is not counted.
 *   - reverted = a `rollback` row whose `proposal.proposalId` matches an
 *     earlier `approve` row's `proposal.proposalId` in the SAME entry's
 *     history; a rollback with no match is `rollback_unmatched`.
 *   - time-to-decision = `at - proposal.firstSeen`; `"n/a"` when firstSeen is
 *     missing, unparseable, or after `at` — never coerced to 0.
 *   - median/p90 use the nearest-rank method over every decided row that has
 *     a numeric time-to-decision.
 */

const HISTORY_MAX = 50;

// Resource bound (plan section 5, "resource use from a huge store"): once
// this many rows have been looked at across BOTH sources, every further row
// is counted as `skipped` without further work — caps total cost regardless
// of how large a hand-edited or adversarial store claims to be.
const ROW_CAP = 100000;

/**
 * Fenwick/binary-indexed tree over 1-indexed ranks, used below to get an
 * O(log m) sliding-window median/rank query instead of re-sorting the
 * window on every step (the O(n*k) cost that made the bulk-fast scan hang
 * on a large, tightly-clustered input).
 */
function makeFenwick(size) {
  const tree = new Array(size + 1).fill(0);
  let total = 0;
  let top = 1;
  while (top * 2 <= size) top *= 2;
  return {
    add(i, delta) {
      total += delta;
      for (; i <= size; i += i & -i) tree[i] += delta;
    },
    total() {
      return total;
    },
    /** Smallest value `v` (1-indexed rank) such that the prefix sum up to
     * `v` is >= k. Returns -1 if k is out of range (k < 1 or k > total). */
    findKth(k) {
      if (k < 1 || k > total) return -1;
      let pos = 0;
      let remaining = k;
      for (let step = top; step > 0; step >>= 1) {
        const next = pos + step;
        if (next <= size && tree[next] < remaining) {
          pos = next;
          remaining -= tree[pos];
        }
      }
      return pos + 1;
    },
  };
}

function parseTimeMs(value) {
  if (typeof value !== "string" || value.length === 0) return NaN;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? NaN : ms;
}

function toMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  return parseTimeMs(value);
}

function median(nums) {
  if (!nums.length) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Nearest-rank p90: the smallest value such that >=90% of samples are <= it. */
function p90(nums) {
  if (!nums.length) return null;
  const sorted = [...nums].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(0.9 * sorted.length) - 1);
  return sorted[idx];
}

function timeToDecisionMs(row, atMs) {
  const firstSeenMs = row && row.proposal ? parseTimeMs(row.proposal.firstSeen) : NaN;
  if (!Number.isFinite(firstSeenMs) || firstSeenMs > atMs) return null;
  return atMs - firstSeenMs;
}

function emptyActorStats() {
  return { decided: 0, approved: 0, rejected: 0, reverted: 0, ttd: [] };
}

function actorEntry(byActor, actor) {
  if (!byActor.has(actor)) byActor.set(actor, emptyActorStats());
  return byActor.get(actor);
}

/**
 * @param {Object} input
 * @param {Array<Object>} [input.entries] - `Object.values(LocatorMemory.list())`.
 * @param {Array<Object>} [input.trustDecisions] - `HealingTrust.decisions`.
 * @param {Date|string|number} input.since - inclusive window start.
 * @param {Date|string|number} input.now - exclusive window end.
 * @param {Object} [input.thresholds]
 * @param {number} [input.thresholds.bulkN=10]
 * @param {number} [input.thresholds.bulkWindowMin=60]
 * @param {number} [input.thresholds.bulkFastSec=15]
 * @returns {Object} report
 */
function buildAccountability({ entries = [], trustDecisions = [], since, now, thresholds = {} } = {}) {
  const sinceMs = toMs(since);
  const nowMs = toMs(now);
  const windowValid = Number.isFinite(sinceMs) && Number.isFinite(nowMs);
  const bulkN = Number.isFinite(thresholds.bulkN) ? thresholds.bulkN : 10;
  const bulkWindowMin = Number.isFinite(thresholds.bulkWindowMin) ? thresholds.bulkWindowMin : 60;
  const bulkFastSec = Number.isFinite(thresholds.bulkFastSec) ? thresholds.bulkFastSec : 15;
  const windowMs = bulkWindowMin * 60000;
  const fastThresholdMs = bulkFastSec * 1000;

  let approved = 0;
  let rejected = 0;
  let reverted = 0;
  let rollbackUnmatched = 0;
  let skipped = 0;
  let complete = true;
  const truncatedEntries = [];
  const decidedRows = []; // { actor, atMs, ttdMs: number|null }
  const byActor = new Map();

  const inWindow = (atMs) => windowValid && atMs >= sinceMs && atMs < nowMs;
  let rowBudget = ROW_CAP;

  for (const entry of Array.isArray(entries) ? entries : []) {
    const history = Array.isArray(entry && entry.decisionHistory) ? entry.decisionHistory : [];

    // AC-5: truncation is a property of the full bounded history, not of
    // the window-filtered rows — an evicted row could have fallen anywhere
    // before the oldest kept row, including inside [since, now).
    if (history.length >= HISTORY_MAX) {
      const oldestMs = parseTimeMs(history[0] && history[0].at);
      if (windowValid && Number.isFinite(oldestMs) && oldestMs > sinceMs) {
        complete = false;
        truncatedEntries.push(typeof entry.key === "string" ? entry.key : "(unknown)");
      }
    }

    // Build the full-history approve-id set first (not window-scoped): a
    // rollback inside the window can match an approve that happened before
    // the window started — plan section 1/AC-2 says "the same entry
    // history", not "the same window".
    const approvedIds = new Set();
    for (const row of history) {
      if (row && row.kind === "approve" && row.proposal && typeof row.proposal.proposalId === "string") {
        approvedIds.add(row.proposal.proposalId);
      }
    }

    for (const row of history) {
      if (rowBudget <= 0) {
        skipped++;
        continue;
      }
      rowBudget--;
      if (!row || typeof row !== "object") {
        skipped++;
        continue;
      }
      const atMs = parseTimeMs(row.at);
      if (!Number.isFinite(atMs)) {
        // Forged/unparseable timestamps are never coerced into the window —
        // they are only ever counted as skipped (plan section 5).
        skipped++;
        continue;
      }
      if (!inWindow(atMs)) continue;

      const actor = typeof row.actor === "string" ? row.actor : "(unknown)";
      if (row.kind === "approve") {
        approved++;
        const ttd = timeToDecisionMs(row, atMs);
        decidedRows.push({ actor, atMs, ttdMs: ttd });
        const stats = actorEntry(byActor, actor);
        stats.decided++;
        stats.approved++;
        if (typeof ttd === "number") stats.ttd.push(ttd);
      } else if (row.kind === "reject") {
        rejected++;
        const ttd = timeToDecisionMs(row, atMs);
        decidedRows.push({ actor, atMs, ttdMs: ttd });
        const stats = actorEntry(byActor, actor);
        stats.decided++;
        stats.rejected++;
        if (typeof ttd === "number") stats.ttd.push(ttd);
      } else if (row.kind === "rollback") {
        const pid = row.proposal && typeof row.proposal.proposalId === "string" ? row.proposal.proposalId : null;
        if (pid && approvedIds.has(pid)) {
          reverted++;
          actorEntry(byActor, actor).reverted++;
        } else {
          rollbackUnmatched++;
        }
      } else {
        skipped++;
      }
    }
  }

  for (const row of Array.isArray(trustDecisions) ? trustDecisions : []) {
    if (rowBudget <= 0) {
      skipped++;
      continue;
    }
    rowBudget--;
    if (!row || typeof row !== "object") {
      skipped++;
      continue;
    }
    const atMs = parseTimeMs(row.decidedAt);
    if (!Number.isFinite(atMs)) {
      skipped++;
      continue;
    }
    if (!inWindow(atMs)) continue;

    const actor = typeof row.decidedBy === "string" ? row.decidedBy : "(unknown)";
    // Tier 3 carries no proposal-time field at all, so time-to-decision is
    // always "n/a" for this source (plan section 1) — never invented.
    if (row.decision === "approved") {
      approved++;
      decidedRows.push({ actor, atMs, ttdMs: null });
      const stats = actorEntry(byActor, actor);
      stats.decided++;
      stats.approved++;
    } else if (row.decision === "rejected") {
      rejected++;
      decidedRows.push({ actor, atMs, ttdMs: null });
      const stats = actorEntry(byActor, actor);
      stats.decided++;
      stats.rejected++;
    } else {
      skipped++;
    }
  }

  const overallTtd = decidedRows.map((r) => r.ttdMs).filter((v) => typeof v === "number");
  const medianMs = overallTtd.length ? median(overallTtd) : "n/a";
  const p90Ms = overallTtd.length ? p90(overallTtd) : "n/a";

  const actors = [...byActor.entries()]
    .map(([actor, stats]) => ({
      actor,
      decided: stats.decided,
      approved: stats.approved,
      rejected: stats.rejected,
      reverted: stats.reverted,
      medianMs: stats.ttd.length ? median(stats.ttd) : "n/a",
      p90Ms: stats.ttd.length ? p90(stats.ttd) : "n/a",
    }))
    .sort((a, b) => a.actor.localeCompare(b.actor));

  // AC-6: rubber-stamp signal, warn only. Sliding window per actor, in
  // chronological order; fires only when the window holds >= bulkN decided
  // rows AND their median time-to-decision is strictly under the fast
  // threshold. Once a window fires, scanning resumes after it so one burst
  // cannot report as several overlapping warnings for the same rows.
  const bulkWarnings = [];
  const byActorSorted = new Map();
  for (const row of decidedRows) {
    if (!byActorSorted.has(row.actor)) byActorSorted.set(row.actor, []);
    byActorSorted.get(row.actor).push(row);
  }
  for (const [actor, rows] of byActorSorted) {
    rows.sort((a, b) => a.atMs - b.atMs);

    // Coordinate-compress this actor's finite time-to-decision values so a
    // Fenwick tree can answer "what's the k-th smallest value currently in
    // the window" in O(log m) instead of re-sorting/re-filtering the whole
    // window on every step — the O(n*k) cost that hung on a large,
    // tightly-clustered input (every row within one window).
    const finiteValues = [...new Set(rows.map((r) => r.ttdMs).filter((v) => typeof v === "number"))].sort((a, b) => a - b);
    const rankOf = new Map(finiteValues.map((v, idx) => [v, idx + 1]));
    const bit = makeFenwick(finiteValues.length);
    const addRow = (row) => {
      if (typeof row.ttdMs === "number") bit.add(rankOf.get(row.ttdMs), 1);
    };
    const removeRow = (row) => {
      if (typeof row.ttdMs === "number") bit.add(rankOf.get(row.ttdMs), -1);
    };

    // True two-pointer sliding window: `j` only ever moves forward across
    // the WHOLE scan (it is never reset back to `i`), so each row is added
    // to the window exactly once and removed exactly once — O(n log m)
    // total for this actor, not O(n^2).
    let i = 0;
    let j = 0;
    while (i < rows.length) {
      if (j < i) j = i;
      while (j < rows.length && rows[j].atMs - rows[i].atMs < windowMs) {
        addRow(rows[j]);
        j++;
      }
      const windowCount = j - i;
      if (windowCount >= bulkN) {
        const finiteCount = bit.total();
        const windowMedian = finiteCount > 0
          ? (finiteValues[bit.findKth(Math.floor((finiteCount + 1) / 2)) - 1] + finiteValues[bit.findKth(Math.floor(finiteCount / 2) + 1) - 1]) / 2
          : null;
        if (windowMedian !== null && windowMedian < fastThresholdMs) {
          bulkWarnings.push({
            actor,
            windowStart: new Date(rows[i].atMs).toISOString(),
            count: windowCount,
            medianMs: windowMedian,
          });
          // The whole matched window is consumed; drop it from the
          // structure and resume scanning right after it.
          while (i < j) {
            removeRow(rows[i]);
            i++;
          }
          continue;
        }
      }
      removeRow(rows[i]);
      i++;
    }
  }

  return {
    window: {
      since: windowValid ? new Date(sinceMs).toISOString() : null,
      now: windowValid ? new Date(nowMs).toISOString() : null,
    },
    complete,
    counts: {
      decided: approved + rejected,
      approved,
      rejected,
      reverted,
      rollbackUnmatched,
      skipped,
    },
    timeToDecision: { medianMs, p90Ms },
    actors,
    bulkWarnings,
    truncatedEntries,
    limits: { historyMaxRows: HISTORY_MAX },
  };
}

module.exports = { buildAccountability, HISTORY_MAX, ROW_CAP };
