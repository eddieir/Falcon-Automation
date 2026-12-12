"use strict";

/**
 * tests/fixtures/clusters/generateFixture.js — seeded synthetic failure
 * generator for the FailureClusters benchmark (#90 C11).
 *
 * Produces a deterministic (seed -> identical output) set of failure
 * outcomes with a ground-truth "cause id" per outcome, for measuring
 * clustering quality against a known answer. Not a product module: lives
 * under tests/fixtures/, used only by FailureClustersBenchmark.check.js.
 *
 * Design of the 25 ground-truth causes:
 *   - 20 causes each own a unique (class, journey, action) triple: this is
 *     the common case, one recurring failure cause per test.
 *   - 4 causes form two "same journey/action, different real cause" pairs
 *     (shared journey+action, different class/message template). This is
 *     what makes the "test-name-only" baseline fail: grouping by
 *     journey+action alone merges two distinct causes together there.
 *   - 1 further unique cause rounds the total to 25.
 * Every occurrence of a cause carries randomized timestamp/uuid/hex/number/
 * path noise that FailureClusters.normalizeShape is documented to strip,
 * so recovering the 25 ground-truth clusters from 500 noisy occurrences is
 * exactly what the clustering is supposed to do — and exactly what a
 * whole-string-equality baseline cannot do.
 */

function mulberry32(seed) {
  let t = seed >>> 0;
  return function rng() {
    t = (t + 0x6d2b79f5) | 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng, max) {
  return Math.floor(rng() * max);
}

function randHex(rng, len = 8) {
  let s = "";
  for (let i = 0; i < len; i++) s += "0123456789abcdef"[randInt(rng, 16)];
  return s;
}

function randUuid(rng) {
  const h = () => randHex(rng, 4);
  return `${randHex(rng, 8)}-${h()}-${h()}-${h()}-${randHex(rng, 12)}`;
}

function randTs(rng) {
  const base = 1700000000000 + randInt(rng, 1000 * 86400000);
  return new Date(base).toISOString();
}

function randPath(rng) {
  return `/app/src/mod${randInt(rng, 999)}/file${randInt(rng, 999)}.js:${randInt(rng, 500)}`;
}

function randNum(rng) {
  return randInt(rng, 100000);
}

const CLASS_TEMPLATES = {
  locator: (rng) => `Locator '#el-${randHex(rng, 6)}' not found: waiting for selector at ${randTs(rng)} ${randPath(rng)}`,
  network: (rng) => `ECONNREFUSED connecting to host id=${randUuid(rng)} at ${randTs(rng)}`,
  infrastructure: (rng) => `Browser has crashed unexpectedly pid=${randNum(rng)} at ${randTs(rng)} ${randPath(rng)}`,
  timeout: (rng) => `Timeout ${randNum(rng)}ms exceeded waiting for navigation at ${randTs(rng)} ${randPath(rng)}`,
  assertion: (rng) => `expect(received).toBe(expected) value=${randNum(rng)} id=${randUuid(rng)}`,
  business: (rng) => `business rule violated: invalid input code=${randNum(rng)} at ${randTs(rng)}`,
};

const CLASSES = Object.keys(CLASS_TEMPLATES);

function buildCauseDefs() {
  const defs = [];
  // 20 unique-journey causes, cycling through the 6 known classes.
  for (let i = 0; i < 20; i++) {
    defs.push({ id: i, class: CLASSES[i % CLASSES.length], journey: `journey${i}`, action: `action${i}` });
  }
  // Two pairs that SHARE journey+action but are genuinely different causes.
  defs.push({ id: 20, class: "timeout", journey: "sharedA", action: "doThing" });
  defs.push({ id: 21, class: "assertion", journey: "sharedA", action: "doThing" });
  defs.push({ id: 22, class: "network", journey: "sharedB", action: "doThing2" });
  defs.push({ id: 23, class: "infrastructure", journey: "sharedB", action: "doThing2" });
  // One more unique cause to reach 25.
  defs.push({ id: 24, class: "business", journey: "journey24", action: "action24" });
  return defs;
}

/**
 * @param {number} seed
 * @param {number} count total failure outcomes to generate (default 500)
 * @returns {{outcomes:object[], labels:Record<string,number>, causeDefs:object[]}}
 *   labels maps outcome.id -> ground-truth cause id (0..24).
 */
function generateFixture(seed, count = 500) {
  const rng = mulberry32(seed);
  const causeDefs = buildCauseDefs();
  const outcomes = [];
  const labels = {};
  for (let i = 0; i < count; i++) {
    const cause = causeDefs[randInt(rng, causeDefs.length)];
    const id = `f${i}-c${cause.id}`;
    const message = CLASS_TEMPLATES[cause.class](rng);
    outcomes.push({
      id,
      status: "FAILED",
      failure: { message, journey: cause.journey, action: cause.action, project: "bench" },
    });
    labels[id] = cause.id;
  }
  return { outcomes, labels, causeDefs };
}

module.exports = { generateFixture, buildCauseDefs, mulberry32 };
