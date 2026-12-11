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
    getMapAtRevision,
    getDirtyTreePaths,
    parseNameStatusZ,
    normalizeChangedPaths,
    pathMatches,
    isCatchAllGlob,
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

// ---- #91 item 1a: empty-entry / catch-all glob invalidation ----
test("#91: entry with no tests and no journeys is invalid (empty-entry)", () => {
    const map = buildMap([{ path: "src/a.js", tests: [] }]);
    const v = validateImpactMap(map);
    assert.strictEqual(v.ok, false);
    assert.strictEqual(v.reason, "empty-entry");
});
test("#91: entry with no tests but a non-empty journeys list is still valid", () => {
    const map = buildMap([{ path: "src/a.js", tests: [], journeys: ["j1"] }]);
    const v = validateImpactMap(map);
    assert.strictEqual(v.ok, true);
});
for (const glob of ["**", "*", "**/*"]) {
    test(`#91: catch-all glob "${glob}" is rejected as invalid (never narrows selection)`, () => {
        assert.strictEqual(isCatchAllGlob(glob), true);
        const map = buildMap([{ glob, tests: ["t1"] }]);
        const v = validateImpactMap(map);
        assert.strictEqual(v.ok, false);
        assert.strictEqual(v.reason, "catch-all-glob");
    });
}
test("#91: a narrowing glob (not catch-all) is still accepted", () => {
    assert.strictEqual(isCatchAllGlob("src/*.js"), false);
    const map = buildMap([{ glob: "src/*.js", tests: ["t1"] }]);
    assert.strictEqual(validateImpactMap(map).ok, true);
});
test("#91: a catch-all-glob entry selecting zero narrowing forces full run via selectImpacted", () => {
    // Build the map manually so the invalid entry survives into selectImpacted
    // (validateImpactMap is exercised directly above; here we confirm the
    // selector's own path through validation falls back to full).
    const body = {
        schema: "falcon.impact-map", version: 1, project: "falcon", baseRevision: BASE,
        entries: [{ glob: "**", tests: ["t1"] }],
    };
    const mapDigest = digestOf(body);
    const map = { ...body, mapDigest };
    const r = selectImpacted({ map, changed: ["any/path.js"], allIds: ["t1", "t2"], optIn: true, baseRevision: BASE, project: "falcon" });
    assert.strictEqual(r.mode, "full");
    assert.strictEqual(r.fullReason, "catch-all-glob");
});

// ---- #91 item 1b: mandatory ids are never skipped, even with a real map ----
test("#91: mandatory id is force-included in a selected-mode result from a real map", () => {
    const map = buildMap([{ path: "src/a.js", tests: ["t1"] }]);
    const r = selectImpacted({
        map, changed: ["src/a.js"], allIds: ["t1", "t2", "gate"], optIn: true,
        baseRevision: BASE, project: "falcon", mandatoryIds: ["gate"],
    });
    assert.strictEqual(r.mode, "selected");
    assert.ok(r.selected.includes("gate"), "mandatory id must be present even though no map entry references it");
    assert.ok(r.selected.includes("t1"));
});

// ---- #91 item 1d: TRUSTED map comes from the base revision, never the working tree ----
test("#91: getMapAtRevision rejects a non-40-hex base without invoking git", async () => {
    let invoked = false;
    const r = await getMapAtRevision({ base: "not-a-sha", relPath: "map.json", execFileImpl: () => { invoked = true; } });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, "invalid-revision");
    assert.strictEqual(invoked, false);
});
test("#91: getMapAtRevision rejects a path that escapes the repo (.. or absolute)", async () => {
    for (const relPath of ["../outside.json", "/etc/passwd", "a/../../b.json"]) {
        const r = await getMapAtRevision({ base: BASE, relPath, execFileImpl: () => { throw new Error("must not run git"); } });
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.reason, "invalid-path");
    }
});
test("#91: getMapAtRevision reads via `git show <base>:<path>`, not the working tree copy", async () => {
    const calls = [];
    const fakeExec = (file, args, opts, cb) => {
        calls.push({ file, args });
        cb(null, Buffer.from('{"trusted":true}'), Buffer.alloc(0));
    };
    const r = await getMapAtRevision({ base: BASE, relPath: "config/impact-map.json", execFileImpl: fakeExec });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.raw, '{"trusted":true}');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].file, "git");
    assert.deepStrictEqual(calls[0].args, ["show", `${BASE}:config/impact-map.json`]);
});
test("#91: getMapAtRevision falls back (ok:false) when the base revision has no such file", async () => {
    const fakeExec = (file, args, opts, cb) => { cb(Object.assign(new Error("fatal: path not in base"), { code: 128 })); };
    const r = await getMapAtRevision({ base: BASE, relPath: "config/impact-map.json", execFileImpl: fakeExec });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, "map-read-failed");
});
test("#91: getMapAtRevision caps oversized output (size-capped read)", async () => {
    const big = Buffer.alloc(300 * 1024, 0x41);
    const fakeExec = (file, args, opts, cb) => { cb(null, big, Buffer.alloc(0)); };
    const r = await getMapAtRevision({ base: BASE, relPath: "map.json", execFileImpl: fakeExec });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, "map-too-large");
});


test("#89: glob false negatives fixed (mid-name star, dotted names, zero-directory **/)", () => {
    const I = require("../../src/core/parallel/Impact");
    assert.strictEqual(I.pathMatches("**/util*.js", "lib/util/utils.js"), true);
    assert.strictEqual(I.pathMatches("src/*.js", "src/app.json.js"), true);
    assert.strictEqual(I.pathMatches("src/**/x.js", "src/x.js"), true);
    assert.strictEqual(I.pathMatches("**/util*.js", "util.js"), true);
    assert.strictEqual(I.pathMatches("src/**/x.js", "src/a/b/x.js"), true);
    // negative controls: must not over-match
    assert.strictEqual(I.pathMatches("src/*.js", "src/a/b.js"), false);
    assert.strictEqual(I.pathMatches("src/**/x.js", "srcx.js"), false);
    assert.strictEqual(I.pathMatches("src/**/x.js", "src/y.js"), false);
});
test("#89: glob matching stays linear on adversarial input", () => {
    const I = require("../../src/core/parallel/Impact");
    const t = Date.now();
    for (let i = 0; i < 200; i++) I.pathMatches("**/a*a*a*a*a*b", "a".repeat(500));
    assert.ok(Date.now() - t < 1000, "worst-case glob matching must stay fast");
});
test("#89: every catch-all spelling is rejected, including **/**", () => {
    const I = require("../../src/core/parallel/Impact");
    for (const g of ["**", "*", "**/*", "**/**", "**/**/*", "*/**"]) {
        assert.strictEqual(I.isCatchAllGlob(g), true, g);
    }
    assert.strictEqual(I.isCatchAllGlob("src/**"), false);
    const base = { schema: "falcon.impact-map", version: 1, project: "p", baseRevision: "a".repeat(40), mapDigest: undefined };
    const r = I.validateImpactMap({ ...base, entries: [{ glob: "**/**", tests: ["t"] }] });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, "catch-all-glob");
});
function fakeStatusExec(stdoutStr) {
    return (file, args, opts, cb) => cb(null, Buffer.from(stdoutStr, "utf8"), Buffer.alloc(0));
}
test("getDirtyTreePaths: staged rename (porcelain -z) yields both old and new path, not a mangled one", async () => {
    // "R  <new>\0<old>\0" — the second token has NO "XY " prefix and must be
    // taken verbatim; a naive tok.slice(3) on it would corrupt the old path.
    const buf = "R  newname.txt\u0000oldname.txt\u0000";
    const r = await getDirtyTreePaths({ execFileImpl: fakeStatusExec(buf) });
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.paths, ["newname.txt", "oldname.txt"]);
});
test("getDirtyTreePaths: staged copy (C status) also yields both source and destination", () => {
    const buf = "C  dest/file.js\u0000src/file.js\u0000";
    return getDirtyTreePaths({ execFileImpl: fakeStatusExec(buf) }).then((r) => {
        assert.strictEqual(r.ok, true);
        assert.deepStrictEqual(r.paths, ["dest/file.js", "src/file.js"]);
    });
});
test("getDirtyTreePaths: mixes rename with plain modified/untracked entries correctly", () => {
    const buf = "R  newname.txt\u0000oldname.txt\u0000 M modified.txt\u0000?? extra.txt\u0000";
    return getDirtyTreePaths({ execFileImpl: fakeStatusExec(buf) }).then((r) => {
        assert.strictEqual(r.ok, true);
        assert.deepStrictEqual(r.paths, ["extra.txt", "modified.txt", "newname.txt", "oldname.txt"]);
    });
});
test("getDirtyTreePaths: negative control -- plain (non-rename) entries are unaffected by the rename fix", () => {
    const buf = " M a.txt\u0000?? b.txt\u0000";
    return getDirtyTreePaths({ execFileImpl: fakeStatusExec(buf) }).then((r) => {
        assert.strictEqual(r.ok, true);
        assert.deepStrictEqual(r.paths, ["a.txt", "b.txt"]);
    });
});
test("getDirtyTreePaths: git failure falls back to ok:false (unsafe dirty tree)", () => {
    const failingExec = (file, args, opts, cb) => cb(Object.assign(new Error("boom"), { code: 1 }));
    return getDirtyTreePaths({ execFileImpl: failingExec }).then((r) => {
        assert.strictEqual(r.ok, false);
    });
});

test("mixed zero-directory matching across multiple **/ segments", () => {
    const I = require("../../src/core/parallel/Impact");
    // Each "**/ " may independently match zero directories, including when
    // there are several globstar segments in the same pattern.
    assert.strictEqual(I.pathMatches("a/**/b/**/c", "a/b/c"), true);
    assert.strictEqual(I.pathMatches("a/**/b/**/c", "a/x/b/c"), true);
    assert.strictEqual(I.pathMatches("a/**/b/**/c", "a/b/y/c"), true);
    assert.strictEqual(I.pathMatches("a/**/b/**/c", "a/x/b/y/c"), true);
    assert.strictEqual(I.pathMatches("**/x/**/y.js", "x/y.js"), true);
    assert.strictEqual(I.pathMatches("**/x/**/y.js", "a/x/y.js"), true);
    assert.strictEqual(I.pathMatches("**/x/**/y.js", "x/b/y.js"), true);
    assert.strictEqual(I.pathMatches("**/x/**/y.js", "a/x/b/y.js"), true);
    // negative controls: structure must still be respected
    assert.strictEqual(I.pathMatches("a/**/b/**/c", "a/b/x/c/d"), false);
    assert.strictEqual(I.pathMatches("a/**/b/**/c", "a/b/x"), false);
    assert.strictEqual(I.pathMatches("**/x/**/y.js", "z.js"), false);
    assert.strictEqual(I.pathMatches("**/x/**/y.js", "x/y.ts"), false);
});
// ---- #89 item 2: globZeroDirVariants complexity bound -> full-run fallback ----
test("glob complexity: exactly 8 **/ segments (at the bound) is still valid and selects correctly", () => {
    const I = require("../../src/core/parallel/Impact");
    const glob = "a/**/b/**/c/**/d/**/e/**/f/**/g/**/h/**/i";
    assert.strictEqual(I.countGlobZeroDirOccurrences(glob), 8);
    const map = buildMap([{ glob, tests: ["t1"] }]);
    const v = validateImpactMap(map);
    assert.strictEqual(v.ok, true, JSON.stringify(v));
    // every "**/ " collapsed to zero directories still matches.
    assert.strictEqual(I.pathMatches(glob, "a/b/c/d/e/f/g/h/i"), true);
    const r = selectImpacted({ map, changed: ["a/b/c/d/e/f/g/h/i"], allIds: ALL_IDS, optIn: true, baseRevision: BASE, project: "falcon" });
    assert.strictEqual(r.mode, "selected");
    assert.deepStrictEqual(r.selected, ["t1"]);
});

test("glob complexity: 9 **/ segments (over the bound) rejects the map entry (invalid-glob)", () => {
    const I = require("../../src/core/parallel/Impact");
    const glob = "a/**/b/**/c/**/d/**/e/**/f/**/g/**/h/**/i/**/j";
    assert.strictEqual(I.countGlobZeroDirOccurrences(glob), 9);
    const map = buildMap([{ glob, tests: ["t1"] }]);
    const v = validateImpactMap(map);
    assert.strictEqual(v.ok, false);
    assert.strictEqual(v.reason, "invalid-glob");
});

test("glob complexity: an over-bound glob in a real map forces full run via the existing fallback (invalid-glob), reason reported", () => {
    const body = {
        schema: "falcon.impact-map", version: 1, project: "falcon", baseRevision: BASE,
        entries: [{ glob: "a/**/b/**/c/**/d/**/e/**/f/**/g/**/h/**/i/**/j", tests: ["t1"] }],
    };
    const mapDigest = digestOf(body);
    const map = { ...body, mapDigest };
    const r = selectImpacted({ map, changed: ["a/b/c/d/e/f/g/h/i/j"], allIds: ["t1", "t2"], optIn: true, baseRevision: BASE, project: "falcon" });
    assert.strictEqual(r.mode, "full");
    assert.strictEqual(r.fullReason, "invalid-glob");
    assert.deepStrictEqual(r.selected.sort(), ["t1", "t2"]);
});

test("#89: an invalid global glob rejects the whole map instead of silently not matching", () => {
    const I = require("../../src/core/parallel/Impact");
    const r = I.validateImpactMap({ schema: "falcon.impact-map", version: 1, project: "p", baseRevision: "a".repeat(40), global: ["**/**"], entries: [{ path: "a.js", tests: ["t"] }] });
    assert.strictEqual(r.ok, false);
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
