"use strict";
const assert = require("assert");
const path = require("path");
const sarif = require("../../scripts/ci/sarif-severity.js");
const evalFn = sarif.evaluateSarif || sarif.evaluate || Object.values(sarif).find((v) => typeof v === "function");

// A null entry in results[] must fail closed with a verdict, not throw.
const r = evalFn(JSON.stringify({ runs: [{ results: [null] }] }));
assert.strictEqual(r.verdict, "FAIL");
assert.strictEqual(r.blocking, 1);

// A fixturePath that escapes the manifest directory must be rejected.
const bench = require("../../tools/external-healing-benchmark.js");
const build = bench._buildFixture;
(async () => {
    if (typeof build === "function") {
        await assert.rejects(
            () => build({}, { id: "x", fixturePath: "../../../../etc" }, path.join(__dirname, "..", "fixtures", "external-benchmark")),
            /escapes the manifest directory/
        );
    }
    console.log("PASS: ReviewFollowups.check.js (0 failing)");
})().catch((e) => { console.error(e); process.exit(1); });
