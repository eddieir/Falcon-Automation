"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const ReviewLedger = require("../../src/core/locator/ReviewLedger");
// FALCON_TEST_REVIEW_LEDGER_PATH is honoured only under an explicit test mode.
process.env.FALCON_TEST_MODE = "1";

let n = 0;
function test(name, fn) { fn(); n++; process.stdout.write(`ok - ${name}\n`); }

function withLedger(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-ledger-"));
  const file = path.join(dir, "ledger.jsonl");
  const old = process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
  process.env.FALCON_TEST_REVIEW_LEDGER_PATH = file;
  ReviewLedger.__resetWarnOnceForTests();
  try {
    fn(file, dir);
  } finally {
    if (old === undefined) delete process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
    else process.env.FALCON_TEST_REVIEW_LEDGER_PATH = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("a ledger row has only the allowed keys", () => {
  withLedger((file) => {
    const ok = ReviewLedger.append({
      src: "t2", kind: "approve", actor: "alice", at: new Date().toISOString(),
      proposedAt: new Date().toISOString(), proposalId: "p1",
      selector: "#leak", note: "secret", token: "sk-leak",
    });
    assert.strictEqual(ok, true);
    const { rows } = ReviewLedger.readRows(file);
    assert.strictEqual(rows.length, 1);
    assert.deepStrictEqual(Object.keys(rows[0]).sort(), ["actor", "at", "kind", "proposalId", "proposedAt", "src", "v"].sort());
    assert.strictEqual(rows[0].selector, undefined);
    assert.strictEqual(rows[0].note, undefined);
    assert.strictEqual(rows[0].token, undefined);
  });
});

test("append failure (invalid shape) returns false and does not throw", () => {
  withLedger(() => {
    const ok = ReviewLedger.append({ src: "bogus", kind: "approve", actor: "a", at: new Date().toISOString() });
    assert.strictEqual(ok, false);
  });
});

test("a symlinked ledger target is refused", () => {
  withLedger((file, dir) => {
    const real = path.join(dir, "real.jsonl");
    fs.writeFileSync(real, "");
    fs.symlinkSync(real, file);
    const ok = ReviewLedger.append({ src: "t2", kind: "approve", actor: "a", at: new Date().toISOString() });
    assert.strictEqual(ok, false);
    assert.strictEqual(fs.readFileSync(real, "utf8"), "");
  });
});

test("retention excludes stale rows and reports droppedByRetention + firstAt", () => {
  withLedger((file) => {
    const oldRow = { v: 1, src: "t2", kind: "approve", actor: "a", at: new Date(Date.now() - 500 * 86400000).toISOString(), proposedAt: null, proposalId: null };
    const freshRow = { v: 1, src: "t2", kind: "reject", actor: "b", at: new Date().toISOString(), proposedAt: null, proposalId: null };
    fs.writeFileSync(file, `${JSON.stringify(oldRow)}\n${JSON.stringify(freshRow)}\n`);
    const { rows, firstAt, droppedByRetention } = ReviewLedger.readRows(file);
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(droppedByRetention, true);
    assert.strictEqual(firstAt, freshRow.at);
  });
});

test("malformed lines are skipped, valid lines still read", () => {
  withLedger((file) => {
    const good = { v: 1, src: "t3", kind: "rollback", actor: "a", at: new Date().toISOString(), proposedAt: null, proposalId: null };
    fs.writeFileSync(file, `not json\n${JSON.stringify(good)}\n{"v":1,"src":"t2"}\n`);
    const { rows } = ReviewLedger.readRows(file);
    assert.strictEqual(rows.length, 1);
    assert.deepStrictEqual(rows[0], good);
  });
});

test("a missing file reads as empty, never throws", () => {
  withLedger((file) => {
    const { rows, firstAt, droppedByRetention } = ReviewLedger.readRows(file);
    assert.deepStrictEqual(rows, []);
    assert.strictEqual(firstAt, null);
    assert.strictEqual(droppedByRetention, false);
  });
});

test("60 decisions on one locator survive the old 50-row history bound as 60 ledger rows", () => {
  withLedger((file) => {
    for (let i = 0; i < 60; i++) {
      assert.strictEqual(ReviewLedger.append({
        src: "t2", kind: "approve", actor: "alice", at: new Date().toISOString(),
        proposedAt: null, proposalId: "same-proposal",
      }), true);
    }
    const { rows } = ReviewLedger.readRows(file);
    assert.strictEqual(rows.length, 60);
  });
});

function captureWarnings(fn) {
  const original = console.warn;
  const warnings = [];
  console.warn = (msg) => warnings.push(msg);
  try {
    fn();
  } finally {
    console.warn = original;
  }
  return warnings;
}

test("a first-ever-use (absent) ledger reads empty quietly — no warning", () => {
  withLedger((file) => {
    const warnings = captureWarnings(() => {
      const { rows } = ReviewLedger.readRows(file);
      assert.deepStrictEqual(rows, []);
    });
    assert.deepStrictEqual(warnings, [], "absent file must stay quiet, never warn");
  });
});

test("an unreadable ledger path (ENOTDIR) warns and reads empty, not as a clean ledger", () => {
  withLedger((file, dir) => {
    // Make a path component a regular file instead of a directory, so lstat fails ENOTDIR (not ENOENT).
    const blocker = path.join(dir, "blocker");
    fs.writeFileSync(blocker, "x");
    const unreadable = path.join(blocker, "ledger.jsonl");
    const warnings = captureWarnings(() => {
      const { rows } = ReviewLedger.readRows(unreadable);
      assert.deepStrictEqual(rows, []);
    });
    assert.ok(warnings.some((w) => /unavailable, not empty/.test(w)), "must warn once, redacted");
    assert.ok(!warnings.some((w) => w.includes(unreadable)), "warning must not name the path");
  });
});

test("a symlinked ledger path warns and reads empty without following the link target", () => {
  withLedger((file, dir) => {
    const real = path.join(dir, "real.jsonl");
    const secretRow = JSON.stringify({ v: 1, src: "t2", kind: "approve", actor: "secret-actor", at: new Date().toISOString(), proposedAt: null, proposalId: null });
    fs.writeFileSync(real, secretRow + "\n");
    fs.symlinkSync(real, file);
    const warnings = captureWarnings(() => {
      const { rows } = ReviewLedger.readRows(file);
      assert.deepStrictEqual(rows, [], "the symlink target's rows must never be read");
    });
    assert.ok(warnings.some((w) => /not a regular file/.test(w)), "must warn once, redacted");
    assert.ok(!warnings.some((w) => w.includes("secret-actor")), "warning must not leak target content");
  });
});

test("a present-but-malformed ledger file warns and reads empty, never a synthetic row", () => {
  withLedger((file) => {
    fs.writeFileSync(file, "this is not jsonl at all\nneither is this\n");
    const warnings = captureWarnings(() => {
      const { rows, firstAt, droppedByRetention } = ReviewLedger.readRows(file);
      assert.deepStrictEqual(rows, []);
      assert.strictEqual(firstAt, null);
      assert.strictEqual(droppedByRetention, false);
    });
    assert.ok(warnings.some((w) => /malformed content/.test(w)), "must warn once, redacted");
  });
});

test("valid rows plus one garbled line still warn, even though some rows are valid", () => {
  withLedger((file) => {
    ReviewLedger.__resetWarnOnceForTests();
    const good = { v: 1, src: "t2", kind: "approve", actor: "a", at: new Date().toISOString(), proposedAt: null, proposalId: null };
    fs.writeFileSync(file, `${JSON.stringify(good)}\nnot json at all {{{\n`);
    const warnings = captureWarnings(() => {
      const { rows } = ReviewLedger.readRows(file);
      assert.strictEqual(rows.length, 1, "the valid row is still returned");
    });
    assert.ok(warnings.some((w) => /malformed content/.test(w)), "must warn once for the rejected line, even with a valid row present");
  });
});

test("valid rows plus a truncated (schema-invalid) line still warn", () => {
  withLedger((file) => {
    ReviewLedger.__resetWarnOnceForTests();
    const good = { v: 1, src: "t2", kind: "approve", actor: "a", at: new Date().toISOString(), proposedAt: null, proposalId: null };
    // Valid JSON, but missing required fields — fails _validRow, not JSON.parse.
    fs.writeFileSync(file, `${JSON.stringify(good)}\n{"v":1,"src":"t2"}\n`);
    const warnings = captureWarnings(() => {
      const { rows } = ReviewLedger.readRows(file);
      assert.strictEqual(rows.length, 1);
    });
    assert.ok(warnings.some((w) => /malformed content/.test(w)), "a schema-invalid row must warn too");
  });
});

test("a clipped first line from the oversize read window never warns on its own", () => {
  withLedger((file) => {
    ReviewLedger.__resetWarnOnceForTests();
    // Build a file bigger than MAX_READ_BYTES (16 MiB) so the read window
    // clips the first (partial) line; every other row is valid.
    const row = (i) => JSON.stringify({ v: 1, src: "t2", kind: "approve", actor: "a", at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), proposedAt: null, proposalId: null });
    const pad = "x".repeat(1024 * 1024);
    const rows = Array.from({ length: 17 }, (_, i) => JSON.stringify({ ...JSON.parse(row(i)), pad }));
    // Prepend a partial, truncated-looking line that only exists to be clipped.
    fs.writeFileSync(file, `partial-head-garbage\n${rows.join("\n")}\n`);
    const warnings = captureWarnings(() => {
      const { rows: kept } = ReviewLedger.readRows(file);
      assert.ok(kept.length > 0, "valid rows past the clipped head are still returned");
    });
    assert.deepStrictEqual(warnings, [], "a clipped head line alone must never trigger the malformed warning");
  });
});

test("an unreadable ledger still fails the rate limit open (documented best-effort behavior)", () => {
  withLedger((file, dir) => {
    const blocker = path.join(dir, "blocker2");
    fs.writeFileSync(blocker, "x");
    const unreadable = path.join(blocker, "ledger.jsonl");
    captureWarnings(() => {
      const old = process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
      process.env.FALCON_TEST_REVIEW_LEDGER_PATH = unreadable;
      try {
        assert.strictEqual(ReviewLedger.bulkLimitExceeded("anyone"), false, "cannot read history -> fails open, same as before");
      } finally {
        if (old === undefined) delete process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
        else process.env.FALCON_TEST_REVIEW_LEDGER_PATH = old;
      }
    });
  });
});

process.stdout.write(`# ${n} passed\n`);

// erase must keep malformed lines and rows beyond the report read window
(() => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const assert = require("node:assert");
  const RL = require("../../src/core/locator/ReviewLedger");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "erase-keep-"));
  const file = RL.ledgerPath(dir);
  const row = (a, i) => JSON.stringify({ at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(), kind: "approve", actor: a });
  const pad = "x".repeat(2 * 1024 * 1024);
  const lines = [row("victim", 0), "not json {", ...Array.from({ length: 10 }, (_, i) => JSON.stringify({ at: "2026-01-02T00:00:00.000Z", kind: "approve", actor: "other", pad, i })), row("victim", 5)];
  fs.writeFileSync(file, lines.join("\n") + "\n", { mode: 0o600 });
  assert.strictEqual(RL.eraseActor("victim", dir), 2);
  const out = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  assert.strictEqual(out.length, lines.length, "no line dropped");
  assert.ok(out.includes("not json {"), "malformed line kept");
  assert.ok(!out.join("").includes('"victim"'), "name gone");
  fs.rmSync(dir, { recursive: true, force: true });
  console.log("ok erase keeps all other lines");
})();

// erase/prune audit rows: kept with a count, never a name, and inert for decisions
(() => {
  const assert = require("node:assert");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const RL = require("../../src/core/locator/ReviewLedger");
  const { buildAccountability } = require("../../src/core/locator/AccountabilityReport");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "erase-audit-"));
  const oldLimit = process.env.FALCON_REVIEW_BULK_LIMIT;
  try {
    const file = RL.ledgerPath(dir);
    const at = new Date().toISOString();
    assert.strictEqual(RL.append({ src: "t2", kind: "erase", actor: "cli", at, proposedAt: null, proposalId: null, count: 7, name: "victim" }, dir), true);
    assert.strictEqual(RL.append({ src: "t2", kind: "prune", actor: "cli", at, proposedAt: null, proposalId: null }, dir), true);
    const raw = fs.readFileSync(file, "utf8");
    assert.ok(!raw.includes("victim"), "audit row carries no name");
    const rows = RL.readRows(file).rows;
    assert.strictEqual(rows.find((r) => r.kind === "erase").count, 7);
    assert.strictEqual(rows.find((r) => r.kind === "prune").count, undefined);

    // bulkLimitExceeded ignores them even when issued by the same actor
    process.env.FALCON_REVIEW_BULK_LIMIT = "1/60";
    assert.strictEqual(RL.bulkLimitExceeded("cli", dir), false, "erase/prune rows are not approvals");
    RL.append({ src: "t2", kind: "approve", actor: "cli", at, proposedAt: null, proposalId: null }, dir);
    assert.strictEqual(RL.bulkLimitExceeded("cli", dir), true, "a real approval still counts");

    // report builder: same output with and without the audit rows
    const ledgerOf = (rs) => ({ present: true, firstAt: rs[0] ? rs[0].at : null, rows: rs });
    const approve = { v: 1, src: "t2", kind: "approve", actor: "a", at: "2026-01-05T00:00:00.000Z", proposedAt: null, proposalId: "p" };
    const audit = [
      { v: 1, src: "t2", kind: "erase", actor: "cli", at: "2026-01-06T00:00:00.000Z", proposedAt: null, proposalId: null, count: 3 },
      { v: 1, src: "t2", kind: "prune", actor: "cli", at: "2026-01-07T00:00:00.000Z", proposedAt: null, proposalId: null },
    ];
    const args = { since: "2026-01-01T00:00:00.000Z", now: "2026-01-31T00:00:00.000Z" };
    const base = buildAccountability({ ...args, ledger: ledgerOf([approve]) });
    const withAudit = buildAccountability({ ...args, ledger: ledgerOf([approve, ...audit]) });
    assert.deepStrictEqual(withAudit, base, "erase/prune rows must not change any report field");
    assert.strictEqual(withAudit.counts.decided, 1);
    console.log("ok erase/prune audit rows");
  } finally {
    if (oldLimit === undefined) delete process.env.FALCON_REVIEW_BULK_LIMIT; else process.env.FALCON_REVIEW_BULK_LIMIT = oldLimit;
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

// dry-run count must equal the real erase count (malformed lines, rows past retention)
(() => {
  const assert = require("node:assert");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const RL = require("../../src/core/locator/ReviewLedger");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "erase-count-"));
  try {
    const file = RL.ledgerPath(dir);
    const old = JSON.stringify({ v: 1, src: "t2", kind: "approve", actor: "victim", at: new Date(Date.now() - 900 * 86400000).toISOString() });
    const fresh = JSON.stringify({ v: 1, src: "t2", kind: "approve", actor: "victim", at: new Date().toISOString() });
    fs.writeFileSync(file, [old, "garbage", fresh, JSON.stringify({ kind: "x", actor: "victim" })].join("\n") + "\n");
    const counted = RL.countActor("victim", dir);
    assert.strictEqual(counted, 3);
    assert.strictEqual(RL.eraseActor("victim", dir), counted, "dry-run count equals real erase count");
    console.log("ok countActor == eraseActor");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();
