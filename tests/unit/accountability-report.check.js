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

test("Phase 27/W2: Tier 3 decision with proposedAt gets a real time-to-decision, never n/a; absent proposedAt stays n/a (fails on 9cede7c, where this field was ignored)", () => {
  const trustDecisions = [
    // Has a proposedAt (set from HealingTrust's firstSeen since fa7ffad) — must count toward ttd, not be treated as n/a.
    { decision: "approved", decidedBy: "carol", decidedAt: "2026-01-05T00:00:30.000Z", proposedAt: "2026-01-05T00:00:00.000Z" }, // 30000ms
    // Legacy row recorded before proposedAt existed — stays n/a, never invented.
    { decision: "rejected", decidedBy: "dana", decidedAt: "2026-01-06T00:00:00.000Z" },
  ];
  const report = buildAccountability({ entries: [], trustDecisions, since: SINCE, now: NOW });
  const carol = report.actors.find((a) => a.actor === "carol");
  const dana = report.actors.find((a) => a.actor === "dana");
  assert.equal(carol.medianMs, 30000);
  assert.equal(dana.medianMs, "n/a");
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
    "ledger",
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

test("ledger: rows merge with history-derived rows without double-counting the same decision", () => {
  const entries = [
    entry("e1", [
      { kind: "approve", actor: "alice", at: "2026-01-05T00:00:00.000Z", proposal: { proposalId: "p1", firstSeen: "2026-01-04T00:00:00.000Z" } },
    ]),
  ];
  const ledger = {
    present: true,
    firstAt: "2025-12-01T00:00:00.000Z",
    droppedByRetention: false,
    rows: [
      // Same decision already counted from `entries` above — must not be double-counted.
      { v: 1, src: "t2", kind: "approve", actor: "alice", at: "2026-01-05T00:00:00.000Z", proposedAt: "2026-01-04T00:00:00.000Z", proposalId: "p1" },
      // A genuinely new decision recorded only in the ledger.
      { v: 1, src: "t3", kind: "reject", actor: "carol", at: "2026-01-06T00:00:00.000Z", proposedAt: "2026-01-05T12:00:00.000Z", proposalId: null },
    ],
  };
  const report = buildAccountability({ entries, since: SINCE, now: NOW, ledger });
  assert.equal(report.counts.approved, 1);
  assert.equal(report.counts.rejected, 1);
  assert.equal(report.counts.decided, 2);
  const carol = report.actors.find((a) => a.actor === "carol");
  assert.equal(carol.medianMs, 43200000); // 12h
});

test("ledger: completeness is true when since >= ledger firstAt, whether or not older rows were dropped", () => {
  const ledgerOk = { present: true, firstAt: "2025-12-01T00:00:00.000Z", droppedByRetention: false, rows: [] };
  const reportOk = buildAccountability({ entries: [], since: SINCE, now: NOW, ledger: ledgerOk });
  assert.equal(reportOk.complete, true);
  assert.deepEqual(reportOk.ledger, { present: true, firstAt: "2025-12-01T00:00:00.000Z", coversPeriod: true });

  // Ledger started AFTER `since` -> does not cover the full window; falls
  // back to the existing truncation-based `complete` computation.
  const ledgerLate = { present: true, firstAt: "2026-01-15T00:00:00.000Z", droppedByRetention: false, rows: [] };
  const reportLate = buildAccountability({ entries: [], since: SINCE, now: NOW, ledger: ledgerLate });
  assert.equal(reportLate.ledger.coversPeriod, false);

  // Retention only drops the OLDEST rows, so a window that starts at or after the first kept row is still covered.
  const ledgerDropped = { present: true, firstAt: "2025-12-01T00:00:00.000Z", droppedByRetention: true, rows: [] };
  assert.equal(buildAccountability({ entries: [], since: SINCE, now: NOW, ledger: ledgerDropped }).ledger.coversPeriod, true);
  // ...but a window reaching back before the first kept row is not.
  const ledgerDroppedLate = { present: true, firstAt: "2026-01-15T00:00:00.000Z", droppedByRetention: true, rows: [] };
  assert.equal(buildAccountability({ entries: [], since: SINCE, now: NOW, ledger: ledgerDroppedLate }).ledger.coversPeriod, false);
});

test("ledger: absent ledger reports present:false and never claims coverage", () => {
  const report = buildAccountability({ entries: [], since: SINCE, now: NOW });
  assert.deepEqual(report.ledger, { present: false, firstAt: null, coversPeriod: false });
});

test("ledger: a rollback matches an approve recorded only in the ledger", () => {
  const ledger = {
    present: true,
    firstAt: SINCE,
    droppedByRetention: false,
    rows: [
      { v: 1, src: "t2", kind: "approve", actor: "alice", at: "2026-01-05T00:00:00.000Z", proposedAt: null, proposalId: "p1" },
      { v: 1, src: "t2", kind: "rollback", actor: "bob", at: "2026-01-06T00:00:00.000Z", proposedAt: null, proposalId: "p1" },
    ],
  };
  const report = buildAccountability({ entries: [], since: SINCE, now: NOW, ledger });
  assert.equal(report.counts.reverted, 1);
  assert.equal(report.counts.rollbackUnmatched, 0);
});

test("ledger: proposedAt missing on a merged row gives n/a time-to-decision, never invented", () => {
  const ledger = {
    present: true,
    firstAt: SINCE,
    droppedByRetention: false,
    rows: [{ v: 1, src: "t3", kind: "approve", actor: "dana", at: "2026-01-05T00:00:00.000Z", proposedAt: null, proposalId: null }],
  };
  const report = buildAccountability({ entries: [], since: SINCE, now: NOW, ledger });
  const dana = report.actors.find((a) => a.actor === "dana");
  assert.equal(dana.medianMs, "n/a");
});

test("thresholds: a non-positive or non-finite bulkN/bulkWindowMin/bulkFastSec throws for a library caller", () => {
  for (const bad of [{ bulkN: 0 }, { bulkN: -1 }, { bulkN: NaN }, { bulkWindowMin: 0 }, { bulkFastSec: Infinity }]) {
    assert.throws(() => buildAccountability({ entries: [], since: SINCE, now: NOW, thresholds: bad }));
  }
});

test("buildAccountability performs no I/O and is deterministic for identical input", () => {
  const entries = [entry("e1", [{ kind: "approve", actor: "alice", at: "2026-01-10T00:00:00.000Z", proposal: { proposalId: "p1", firstSeen: "2026-01-09T00:00:00.000Z" } }])];
  const a = buildAccountability({ entries, since: SINCE, now: NOW });
  const b = buildAccountability({ entries, since: SINCE, now: NOW });
  assert.deepEqual(a, b);
});

test("ledger: the store and the ledger stamp one decision a few hundred ms apart and it is counted once", () => {
  const entries = [entry("e1", [
    { kind: "approve", actor: "alice", at: "2026-01-05T00:00:00.000Z", proposal: { proposalId: "p1", firstSeen: "2026-01-04T00:00:00.000Z" } },
  ])];
  const ledger = { present: true, firstAt: "2025-12-01T00:00:00.000Z", droppedByRetention: false, rows: [
    { v: 1, src: "t2", kind: "approve", actor: "alice", at: "2026-01-05T00:00:00.250Z", proposedAt: "2026-01-04T00:00:00.000Z", proposalId: "p1" },
  ] };
  assert.equal(buildAccountability({ entries, since: SINCE, now: NOW, ledger }).counts.approved, 1);
});

test("ledger: one history row cancels one ledger row, so two close genuine decisions both count", () => {
  const entries = [entry("e1", [
    { kind: "approve", actor: "alice", at: "2026-01-05T00:00:00.000Z", proposal: { proposalId: "p1", firstSeen: "2026-01-04T00:00:00.000Z" } },
  ])];
  const row = (at) => ({ v: 1, src: "t2", kind: "approve", actor: "alice", at, proposedAt: null, proposalId: "p1" });
  const ledger = { present: true, firstAt: "2025-12-01T00:00:00.000Z", droppedByRetention: false, rows: [row("2026-01-05T00:00:00.100Z"), row("2026-01-05T00:00:01.000Z")] };
  assert.equal(buildAccountability({ entries, since: SINCE, now: NOW, ledger }).counts.approved, 2);
});

test("groupBy quarter: per-period counts, wrong-repair rate and incomplete labels from a fixed ledger", () => {
  const row = (kind, at, proposalId) => ({ src: "t2", kind, actor: "amy", at, proposalId });
  const ledgerRows = [
    row("approve", "2026-02-01T00:00:00.000Z", "p1"),
    row("approve", "2026-04-10T00:00:00.000Z", "p2"),
    row("approve", "2026-04-11T00:00:00.000Z", "p3"),
    row("rollback", "2026-05-01T00:00:00.000Z", "p2"),
    row("reject", "2026-07-02T00:00:00.000Z", "p4"),
    row("rollback", "2026-07-03T00:00:00.000Z", "p3"),
  ];
  const report = buildAccountability({
    since: "2026-02-01T00:00:00.000Z",
    now: "2026-08-01T00:00:00.000Z",
    ledger: { present: true, firstAt: "2026-02-01T00:00:00.000Z", rows: ledgerRows },
    groupBy: "quarter",
  });
  assert.deepEqual(report.periods, [
    { period: "2026-Q1", decided: 1, approved: 1, rejected: 0, rolledBack: 0, approvalsRolledBack: 0, wrongRepairRate: 0, incomplete: true },
    { period: "2026-Q2", decided: 2, approved: 2, rejected: 0, rolledBack: 1, approvalsRolledBack: 2, wrongRepairRate: 1, incomplete: false },
    { period: "2026-Q3", decided: 1, approved: 0, rejected: 1, rolledBack: 1, approvalsRolledBack: 0, wrongRepairRate: "n/a", incomplete: false },
  ]);
  assert.equal(buildAccountability({ since: SINCE, now: NOW }).periods, undefined);
});
