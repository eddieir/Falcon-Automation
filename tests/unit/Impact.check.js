"use strict";

/**
 * Impact.check.js — unit coverage for src/core/parallel/Impact.js (#89).
 * Plain node + assert, exits non-zero on failure (same convention as the
 * other tests/unit/*.check.js files). Maps to .cto-evidence/ac-matrix.md
 * IDs A1-A12.
 */

const assert = require("assert");
const crypto = require("crypto");
const {
    selectImpacted,
    validateImpactMap,
    getChangedPaths,
    parseNameStatusZ,
    normalizeChangedPaths,
    pathMatches,
} = require("../../src/core/parallel/Impact");
const { canonicalJson } = require("../../src/core/parallel/Planning");

let failures = 0;
let passed = 0;
const cases = [];
function test(name, fn) {
    cases.push({ name, fn });
}

const BASE = "1111111111111111111111111111111111111111";
const HEAD = "2222222222222222222222222222222222222222";

function digestOf(value) {
    return crypto.createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function buildMap(entries, extra = {}) {
    const base = {
        schema: "falcon.impact-map",
        version: 1,
        project: "falcon",
        baseRevision: BASE,
        entries,
        global: extra.global || [],
        ...extra,
    };
    delete base.mapDigest;
    const mapDigest = digestOf(base);
    return { ...base, mapDigest };
}

const ALL_IDS = ["t1", "t2", "t3", "gate1"];

// ---- A1: schema/digest/project+revision binding, bounded ----
test("A1: valid map with correct digest validates", () => {
    const map = buildMap([{ path: "src/a.js", tests: ["t1"] }]);
    const r = validateImpactMap(map);
    assert.strictEqual(r.ok, true);
});

test("A1: digest mismatch is rejected", () => {
    const map = buildMap([{ path: "src/a.js", tests: ["t1"] }]);
    map.mapDigest = "0".repeat(64);
    const r = validateImpactMap(map);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, "digest-mismatch");
});

test("A1: oversized map is rejected", () => {
    const entries = [];
    for (let i = 0; i < 1001; i++) entries.push({ path: `src/f${i}.js`, tests: ["t1"] });
    const map = buildMap(entries);
    const r = validateImpactMap(map);
    assert.strictEqual(r.ok, false);
});

// ---- A2: deterministic order/dedup -> same selectionDigest ----
test("A2: reordered/duplicate changed input yields identical selectionDigest", () => {
    const map = buildMap([
        { path: "src/a.js", tests: ["t1"] },
        { path: "src/b.js", tests: ["t1", "t2"] },
    ]);
    const r1 = selectImpacted({ map, changed: ["src/a.js", "src/b.js", "src/a.js"], allIds: ALL_IDS, optIn: true, headRevision: HEAD, baseRevision: BASE, project: "falcon" });
    const r2 = selectImpacted({ map, changed: ["src/b.js", "src/a.js"], allIds: ALL_IDS, optIn: true, headRevision: HEAD, baseRevision: BASE, project: "falcon" });
    assert.strictEqual(r1.provenance.selectionDigest, r2.provenance.selectionDigest);
    assert.deepStrictEqual(r1.selected, r2.selected);
});

// ---- A3: provenance ----
test("A3: provenance carries base/head, mapDigest, changedPaths, selected/skipped reasons", () => {
    const map = buildMap([{ path: "src/a.js", tests: ["t1"] }]);
    const r = selectImpacted({ map, changed: ["src/a.js"], allIds: ALL_IDS, optIn: true, headRevision: HEAD, baseRevision: BASE, project: "falcon" });
    assert.strictEqual(r.provenance.baseRevision, BASE);
    assert.strictEqual(r.provenance.headRevision, HEAD);
    assert.strictEqual(r.provenance.mapDigest, map.mapDigest);
    assert.deepStrictEqual(r.provenance.changedPaths, ["src/a.js"]);
    assert.deepStrictEqual(r.selected, ["t1"]);
    assert.deepStrictEqual(r.skipped.filter((s) => s.id === "t2")[0], { id: "t2", reason: "NOT_TESTED" });
});

// ---- A4: safe git path source ----
test("A4: getChangedPaths rejects non-40-hex SHAs without invoking git", () => {
    let called = false;
    const fake = (...args) => { called = true; const cb = args[args.length - 1]; cb(null, Buffer.alloc(0)); };
    return getChangedPaths({ base: "not-a-sha", head: HEAD, execFileImpl: fake }).then((r) => {
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.reason, "invalid-revision");
        assert.strictEqual(called, false);
    });
});

test("A4: parseNameStatusZ splits renames into delete(old)+add(new), keeps deletions", () => {
    const buf = Buffer.from(["M", "src/a.js", "D", "src/old.js", "R100", "src/old2.js", "src/new2.js", ""].join("\u0000"), "utf8");
    const parsed = parseNameStatusZ(buf);
    assert.deepStrictEqual(normalizeChangedPaths(parsed), ["src/a.js", "src/new2.js", "src/old.js", "src/old2.js"]);
});

test("A4: git failure falls back safely (no throw), caller treats as full", async () => {
    const fake = (...args) => { const cb = args[args.length - 1]; cb(new Error("git not found")); };
    const r = await getChangedPaths({ base: BASE, head: HEAD, execFileImpl: fake });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, "git-failure");
});

// ---- A5: global/config/dependency change -> full ----
test("A5: package-lock.json change forces full run", () => {
    const map = buildMap([{ path: "src/a.js", tests: ["t1"] }]);
    const r = selectImpacted({ map, changed: ["package-lock.json"], allIds: ALL_IDS, optIn: true, baseRevision: BASE, project: "falcon" });
    assert.strictEqual(r.mode, "full");
    assert.strictEqual(r.fullReason, "global-change");
    assert.deepStrictEqual(r.selected.sort(), [...ALL_IDS].sort());
});

test("A5: configured global glob (.github/**) forces full run", () => {
    const map = buildMap([{ path: "src/a.js", tests: ["t1"] }], { global: [".github/**"] });
    const r = selectImpacted({ map, changed: [".github/workflows/ci.yml"], allIds: ALL_IDS, optIn: true, baseRevision: BASE, project: "falcon" });
    assert.strictEqual(r.mode, "full");
    assert.strictEqual(r.fullReason, "global-change");
});

// ---- A6: missing/stale/invalid/ambiguous/unmapped -> full, distinct reasons ----
test("A6: no map -> full (no-map)", () => {
    const r = selectImpacted({ map: null, changed: ["src/a.js"], allIds: ALL_IDS, optIn: true });
    assert.strictEqual(r.mode, "full");
    assert.strictEqual(r.fullReason, "no-map");
});

test("A6: malformed map -> full (malformed-map)", () => {
    const r = selectImpacted({ map: { not: "valid" }, changed: ["src/a.js"], allIds: ALL_IDS, optIn: true });
    assert.strictEqual(r.fullReason, "malformed-map");
});

test("A6: stale baseRevision mismatch -> full (stale-map)", () => {
    const map = buildMap([{ path: "src/a.js", tests: ["t1"] }]);
    const r = selectImpacted({ map, changed: ["src/a.js"], allIds: ALL_IDS, optIn: true, baseRevision: HEAD, project: "falcon" });
    assert.strictEqual(r.fullReason, "stale-map");
});

test("A6: project mismatch -> full (project-mismatch)", () => {
    const map = buildMap([{ path: "src/a.js", tests: ["t1"] }]);
    const r = selectImpacted({ map, changed: ["src/a.js"], allIds: ALL_IDS, optIn: true, baseRevision: BASE, project: "other-project" });
    assert.strictEqual(r.fullReason, "project-mismatch");
});

test("A6: unknown test id referenced by map -> full (ambiguous-map)", () => {
    const map = buildMap([{ path: "src/a.js", tests: ["tUnknown"] }]);
    const r = selectImpacted({ map, changed: ["src/a.js"], allIds: ALL_IDS, optIn: true, baseRevision: BASE, project: "falcon" });
    assert.strictEqual(r.fullReason, "ambiguous-map");
});

test("A6: unmapped changed path -> full (unmapped-path)", () => {
    const map = buildMap([{ path: "src/a.js", tests: ["t1"] }]);
    const r = selectImpacted({ map, changed: ["src/unmapped.js"], allIds: ALL_IDS, optIn: true, baseRevision: BASE, project: "falcon" });
    assert.strictEqual(r.fullReason, "unmapped-path");
});

test("A6: rename old->new where new is unmapped -> full (unmapped-path)", () => {
    const map = buildMap([{ path: "src/a.js", tests: ["t1"] }]);
    const r = selectImpacted({ map, changed: ["src/a.js", "src/renamed-new.js"], allIds: ALL_IDS, optIn: true, baseRevision: BASE, project: "falcon" });
    assert.strictEqual(r.fullReason, "unmapped-path");
});

// ---- A10: seeded direct/transitive/high-risk ----
test("A10: direct change selects only its mapped test", () => {
    const map = buildMap([
        { path: "src/a.js", tests: ["t1"] },
        { path: "src/b.js", tests: ["t1", "t2"] },
    ]);
    const r = selectImpacted({ map, changed: ["src/a.js"], allIds: ALL_IDS, optIn: true, baseRevision: BASE, project: "falcon" });
    assert.strictEqual(r.mode, "selected");
    assert.deepStrictEqual(r.selected, ["t1"]);
});

test("A10: transitive map entry (b.js requires a.js) selects t1+t2 when b.js changes", () => {
    const map = buildMap([
        { path: "src/a.js", tests: ["t1"] },
        { path: "src/b.js", tests: ["t1", "t2"] },
    ]);
    const r = selectImpacted({ map, changed: ["src/b.js"], allIds: ALL_IDS, optIn: true, baseRevision: BASE, project: "falcon" });
    assert.deepStrictEqual(r.selected, ["t1", "t2"]);
});

test("A10: high-risk path forces full run (high-risk-change)", () => {
    const map = buildMap([{ path: "src/risk/auth.js", tests: ["t1"], risk: "high" }]);
    const r = selectImpacted({ map, changed: ["src/risk/auth.js"], allIds: ALL_IDS, optIn: true, baseRevision: BASE, project: "falcon" });
    assert.strictEqual(r.mode, "full");
    assert.strictEqual(r.fullReason, "high-risk-change");
});

// ---- A7/A9: mandatory gates never skipped; skipped = NOT_TESTED never PASS ----
test("A7: mandatory gate id is always included even when unmapped by changed paths", () => {
    const map = buildMap([{ path: "src/a.js", tests: ["t1"] }]);
    const r = selectImpacted({ map, changed: ["src/a.js"], allIds: ALL_IDS, optIn: true, baseRevision: BASE, project: "falcon", mandatoryIds: ["gate1"] });
    assert.ok(r.selected.includes("gate1"));
    assert.ok(!r.skipped.some((s) => s.id === "gate1"));
});

test("A9: every skipped entry carries reason NOT_TESTED, never a status implying pass", () => {
    const map = buildMap([{ path: "src/a.js", tests: ["t1"] }]);
    const r = selectImpacted({ map, changed: ["src/a.js"], allIds: ALL_IDS, optIn: true, baseRevision: BASE, project: "falcon" });
    for (const s of r.skipped) assert.strictEqual(s.reason, "NOT_TESTED");
});

// ---- A8/A12: opt-in + --full-run escape; default unchanged ----
test("A12: optIn=false yields full run regardless of map (default unchanged)", () => {
    const map = buildMap([{ path: "src/a.js", tests: ["t1"] }]);
    const r = selectImpacted({ map, changed: ["src/a.js"], allIds: ALL_IDS, optIn: false, baseRevision: BASE, project: "falcon" });
    assert.strictEqual(r.mode, "full");
    assert.strictEqual(r.fullReason, "not-opted-in");
    assert.deepStrictEqual(r.selected.sort(), [...ALL_IDS].sort());
});

test("A8: full-run escape (modeled as optIn=false) always wins over a perfectly valid map", () => {
    const map = buildMap([{ path: "src/a.js", tests: ["t1"] }]);
    const forcedFull = selectImpacted({ map, changed: ["src/a.js"], allIds: ALL_IDS, optIn: false, baseRevision: BASE, project: "falcon" });
    assert.strictEqual(forcedFull.mode, "full");
});

// ---- empty diff is handled explicitly (benchmark-spec negative control) ----
test("empty diff with opt-in selection falls back to full (empty-diff), not silently green", () => {
    const map = buildMap([{ path: "src/a.js", tests: ["t1"] }]);
    const r = selectImpacted({ map, changed: [], allIds: ALL_IDS, optIn: true, baseRevision: BASE, project: "falcon" });
    assert.strictEqual(r.mode, "full");
    assert.strictEqual(r.fullReason, "empty-diff");
});

// ---- broken-variant oracle: a deliberately broken selector must fail ----
test("broken variant (ignores risk=high) would wrongly select instead of full -- guard against regressions", () => {
    const map = buildMap([{ path: "src/risk/auth.js", tests: ["t1"], risk: "high" }]);
    const r = selectImpacted({ map, changed: ["src/risk/auth.js"], allIds: ALL_IDS, optIn: true, baseRevision: BASE, project: "falcon" });
    // The real oracle: mode must be "full". A broken implementation that
    // selected mode:"selected" here would fail this assertion.
    assert.notStrictEqual(r.mode, "selected");
});

// ---- ReDoS regression: adversarial glob/path pair must be linear-time ----
test("SEC: adversarial glob vs path pair matches/rejects in well under 200ms (no catastrophic backtracking)", () => {
    // Classic catastrophic-backtracking shape for a naive regex built from
    // alternating '*'s: many short repeated segments with no overall match.
    const glob = "a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a".slice(0, 34); // ~34 chars
    const path = "a".repeat(30) + "b".repeat(30); // 60 chars, no trailing match
    const start = Date.now();
    const result = pathMatches(glob, path);
    const elapsedMs = Date.now() - start;
    assert.strictEqual(typeof result, "boolean");
    assert.ok(elapsedMs < 200, `pathMatches took ${elapsedMs}ms, expected < 200ms`);
});

test("SEC: glob with more wildcard tokens than GLOB_MAX_STARS is rejected as invalid (never matches)", () => {
    const glob = Array.from({ length: 40 }, () => "a*").join("") + "end";
    const path = "a".repeat(80) + "end";
    const result = pathMatches(glob, path);
    assert.strictEqual(result, false);
});

test("SEC: validateImpactMap rejects an entry whose glob exceeds the length/star bound", () => {
    const hugeGlob = "a*".repeat(40) + "end";
    const map = buildMap([{ glob: hugeGlob, tests: ["t1"] }]);
    const v = validateImpactMap(map);
    assert.strictEqual(v.ok, false);
    assert.strictEqual(v.reason, "invalid-glob");
});

(async () => {
    for (const { name, fn } of cases) {
        try {
            await fn();
            passed++;
            console.log(`✅ ${name}`);
        } catch (e) {
            failures++;
            console.error(`❌ ${name}: ${e && e.stack ? e.stack : e}`);
        }
    }
    console.log(`\n${passed} passed, ${failures} failed`);
    if (failures > 0) process.exit(1);
})();
