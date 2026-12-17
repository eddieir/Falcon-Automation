"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { root } = require("./helpers.cjs");
const { ageNote, proposedAgo } = require(path.join(root, "scripts/healing/review.js"));

test("review CLI shows an unknown age, never a negative or epoch-based one, for unreadable last-seen times", () => {
  for (const bad of ["not a date", "", undefined, "1970-01-01T00:00:00.000Z", new Date(Date.now() + 5 * 86400000).toISOString()]) {
    assert.match(ageNote(bad), /age unknown: EXPIRED/, String(bad));
  }
});

test("review CLI shows the age and the approval window for a readable recent time", () => {
  const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();
  assert.equal(proposedAgo(ago(2)), "proposed 2d ago");
  assert.equal(ageNote(ago(2)), " (approvable for 30d)");
  assert.match(ageNote(ago(40)), /EXPIRED/);
});

test("a proposal first seen past the TTL is expired even when seen again today (locator store)", () => {
  const LocatorMemory = require(path.join(root, "src/core/locator/LocatorMemory.js"));
  const pending = { firstSeen: new Date(Date.now() - 40 * 86400000).toISOString(), lastSeen: new Date().toISOString() };
  assert.equal(new LocatorMemory({ memoryPath: path.join(require("node:os").tmpdir(), "falcon-absent-memory.json") }).proposalExpired(pending), true);
});

test("review CLI Tier 3 list shows the proposal age and marks an expired one", (t) => {
  const { printList } = require(path.join(root, "scripts/healing/review.js"));
  const lines = [];
  t.mock.method(console, "log", (line) => lines.push(String(line)));
  const old = new Date(Date.now() - 40 * 86400000).toISOString();
  printList([{ original: "#a", suggested: "#b", firstSeen: old, lastSeen: new Date().toISOString(), occurrences: 2, proposalExpired: true }]);
  assert.match(lines.join("\n"), /proposed 40d ago, last seen .*EXPIRED, cannot be approved/);
});
