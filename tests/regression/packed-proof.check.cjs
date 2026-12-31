"use strict";
// Card PROOF, section T — scripts/release/packed-proof.js.
//
// Fast, deterministic checks of the incomplete-matrix contract and the
// test-only falconPath injection point (tests/fixtures/strict-checkout/project.js).
// The full T1/T2/T3/T4 run (real tarball build + npm install + a Playwright
// browser) is exercised manually via `node scripts/release/packed-proof.js`
// — see the developer's handoff for the exact command and observed exit
// code; it is not re-run here because building a tarball and installing it
// on every `npm run test:regression` would make this suite slow and
// network/browser-dependent, unlike every other check in this file.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const {
  EXPECTED_LEGS, checkLegsComplete, installConsumer, sandboxDir, runT1, runT2, runT3T4,
} = require("../../scripts/release/packed-proof");

test("EXPECTED_LEGS names every T1/T2/T3/T4 cell exactly once", () => {
  assert.ok(EXPECTED_LEGS.length >= 11, "fewer legs than the card's T1-T4 requires");
  assert.equal(new Set(EXPECTED_LEGS).size, EXPECTED_LEGS.length, "duplicate leg name");
  for (const name of EXPECTED_LEGS) assert.equal(typeof name, "string");
});

test("a complete leg list passes", () => {
  const { ok, missing } = checkLegsComplete(EXPECTED_LEGS);
  assert.equal(ok, true);
  assert.deepEqual(missing, []);
});

test("an incomplete leg list (one leg short) fails and names what is missing", () => {
  const fixture = require(path.join(__dirname, "..", "fixtures", "packed-proof", "incomplete-legs.json"));
  const { ok, missing } = checkLegsComplete(fixture.actualNames);
  assert.equal(ok, false);
  assert.deepEqual(missing, ["t3-t4-refusal-expired"]);
});

test("an empty leg list fails and lists every expected leg as missing", () => {
  const { ok, missing } = checkLegsComplete([]);
  assert.equal(ok, false);
  assert.deepEqual(missing, EXPECTED_LEGS);
});

test("extra, unexpected cell names do not hide a missing required leg", () => {
  const { ok, missing } = checkLegsComplete(["unexpected-extra-cell", ...EXPECTED_LEGS.slice(1)]);
  assert.equal(ok, false);
  assert.deepEqual(missing, [EXPECTED_LEGS[0]]);
});

test("packed-proof.js exports the functions this suite and the card rely on", () => {
  for (const fn of [installConsumer, sandboxDir, runT1, runT2, runT3T4]) {
    assert.equal(typeof fn, "function");
  }
});

test("the strict-checkout fixture's falconPath stays a plain function parameter, never an env var", () => {
  const src = require("node:fs").readFileSync(
    path.join(__dirname, "..", "fixtures", "strict-checkout", "project.js"), "utf8",
  );
  assert.ok(src.includes("falconPath"), "project.js lost its falconPath parameter");
  assert.doesNotMatch(src, /process\.env\.FALCON_PATH/, "falconPath must never be read from an env var");
});
