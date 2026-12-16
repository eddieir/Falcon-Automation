"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const ReviewLedger = require("../../src/core/locator/ReviewLedger");

let n = 0;
function test(name, fn) { fn(); n++; process.stdout.write(`ok - ${name}\n`); }

function withLedger(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "review-ledger-"));
  const file = path.join(dir, "ledger.jsonl");
  const old = process.env.FALCON_TEST_REVIEW_LEDGER_PATH;
  process.env.FALCON_TEST_REVIEW_LEDGER_PATH = file;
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

process.stdout.write(`# ${n} passed\n`);
