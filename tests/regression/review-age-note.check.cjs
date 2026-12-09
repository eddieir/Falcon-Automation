"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { root } = require("./helpers.cjs");
const { ageNote } = require(path.join(root, "scripts/healing/review.js"));

test("review CLI shows an unknown age, never a negative or epoch-based one, for unreadable last-seen times", () => {
  for (const bad of ["not a date", "", undefined, "1970-01-01T00:00:00.000Z", new Date(Date.now() + 5 * 86400000).toISOString()]) {
    assert.match(ageNote(bad), /age unknown: EXPIRED/, String(bad));
  }
});

test("review CLI shows the real age for a readable recent time", () => {
  assert.match(ageNote(new Date(Date.now() - 2 * 86400000).toISOString()), /^ \(2d old, approvable for 30d\)$/);
  assert.match(ageNote(new Date(Date.now() - 40 * 86400000).toISOString()), /40d old.*EXPIRED/);
});
