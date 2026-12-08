#!/usr/bin/env node
// Tier 3 reply parsing has one implementation (src/core/AIHealer/Tier3Reply.js),
// used by AIHealer and by the live provider checks, so the live
// "malformed/out-of-range reply is rejected" assertion tests production code.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..", "..");
const Tier3Reply = require(path.join(ROOT, "src/core/AIHealer/Tier3Reply.js"));
const { parseTier3Reply } = Tier3Reply;

test("accepts a bare in-range candidate number, trimmed", () => {
  assert.deepEqual(parseTier3Reply("1", 3), { accepted: true, index: 1 });
  assert.deepEqual(parseTier3Reply("  0\n", 3), { accepted: true, index: 0 });
  assert.deepEqual(parseTier3Reply("2", 3), { accepted: true, index: 2 });
});

test("rejects with the same reason codes AIHealer records", () => {
  const cases = [
    ["null", "model_declined"],
    ["NULL", "model_declined"],
    ["", "model_declined"],
    ["   ", "model_declined"],
    [undefined, "invalid_reply"],
    [null, "invalid_reply"],
    [7, "invalid_reply"],
    ["#new", "invalid_reply"],
    ["0 and also 1", "invalid_reply"],
    ["1.", "invalid_reply"],
    ["-1", "invalid_reply"],
    ["1234", "invalid_reply"],
    ["Candidate 1", "invalid_reply"],
    ["3", "index_out_of_range"],
    ["999", "index_out_of_range"],
  ];
  for (const [reply, reason] of cases) {
    assert.deepEqual(parseTier3Reply(reply, 3), { accepted: false, reason }, `reply ${JSON.stringify(reply)}`);
  }
  assert.deepEqual(parseTier3Reply("0", 0), { accepted: false, reason: "index_out_of_range" });
});

test("AIHealer uses the shared parser and keeps no inline copy of the rule", () => {
  const src = fs.readFileSync(path.join(ROOT, "src/core/AIHealer/AIHealer.js"), "utf8");
  assert.match(src, /require\("\.\/Tier3Reply"\)/);
  assert.match(src, /parseTier3Reply\(result\.text, list\.length\)/);
  assert.doesNotMatch(src, /\/\^\(\\d\{1,3\}\)\$\//, "AIHealer must not re-implement the reply regex");
});

test("the live helper delegates to the production parser (not a copy)", () => {
  const helpers = require(path.join(ROOT, "tests/live/_liveHelpers.cjs"));
  const original = Tier3Reply.parseTier3Reply;
  const calls = [];
  Tier3Reply.parseTier3Reply = (reply, count) => {
    calls.push([reply, count]);
    return { accepted: false, reason: "spy" };
  };
  try {
    assert.deepEqual(helpers.parseCandidateReply("1", 3), { accepted: false, reason: "spy" });
  } finally {
    Tier3Reply.parseTier3Reply = original;
  }
  assert.deepEqual(calls, [["1", 3]]);
  assert.deepEqual(helpers.parseCandidateReply("1", 3), { accepted: true, index: 1 });
});
