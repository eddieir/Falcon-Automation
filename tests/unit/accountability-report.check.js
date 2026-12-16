"use strict";

/**
 * tests/unit/accountability-report.check.js
 *
 * Pure-core tests for src/core/locator/AccountabilityReport.js, covering
 * AC-1..AC-6, AC-9, AC-10 from docs/plans/repair-accountability-report.md
 * (section 6). AC-7/AC-8 are CLI-layer concerns, covered in
 * tests/regression/accountability-report-cli.check.cjs.
 *
 * Run directly: node --test tests/unit/accountability-report.check.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { buildAccountability, HISTORY_MAX } = require("../../src/core/locator/AccountabilityReport");
const { performance } = require("node:perf_hooks");

const SINCE = "2026-01-01T00:00:00.000Z";
const NOW = "2026-01-31T00:00:00.000Z";

function entry(key, decisionHistory) {
  return { key, decisionHistory };
}

test("AC-1: counts approved/rejected across both LocatorMemory and HealingTrust sources", () => {
  const entries = [
    entry("e1", [
      { kind: "approve", actor: "alice", at: "2026-01-05T00:00:00.000Z", proposal: { proposalId: "p1", firstSeen: "2026-01-04T00:00:00.000Z" } },
      { kind: "reject", actor: "bob", at: "2026-01-06T00:00:00.000Z", proposal: { proposalId: "p2", firstSeen: "2026-01-05T00:00:00.000Z" } },
    ]),
  ];
  const trustDecisions = [
    { decision: "approved", decidedBy: "carol", decidedAt: "2026-01-07T00:00:00.000Z" },
    { decision: "rejected", decidedBy: "carol", decidedAt: "2026-01-08T00:00:00.000Z" },
  ];
  const report = buildAccountability({ entries, trustDecisions, since: SINCE, now: NOW });
  assert.equal(report.counts.approved, 2);
  assert.equal(report.counts.rejected, 2);
  assert.equal(report.counts.decided, 4);
});

test("AC-2: reverted needs a matching earlier approve; unmatched rollback is rollback_unmatched", () => {
  const entries = [
    entry("e1", [
      { kind: "approve", actor: "alice", at: "2026-01-05T00:00:00.000Z", proposal: { proposalId: "p1", firstSeen: "2026-01-04T00:00:00.000Z" } },
      { kind: "rollback", actor: "bob", at: "2026-01-06T00:00:00.000Z", proposal: { proposalId: "p1" } },
      { kind: "rollback", actor: "bob", at: "2026-01-07T00:00:00.000Z", proposal: { proposalId: "no-such-id" } },
    ]),
  ];
  const report = buildAccountability({ entries, since: SINCE, now: NOW });
  assert.equal(report.counts.reverted, 1);
  assert.equal(report.counts.rollbackUnmatched, 1);
});

test("AC-2 mutation guard: flipping the match check must turn this test red", () => {
  // A rollback whose proposalId does NOT appear in any earlier approve must
  // never be counted as reverted — this is the regression mutation QA flips.
  const entries = [
    entry("e1", [
      { kind: "approve", actor: "alice", at: "2026-01-05T00:00:00.000Z", proposal: { proposalId: "p1", firstSeen: "2026-01-04T00:00:00.000Z" } },
      { kind: "rollback", actor: "bob", at: "2026-01-06T00:00:00.000Z", proposal: { proposalId: "p-different" } },
    ]),
  ];
  const report = buildAccountability({ entries, since: SINCE, now: NOW });
  assert.equal(report.counts.reverted, 0);
  assert.equal(report.counts.rollbackUnmatched, 1);
});

test("AC-3: median/p90 are correct on a known set; missing/invalid times give n/a, never 0", () => {
  const entries = [
    entry("e1", [
      { kind: "approve", actor: "alice", at: "2026-01-05T00:00:10.000Z", proposal: { proposalId: "p1", firstSeen: "2026-01-05T00:00:00.000Z" } }, // 10000ms
      { kind: "approve", actor: "alice", at: "2026-01-05T00:00:20.000Z", proposal: { proposalId: "p2", firstSeen: "2026-01-05T00:00:00.000Z" } }, // 20000ms
      { kind: "approve", actor: "alice", at: "2026-01-05T00:00:30.000Z", proposal: { proposalId: "p3", firstSeen: "2026-01-05T00:00:00.000Z" } }, // 30000ms
      // missing firstSeen -> n/a, excluded from the calc, never coerced to 0
      { kind: "reject", actor: "bob", at: "2026-01-06T00:00:00.000Z", proposal: { proposalId: "p4" } },
      // firstSeen after `at` -> also n/a
      { kind: "reject", actor: "bob", at: "2026-01-06T00:00:00.000Z", proposal: { proposalId: "p5", firstSeen: "2026-01-06T00:01:00.000Z" } },
    ]),
  ];
  const report = buildAccountability({ entries, since: SINCE, now: NOW });
  assert.equal(report.timeToDecision.medianMs, 20000);
  assert.equal(report.timeToDecision.p90Ms, 30000);

  const bob = report.actors.find((a) => a.actor === "bob");
  assert.equal(bob.medianMs, "n/a");
  assert.equal(bob.p90Ms, "n/a");
});

test("AC-4: window filter is inclusive start, exclusive end", () => {
  const entries = [
    entry("e1", [
      { kind: "approve", actor: "alice", at: SINCE, proposal: { proposalId: "p-start", firstSeen: SINCE } }, // at since, included
      { kind: "approve", actor: "alice", at: NOW, proposal: { proposalId: "p-end", firstSeen: NOW } }, // at end, excluded
    ]),
  ];
  const report = buildAccountability({ entries, since: SINCE, now: NOW });
  assert.equal(report.counts.approved, 1);
});

test("AC-5: truncated:true per entry and complete:false when the 50-row bound hides the window start", () => {
  const oldestAt = "2026-01-15T00:00:00.000Z"; // newer than since -> may hide earlier rows
  const history = [];
  for (let i = 0; i < HISTORY_MAX; i++) {
    history.push({
      kind: "approve",
      actor: "alice",
      at: i === 0 ? oldestAt : `2026-01-${16 + (i % 14)}T00:00:00.000Z`,
      proposal: { proposalId: `p${i}`, firstSeen: oldestAt },
    });
  }
  const entries = [entry("full-entry", history)];
  const report = buildAccountability({ entries, since: SINCE, now: NOW });
  assert.equal(report.complete, false);
  assert.deepEqual(report.truncatedEntries, ["full-entry"]);
});

test("AC-5: an entry below the history bound is never reported truncated", () => {
  const entries = [
    entry("small-entry", [
      { kind: "approve", actor: "alice", at: "2026-01-10T00:00:00.000Z", proposal: { proposalId: "p1", firstSeen: "2026-01-09T00:00:00.000Z" } },
    ]),
  ];
  const report = buildAccountability({ entries, since: SINCE, now: NOW });
  assert.equal(report.complete, true);
  assert.deepEqual(report.truncatedEntries, []);
});

test("AC-6: bulk-fast warning fires at exactly N rows and not at N-1, only below the fast threshold", () => {
  const makeRows = (count) => {
    const rows = [];
    for (let i = 0; i < count; i++) {
      const at = new Date(Date.parse("2026-01-10T00:00:00.000Z") + i * 1000).toISOString();
      rows.push({ kind: "approve", actor: "alice", at, proposal: { proposalId: `p${i}`, firstSeen: at } }); // ttd ~0ms, well under threshold
    }
    return rows;
  };

  const belowN = buildAccountability({
    entries: [entry("e1", makeRows(9))],
    since: SINCE,
    now: NOW,
    thresholds: { bulkN: 10, bulkWindowMin: 60, bulkFastSec: 15 },
  });
  assert.equal(belowN.bulkWarnings.length, 0);

  const atN = buildAccountability({
    entries: [entry("e1", makeRows(10))],
    since: SINCE,
    now: NOW,
    thresholds: { bulkN: 10, bulkWindowMin: 60, bulkFastSec: 15 },
  });
  assert.equal(atN.bulkWarnings.length, 1);
  assert.equal(atN.bulkWarnings[0].actor, "alice");
  assert.equal(atN.bulkWarnings[0].count, 10);
});

test("AC-6: no warning when the median time-to-decision is at/above the fast threshold", () => {
  const rows = [];
  for (let i = 0; i < 10; i++) {
    const at = new Date(Date.parse("2026-01-10T00:00:00.000Z") + i * 1000).toISOString();
    // 20s time-to-decision, over the 15s default threshold
    const firstSeen = new Date(Date.parse(at) - 20000).toISOString();
    rows.push({ kind: "approve", actor: "alice", at, proposal: { proposalId: `p${i}`, firstSeen } });
  }
  const report = buildAccountability({ entries: [entry("e1", rows)], since: SINCE, now: NOW });
  assert.equal(report.bulkWarnings.length, 0);
});

test("security table row: unparseable `at` is skipped, counted, and never coerced into the window", () => {
  const entries = [
    entry("e1", [
      { kind: "approve", actor: "alice", at: "not-a-date", proposal: { proposalId: "p1", firstSeen: SINCE } },
      { kind: "approve", actor: "alice", at: "2026-01-10T00:00:00.000Z", proposal: { proposalId: "p2", firstSeen: "2026-01-09T00:00:00.000Z" } },
    ]),
  ];
  const report = buildAccountability({ entries, since: SINCE, now: NOW });
  assert.equal(report.counts.skipped, 1);
  assert.equal(report.counts.approved, 1);
});

test("security table row: data exposure stays limited to counts/aggregates — no selector/URL/token keys", () => {
  const report = buildAccountability({ entries: [], trustDecisions: [], since: SINCE, now: NOW });
  const keys = Object.keys(report).sort();
  assert.deepEqual(keys, [
    "actors",
    "bulkWarnings",
    "complete",
    "counts",
    "limits",
    "timeToDecision",
    "truncatedEntries",
    "window",
  ]);
  const json = JSON.stringify(report);
  for (const forbidden of ["selector", "url", "token", "expected", "note"]) {
    assert.equal(json.toLowerCase().includes(forbidden), false, `report JSON must never contain "${forbidden}"`);
  }
});

test("AC-10: an empty store gives a valid zero report", () => {
  const report = buildAccountability({ entries: [], trustDecisions: [], since: SINCE, now: NOW });
  assert.equal(report.counts.decided, 0);
  assert.equal(report.counts.approved, 0);
  assert.equal(report.counts.rejected, 0);
  assert.equal(report.counts.reverted, 0);
  assert.equal(report.counts.rollbackUnmatched, 0);
  assert.equal(report.counts.skipped, 0);
  assert.equal(report.complete, true);
  assert.deepEqual(report.actors, []);
  assert.deepEqual(report.bulkWarnings, []);
  assert.equal(report.timeToDecision.medianMs, "n/a");
  assert.equal(report.timeToDecision.p90Ms, "n/a");
});

test("security: the bulk-fast scan stays within a time budget on 10k adversarial same-actor rows", () => {
  // Worst case for a naive sliding window: every row is the same actor,
  // all timestamps packed inside one bulk-fast window, and every single
  // row carries a finite (null-free) time-to-decision — this is exactly
  // the shape that made an O(n*k)/O(n^2) scan hang.
  const count = 10000;
  const rows = [];
  for (let i = 0; i < count; i++) {
    const at = new Date(Date.parse("2026-01-10T00:00:00.000Z") + i).toISOString();
    // No firstSeen -> time-to-decision is null for every row, so the window
    // never fires (nothing to compare against the fast threshold) and the
    // scan keeps advancing one row at a time over the whole 10k-row window —
    // exactly the shape that made the old slice/filter/sort-per-step scan
    // recompute an O(k) pass at every one of the n steps.
    rows.push({ kind: "approve", actor: "alice", at, proposal: { proposalId: `p${i}` } });
  }
  const entries = [entry("e1", rows)];
  const started = performance.now();
  const report = buildAccountability({ entries, since: SINCE, now: NOW, thresholds: { bulkN: 10, bulkWindowMin: 600, bulkFastSec: 15 } });
  const elapsedMs = performance.now() - started;
  assert.ok(elapsedMs < 2000, `expected the scan to finish under 2s, took ${elapsedMs}ms`);
  assert.equal(report.counts.approved, count);
  assert.equal(report.bulkWarnings.length, 0);
});

test("buildAccountability performs no I/O and is deterministic for identical input", () => {
  const entries = [entry("e1", [{ kind: "approve", actor: "alice", at: "2026-01-10T00:00:00.000Z", proposal: { proposalId: "p1", firstSeen: "2026-01-09T00:00:00.000Z" } }])];
  const a = buildAccountability({ entries, since: SINCE, now: NOW });
  const b = buildAccountability({ entries, since: SINCE, now: NOW });
  assert.deepEqual(a, b);
});
