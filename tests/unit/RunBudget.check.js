"use strict";

/**
 * RunBudget.check.js — unit coverage for src/core/parallel/RunBudget.js
 * (#91). Plain node + assert, exits non-zero on failure. Maps to
 * .cto-evidence/ac-matrix.md IDs B1-B11.
 */

const assert = require("assert");
const {
    RunBudget,
    validateLimits,
    divideForShards,
    refuseIfUnprovable,
    mergeShardSpend,
    applyBudgetGate,
} = require("../../src/core/parallel/RunBudget");

let failures = 0;
let passed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log(`✅ ${name}`);
    } catch (e) {
        failures++;
        console.error(`❌ ${name}: ${e && e.stack ? e.stack : e}`);
    }
}

function fakeClock(startAt = 1000) {
    let t = startAt;
    const clock = () => t;
    clock.advance = (ms) => { t += ms; };
    return clock;
}

// ---- B2: validated limits/defaults/invalid rejection ----
test("B2: undefined limits default to unlimited (empty object)", () => {
    const v = validateLimits(undefined);
    assert.deepStrictEqual(v, { ok: true, value: {} });
});

test("B2: zero/negative/NaN/Infinity/string/null limit values are all rejected", () => {
    for (const bad of [0, -1, NaN, Infinity, "5", null, 1.5]) {
        const v = validateLimits({ maxPages: bad });
        assert.strictEqual(v.ok, false, `expected rejection for ${bad}`);
    }
});

test("B2: unknown limit key is rejected", () => {
    const v = validateLimits({ madeUp: 5 });
    assert.strictEqual(v.ok, false);
});

test("B2: RunBudget.create throws on invalid limits", () => {
    assert.throws(() => RunBudget.create({ maxPages: -1 }));
});

// ---- B5/B10: boundary, overrun, no late starts ----
test("B10: boundary — reserving exactly the limit succeeds", () => {
    const clock = fakeClock();
    const b = RunBudget.create({ maxPages: 3 }, { now: clock });
    const r1 = b.reserve("pages", 3);
    assert.strictEqual(r1.ok, true);
});

test("B10: overrun — limit+1 is denied and recorded as exhausted", () => {
    const clock = fakeClock();
    const b = RunBudget.create({ maxPages: 3 }, { now: clock });
    b.reserve("pages", 3);
    const r2 = b.reserve("pages", 1);
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.reason, "pages-limit");
    assert.strictEqual(b.snapshot().status, "EXHAUSTED");
});

test("B5: no late starts once wall clock deadline passed", () => {
    const clock = fakeClock(0);
    const b = RunBudget.create({ maxWallMs: 1000 }, { now: clock });
    clock.advance(1000);
    const r = b.reserve("pages", 1);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, "wall-clock");
});

// ---- B3: reservation before schedule, concurrent reservation atomic ----
test("B3: concurrent reservations never jointly exceed the limit (sync, atomic)", () => {
    const b = RunBudget.create({ maxBrowsers: 2 });
    const results = [b.reserve("browsers", 1), b.reserve("browsers", 1), b.reserve("browsers", 1)];
    const ok = results.filter((r) => r.ok).length;
    assert.strictEqual(ok, 2);
});

// ---- B4/B6: accounting, no double count, estimated vs observed vs missing ----
test("B6: settle(observed) replaces the estimate with the real number", () => {
    const b = RunBudget.create({ maxTokensRun: 1000 });
    const { token } = b.reserve("tokensRun", 100);
    b.settle(token, { observed: 40 });
    const snap = b.snapshot();
    assert.strictEqual(snap.spent.tokensRun.estimated, 0);
    assert.strictEqual(snap.spent.tokensRun.observed, 40);
    assert.strictEqual(snap.unknownUsage, 0);
});

test("B6: settle({missing:true}) keeps the estimate charged and flags unknown (never zero)", () => {
    const b = RunBudget.create({ maxTokensRun: 1000 });
    const { token } = b.reserve("tokensRun", 100);
    b.settle(token, { missing: true });
    const snap = b.snapshot();
    assert.strictEqual(snap.spent.tokensRun.estimated, 100);
    assert.strictEqual(snap.spent.tokensRun.unknown, 1);
    assert.notStrictEqual(snap.spent.tokensRun.estimated, 0);
});

// ---- #91 item 2: settle() rejects malformed observed values as unknown usage ----
for (const bad of [NaN, -1, Infinity, -Infinity, "40", null, {}, [], true, () => 1]) {
    test(`#91: settle(observed=${String(bad)}) is treated as unknown usage, not zero/negative`, () => {
        const b = RunBudget.create({ maxTokensRun: 1000 });
        const { token } = b.reserve("tokensRun", 100);
        const r = b.settle(token, { observed: bad });
        assert.strictEqual(r.ok, true);
        const snap = b.snapshot();
        assert.strictEqual(snap.spent.tokensRun.estimated, 100, "estimate must stay charged, never zeroed");
        assert.strictEqual(snap.spent.tokensRun.observed, 0, "a malformed observed value must never be recorded as real usage");
        assert.strictEqual(snap.spent.tokensRun.unknown, 1);
    });
}
test("#91: settle(observed=0) is a valid, usable observed value (zero real usage, not unknown)", () => {
    const b = RunBudget.create({ maxTokensRun: 1000 });
    const { token } = b.reserve("tokensRun", 100);
    const r = b.settle(token, { observed: 0 });
    assert.strictEqual(r.ok, true);
    const snap = b.snapshot();
    assert.strictEqual(snap.spent.tokensRun.estimated, 0);
    assert.strictEqual(snap.spent.tokensRun.observed, 0);
    assert.strictEqual(snap.spent.tokensRun.unknown, 0);
});
test("#91: malformed observed on a browsers-kind settle is also treated as unknown usage", () => {
    const b = RunBudget.create({ maxBrowsers: 2 });
    const { token } = b.reserve("browsers", 1);
    const r = b.settle(token, { observed: NaN });
    assert.strictEqual(r.ok, true);
    const snap = b.snapshot();
    assert.strictEqual(snap.spent.browsers.observed, 0);
    assert.strictEqual(snap.spent.browsers.unknown, 1);
    assert.strictEqual(snap.spent.browsers.estimated, 1, "estimate stays charged like missing:true, never zeroed, on malformed observed");
});
// ---- #91 item 2: limits validation already rejects the same malformed-number family ----
for (const bad of [NaN, -1, Infinity, -Infinity, "5", null, {}, [], 0, 1.5]) {
    test(`#91: RunBudget.create rejects limit value ${String(bad)} (unknown/malformed, never silently accepted)`, () => {
        assert.throws(() => RunBudget.create({ maxTokensRun: bad }), /invalid-limit/);
    });
}

test("B4: settle() resolves a token exactly once; a second settle is rejected (no double count)", () => {
    const b = RunBudget.create({ maxTokensRun: 1000 });
    const { token } = b.reserve("tokensRun", 100);
    const first = b.settle(token, { observed: 10 });
    const second = b.settle(token, { observed: 999 });
    assert.strictEqual(first.ok, true);
    assert.strictEqual(second.ok, false);
    assert.strictEqual(second.reason, "already-settled");
    assert.strictEqual(b.snapshot().spent.tokensRun.observed, 10);
});

test("B4: no budget-reset bypass — RunBudget exposes no reset method", () => {
    const b = RunBudget.create({ maxTokensRun: 10 });
    assert.strictEqual(typeof b.reset, "undefined");
});

// ---- B5: retries-per-step bound ----
test("B5: maxRetriesPerStep bounds repeated failing work for one step, independent per step", () => {
    const b = RunBudget.create({ maxRetriesPerStep: 2 });
    assert.strictEqual(b.reserve("retriesPerStep", 1, { stepId: "s1" }).ok, true);
    assert.strictEqual(b.reserve("retriesPerStep", 1, { stepId: "s1" }).ok, true);
    assert.strictEqual(b.reserve("retriesPerStep", 1, { stepId: "s1" }).ok, false);
    assert.strictEqual(b.reserve("retriesPerStep", 1, { stepId: "s2" }).ok, true);
});

// ---- B5: per-step token cap ----
test("B5: maxTokensPerStep rejects a single reservation above the per-step cap", () => {
    const b = RunBudget.create({ maxTokensPerStep: 50, maxTokensRun: 1000 });
    const r = b.reserve("tokensRun", 51);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.reason, "tokens-per-step-limit");
});

// ---- cancel/drain closes resources ----
test("B5: cancel (release) frees capacity without charging observed usage", () => {
    const b = RunBudget.create({ maxPages: 1 });
    const { token } = b.reserve("pages", 1);
    b.release(token);
    const snap = b.snapshot();
    assert.strictEqual(snap.spent.pages.estimated, 0);
    assert.strictEqual(snap.spent.pages.observed, 0);
    const again = b.reserve("pages", 1);
    assert.strictEqual(again.ok, true);
});

test("B5: drain() closes the budget, releases all open reservations, no leaks", () => {
    const b = RunBudget.create({ maxPages: 2 });
    const r1 = b.reserve("pages", 1);
    const r2 = b.reserve("pages", 1);
    const released = b.drain();
    assert.strictEqual(released.length, 2);
    assert.strictEqual(b.snapshot().spent.pages.estimated, 0);
    const after = b.reserve("pages", 1);
    assert.strictEqual(after.ok, false);
    assert.strictEqual(after.reason, "closed");
    void r1;
    void r2;
});

// ---- B7: no paid calls — provider attempts are mocked/offline, counted not executed ----
test("B7: providerAttempts reservation only counts; caller never has to make a network call to test it", () => {
    const b = RunBudget.create({ maxProviderAttempts: 1 });
    const r1 = b.reserve("providerAttempts", 1);
    assert.strictEqual(r1.ok, true);
    const r2 = b.reserve("providerAttempts", 1);
    assert.strictEqual(r2.ok, false);
});

// ---- B6: pricing/currency assumption stated, never fabricated ----
test("B6: snapshot states pricing.currency as null with an explicit assumption string", () => {
    const b = RunBudget.create({});
    const snap = b.snapshot();
    assert.strictEqual(snap.pricing.currency, null);
    assert.strictEqual(typeof snap.pricing.assumption, "string");
    assert.ok(snap.pricing.assumption.length > 0);
});

// ---- B1: single contract across retry/replay (reuse the same instance) ----
test("B1: the same RunBudget instance accounts correctly across repeated retry attempts (replay)", () => {
    const b = RunBudget.create({ maxRetriesPerStep: 3 });
    for (let i = 0; i < 3; i++) assert.strictEqual(b.reserve("retriesPerStep", 1, { stepId: "step-x" }).ok, true);
    assert.strictEqual(b.reserve("retriesPerStep", 1, { stepId: "step-x" }).ok, false);
});

// ---- B8: shard divide/merge, refusal when unprovable ----
test("B8: divideForShards floor-splits a divisible cap, remainder to shard 1, sums to total", () => {
    const parts = divideForShards({ maxPages: 10 }, 3);
    assert.strictEqual(parts.length, 3);
    const sum = parts.reduce((a, p) => a + p.maxPages, 0);
    assert.strictEqual(sum, 10);
    assert.strictEqual(parts[0].maxPages, 4); // floor(10/3)=3 + remainder 1
    assert.strictEqual(parts[1].maxPages, 3);
    assert.strictEqual(parts[2].maxPages, 3);
});

test("B8: divideForShards keeps per-step caps (maxTokensPerStep, maxRetriesPerStep, maxWallMs) identical per shard", () => {
    const parts = divideForShards({ maxWallMs: 60000, maxTokensPerStep: 500, maxRetriesPerStep: 2 }, 4);
    for (const p of parts) {
        assert.strictEqual(p.maxWallMs, 60000);
        assert.strictEqual(p.maxTokensPerStep, 500);
        assert.strictEqual(p.maxRetriesPerStep, 2);
    }
});

test("B8: refuseIfUnprovable rejects a shared global cap combined with --shard (exit 2)", () => {
    const r = refuseIfUnprovable({ shardTotal: 4, globalCapRequested: true });
    assert.strictEqual(r.refuse, true);
    assert.strictEqual(r.exitCode, 2);
});

test("B8: refuseIfUnprovable allows a single-shard run or divided (non-global) caps", () => {
    assert.strictEqual(refuseIfUnprovable({ shardTotal: 1, globalCapRequested: true }).refuse, false);
    assert.strictEqual(refuseIfUnprovable({ shardTotal: 4, globalCapRequested: false }).refuse, false);
});

test("B8: mergeShardSpend sums spend and flags exceeding the global cap", () => {
    const shard1 = { spent: { pages: { estimated: 0, observed: 6, unknown: 0 }, browsers: { estimated: 0, observed: 0, unknown: 0 }, providerAttempts: { estimated: 0, observed: 0, unknown: 0 }, tokensRun: { estimated: 0, observed: 0, unknown: 0 } } };
    const shard2 = { spent: { pages: { estimated: 0, observed: 6, unknown: 0 }, browsers: { estimated: 0, observed: 0, unknown: 0 }, providerAttempts: { estimated: 0, observed: 0, unknown: 0 }, tokensRun: { estimated: 0, observed: 0, unknown: 0 } } };
    const merged = mergeShardSpend([shard1, shard2], { maxPages: 10 });
    assert.strictEqual(merged.spent.pages.observed, 12);
    assert.deepStrictEqual(merged.exceeds, ["pages"]);
    assert.strictEqual(merged.status, "EXHAUSTED");
});

test("B6/B8: a missing/late shard contributes unknownUsage, never silently zero", () => {
    const shard1 = { spent: { pages: { estimated: 0, observed: 3, unknown: 0 }, browsers: { estimated: 0, observed: 0, unknown: 0 }, providerAttempts: { estimated: 0, observed: 0, unknown: 0 }, tokensRun: { estimated: 0, observed: 0, unknown: 0 } } };
    const merged = mergeShardSpend([shard1, null], { maxPages: 100 });
    assert.strictEqual(merged.missingShards, 1);
    assert.ok(merged.unknownUsage >= 1);
    assert.strictEqual(merged.status, "EXHAUSTED");
});

test("B8: shard-respecting run never exceeds the global cap when parent-divided limits are honored", () => {
    const parts = divideForShards({ maxPages: 7 }, 3);
    const spends = parts.map((p) => ({ spent: { pages: { estimated: 0, observed: p.maxPages, unknown: 0 }, browsers: { estimated: 0, observed: 0, unknown: 0 }, providerAttempts: { estimated: 0, observed: 0, unknown: 0 }, tokensRun: { estimated: 0, observed: 0, unknown: 0 } } }));
    const merged = mergeShardSpend(spends, { maxPages: 7 });
    assert.deepStrictEqual(merged.exceeds, []);
    assert.strictEqual(merged.status, "WITHIN");
});

// ---- B9: exhaustion -> PARTIAL/UNKNOWN, UNVERIFIED/NOT_TESTED, non-success, failures retained ----
test("B9: applyBudgetGate forces verification UNVERIFIED and completion PARTIAL on exhaustion", () => {
    const b = RunBudget.create({ maxPages: 1 });
    b.reserve("pages", 1);
    b.reserve("pages", 1); // exhausts
    const snap = b.snapshot();
    const draft = { verification: "VERIFIED", completion: "COMPLETE", outcomes: [{ id: "t1", status: "FAILED" }, { id: "t2", status: "PASSED" }] };
    const gated = applyBudgetGate(draft, snap);
    assert.strictEqual(gated.verification, "UNVERIFIED");
    assert.strictEqual(gated.completion, "PARTIAL");
    // real failures are retained, never upgraded to PASSED
    assert.strictEqual(gated.outcomes.find((o) => o.id === "t1").status, "FAILED");
});

test("B9: applyBudgetGate leaves a WITHIN budget's draft untouched", () => {
    const b = RunBudget.create({ maxPages: 5 });
    const snap = b.snapshot();
    const draft = { verification: "VERIFIED", completion: "COMPLETE", outcomes: [] };
    const gated = applyBudgetGate(draft, snap);
    assert.strictEqual(gated.verification, "VERIFIED");
    assert.strictEqual(gated.completion, "COMPLETE");
});

test("B9: exhausted status can never be green — status is EXHAUSTED whenever any reason was recorded", () => {
    const b = RunBudget.create({ maxProviderAttempts: 1 });
    b.reserve("providerAttempts", 1);
    const denied = b.reserve("providerAttempts", 1);
    assert.strictEqual(denied.ok, false);
    assert.strictEqual(b.snapshot().status, "EXHAUSTED");
});

// ---- broken-variant oracle: a deliberately broken budget must fail ----
test("broken variant (treating missing usage as zero) would wrongly report WITHIN -- guard against regressions", () => {
    const b = RunBudget.create({ maxTokensRun: 100 });
    const { token } = b.reserve("tokensRun", 100);
    b.settle(token, { missing: true });
    const snap = b.snapshot();
    // The real oracle: estimate must remain charged (100), not reset to 0.
    assert.strictEqual(snap.spent.tokensRun.estimated, 100);
    assert.notStrictEqual(snap.spent.tokensRun.estimated, 0);
});

console.log(`\n${passed} passed, ${failures} failed`);
if (failures > 0) process.exit(1);
