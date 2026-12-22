"use strict";
/**
 * T1c (F1): the external benchmark inputs are frozen, the corpus builds from
 * them, and each subject meets the protocol's minimums (at least 10 healable
 * moved and 10 gone-lookalike mutations).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { root, temp } = require("./helpers.cjs");
const HB = require(path.join(root, "src/core/locator/HealingBenchmark.js"));
const { build, verifyFrozen } = require(path.join(root, "scripts/benchmark/external/build-corpus.js"));

const dir = path.join(root, "tests/fixtures/external-benchmark");
const spec = JSON.parse(fs.readFileSync(path.join(dir, "mutations.json"), "utf8"));
const ownerSpec = JSON.parse(fs.readFileSync(path.join(dir, "mutations-owner.json"), "utf8"));

test("frozen digests match the committed mutations, subjects and snapshots", () => {
  assert.doesNotThrow(() => verifyFrozen());
});

test("each subject has at least 10 healable moved and 10 gone-lookalike mutations", () => {
  for (const [app, list] of Object.entries({ ...spec.apps, ...ownerSpec.apps })) {
    assert.ok(list.filter((m) => m.bucket === "moved" && !m.mustRefuse).length >= 10, `${app} healable moved`);
    assert.ok(list.filter((m) => m.bucket === "gone-lookalike").length >= 10, `${app} gone-lookalike`);
  }
});

test("the corpus builds and loads through the benchmark loader", async (t) => {
  const out = temp();
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  const n = await build(out);
  assert.equal(n, [...Object.values(spec.apps), ...Object.values(ownerSpec.apps)].reduce((s, l) => s + l.length, 0));
  const { fixtures } = await HB.loadCorpus(out);
  assert.equal(fixtures.length, n);
});

test("snapshot stripping leaves no active markup behind, whatever the nesting or end-tag spelling", () => {
  const { strip } = require("../../scripts/benchmark/external/strip-markup.js");
  const hostile = [
    "<script>a()</script >",
    "<script>a()</script\t\n bar>",
    "<scr<script></script>ipt>a()</script>",
    "<sty<style></style>le>b{}</style>",
    "<!<!-- x -->-- y -->",
    "<SCRIPT src=x></SCRIPT>",
    "<li<link>nk rel=x>",
    "<script>never closed",
  ];
  for (const html of hostile) {
    assert.doesNotMatch(strip(`<p>keep</p>${html}`), /<(script|style|link|noscript)[\s\/>]|<!--/i, html);
    assert.match(strip(`<p>keep</p>${html}`), /<p>keep<\/p>/);
  }
  assert.equal(strip("<scripts>x</scripts><linkage>"), "<scripts>x</scripts><linkage>");
});
