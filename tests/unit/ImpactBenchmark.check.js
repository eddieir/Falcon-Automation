"use strict";

/**
 * ImpactBenchmark.check.js (A11): deterministic seeded-fault benchmark for
 * Impact.selectImpacted against tests/fixtures/impact. Ground truth is the
 * transitive require() graph computed independently of the impact map.
 * Reports tests-run/total and seeded-failures-detected/seeded vs a full run.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { selectImpacted } = require("../../src/core/parallel/Impact");
const { canonicalJson } = require("../../src/core/parallel/Planning");

const ROOT = path.join(__dirname, "..", "fixtures", "impact");
const BASE = "1".repeat(40);
const HEAD = "2".repeat(40);

function listJs(dir) {
    return fs.readdirSync(path.join(ROOT, dir)).filter((f) => f.endsWith(".js")).sort().map((f) => `${dir}/${f}`);
}
function requires(rel) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    return [...src.matchAll(/require\("(\.[^"]+)"\)/g)].map((m) => {
        let p = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]));
        return p.endsWith(".js") ? p : `${p}.js`;
    });
}
function closure(rel, seen = new Set()) {
    for (const r of requires(rel)) if (!seen.has(r)) { seen.add(r); closure(r, seen); }
    return seen;
}
const SOURCES = listJs("src");
const TESTS = listJs("tests");
// ground truth: test -> set of transitive source deps
const truth = Object.fromEntries(TESTS.map((t) => [t, closure(t)]));
const failingFor = (src) => TESTS.filter((t) => truth[t].has(src));

function buildMap(edges, riskHigh = []) {
    const entries = SOURCES.map((s) => ({
        path: `${ROOT.split(path.sep).slice(-3).join("/")}/${s}`,
        tests: edges.filter(([t, src]) => src === s).map(([t]) => t).sort(),
        ...(riskHigh.includes(s) ? { risk: "high" } : {}),
    }));
    const body = { schema: "falcon.impact-map", version: 1, project: "fixture", baseRevision: BASE, entries };
    return { ...body, mapDigest: crypto.createHash("sha256").update(canonicalJson(body)).digest("hex") };
}
const pathOf = (s) => buildMap([]).entries[SOURCES.indexOf(s)].path;
const fullEdges = TESTS.flatMap((t) => [...truth[t]].map((s) => [t, s]));

function run(map, src) {
    return selectImpacted({ map, changed: [pathOf(src)], allIds: TESTS, optIn: true, headRevision: HEAD, baseRevision: BASE, project: "fixture" });
}
function benchmark(map) {
    const rows = [];
    const reasons = {};
    for (const src of SOURCES) {
        const r = run(map, src);
        if (r.mode === "full") reasons[r.fullReason] = (reasons[r.fullReason] || 0) + 1;
        const failing = failingFor(src);
        rows.push({ src, mode: r.mode, run: r.selected.length, detected: failing.length === 0 || failing.some((t) => r.selected.includes(t)), allCaught: failing.every((t) => r.selected.includes(t)), failing });
    }
    return { rows, reasons, detected: rows.filter((r) => r.detected).length, seeded: rows.length };
}

const results = [];
function test(name, fn) {
    try { fn(); results.push([name, true]); } catch (e) { results.push([name, false, e]); }
}

test("ground-truth graph: direct/transitive/high-risk shapes exist", () => {
    assert.deepStrictEqual(failingFor("src/mathLib.js"), ["tests/cart.test.js", "tests/direct.test.js", "tests/transitive.test.js"]);
    assert.deepStrictEqual(failingFor("src/format.js"), ["tests/format.test.js"]);
});

const good = buildMap(fullEdges, ["src/auth.js"]);
test("direct fixture: selects fewer than total, still catches the seeded failure", () => {
    const r = run(good, "src/format.js");
    assert.strictEqual(r.mode, "selected");
    assert.deepStrictEqual(r.selected, ["tests/format.test.js"]);
});
test("transitive fixture: deep change selects every transitive dependent", () => {
    const r = run(good, "src/mathLib.js");
    assert.strictEqual(r.mode, "selected");
    assert.deepStrictEqual(r.selected, failingFor("src/mathLib.js"));
});
test("high-risk fixture: falls back to full run (never narrower than baseline)", () => {
    const r = run(good, "src/auth.js");
    assert.strictEqual(r.mode, "full");
    assert.strictEqual(r.fullReason, "high-risk-change");
    assert.strictEqual(r.selected.length, TESTS.length);
});
test("benchmark: 100% seeded-failure detection, fewer tests than full baseline", () => {
    const b = benchmark(good);
    const run = b.rows.reduce((n, r) => n + r.run, 0);
    const full = b.rows.length * TESTS.length;
    console.log(`  benchmark: tests-run ${run}/${full} (full baseline), seeded-failures-detected ${b.detected}/${b.seeded}, fallback reasons ${JSON.stringify(b.reasons)}`);
    for (const r of b.rows) console.log(`    ${r.src}: mode=${r.mode} run=${r.run}/${TESTS.length} detected=${r.detected}`);
    assert.strictEqual(b.detected, b.seeded);
    assert.ok(run < full, "selection must reduce work vs full baseline");
    assert.deepStrictEqual(b.reasons, { "high-risk-change": 1 });
});
test("fallback reason counts: unmapped path and no-map fall back full", () => {
    const un = selectImpacted({ map: good, changed: ["totally/unmapped.js"], allIds: TESTS, optIn: true, headRevision: HEAD, baseRevision: BASE, project: "fixture" });
    assert.strictEqual(un.fullReason, "unmapped-path");
    const nm = selectImpacted({ map: null, changed: [pathOf("src/format.js")], allIds: TESTS, optIn: true, headRevision: HEAD });
    assert.strictEqual(nm.fullReason, "no-map");
    const tampered = { ...good, project: "evil" };
    assert.strictEqual(selectImpacted({ map: tampered, changed: [pathOf("src/format.js")], allIds: TESTS, optIn: true, headRevision: HEAD }).fullReason, "digest-mismatch");
});
test("negative control: dropping a dependency edge lowers detection below 100%", () => {
    // drop the transitive edge checkout.test <- mathLib and cart.test <- mathLib; leave direct only
    const dropped = fullEdges.filter(([t, s]) => !(s === "src/mathLib.js" && t !== "tests/direct.test.js"));
    const b = benchmark(buildMap(dropped, ["src/auth.js"]));
    // detection (any failing test selected) still holds via direct; the strict all-failing-caught metric must drop
    const strict = b.rows.filter((r) => r.allCaught).length;
    console.log(`  negative control: strict detection ${strict}/${b.seeded}`);
    assert.ok(strict < b.seeded, "dropped edge must be observable as missed failing tests");
    // Dropping ALL edges for a source used to silently lose the seeded
    // failure (an entry with tests:[] selected nothing for format.js and
    // the benchmark detected it as missed). #91 item 1a now rejects such an
    // entry as an invalid map (empty-entry), so the run safely falls back
    // to full instead of silently dropping coverage; the safety net, not
    // the detection rate, is what this asserts now.
    const none = fullEdges.filter(([, s]) => s !== "src/format.js");
    const mapWithEmptyEntry = buildMap(none, ["src/auth.js"]);
    const r2 = run(mapWithEmptyEntry, "src/format.js");
    assert.strictEqual(r2.mode, "full");
    assert.strictEqual(r2.fullReason, "empty-entry");
    const b2 = benchmark(mapWithEmptyEntry);
    console.log(`  negative control (all edges dropped for format.js): detected ${b2.detected}/${b2.seeded} (safe full-fallback, not silent drop)`);
    assert.strictEqual(b2.detected, b2.seeded, "empty-entry must fail closed to full, never silently drop coverage");
});

let failed = 0;
for (const [name, ok, e] of results) {
    console.log(`${ok ? "ok" : "not ok"} - ${name}`);
    if (!ok) { failed++; console.log(String(e && e.stack || e)); }
}
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
