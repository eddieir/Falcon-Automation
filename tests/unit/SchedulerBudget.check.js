"use strict";

/**
 * SchedulerBudget.check.js — Scheduler.runBounded's additive `budget` option
 * (RunBudget integration, #91 B5/B9). Plain node + assert, exits non-zero on
 * failure.
 */

const assert = require("assert");
const { runBounded } = require("../../src/core/parallel/Scheduler");
const { RunBudget } = require("../../src/core/parallel/RunBudget");

let failures = 0;
let passed = 0;
const cases = [];
function test(name, fn) {
    cases.push({ name, fn });
}

test("default behavior unchanged: no budget option runs every item", async () => {
    const items = [1, 2, 3, 4];
    const results = await runBounded(items, 2, async (x) => x * 2);
    assert.strictEqual(results.filter((r) => r.status === "done").length, 4);
});

test("exhausted budget: lanes stop starting new items once the cap is hit, never marked PASSED/done beyond the cap", async () => {
    const budget = RunBudget.create({ maxPages: 2 });
    const items = [1, 2, 3, 4, 5];
    const results = await runBounded(items, 3, async (x) => x, { budget });
    const done = results.filter((r) => r.status === "done").length;
    const notStarted = results.filter((r) => r.status === "not-started").length;
    assert.strictEqual(done, 2);
    assert.strictEqual(notStarted, 3);
    assert.strictEqual(budget.snapshot().status, "EXHAUSTED");
});

test("exhausted budget never produces a false 'done' for an item past the cap", async () => {
    const budget = RunBudget.create({ maxPages: 1 });
    const items = [1, 2, 3];
    const results = await runBounded(items, 3, async (x) => x, { budget });
    assert.strictEqual(results.filter((r) => r.status === "done").length, 1);
    for (const r of results) assert.notStrictEqual(r.status, "passed");
});

test("deadline exceeded stops new lane starts (existing behavior preserved, budget absent)", async () => {
    let now = 0;
    const clock = () => now;
    const items = [1, 2, 3, 4];
    const resultsPromise = runBounded(items, 1, async (x) => { now = 1000; return x; }, { deadline: 500, now: clock });
    const results = await resultsPromise;
    assert.ok(results.some((r) => r.status === "not-started"));
});

test("budget settle() is called exactly once per completed item (no double counting on success path)", async () => {
    const budget = RunBudget.create({ maxPages: 10 });
    await runBounded([1, 2, 3], 2, async (x) => x, { budget });
    const snap = budget.snapshot();
    assert.strictEqual(snap.spent.pages.observed, 3);
    assert.strictEqual(snap.spent.pages.estimated, 0);
});

test("budget settle() still resolves (observed) on a failing task, not leaking the reservation", async () => {
    const budget = RunBudget.create({ maxPages: 10 });
    const results = await runBounded([1, 2], 2, async () => { throw new Error("boom"); }, { budget });
    assert.strictEqual(results.every((r) => r.status === "failed"), true);
    const snap = budget.snapshot();
    assert.strictEqual(snap.spent.pages.observed, 2);
    assert.strictEqual(snap.spent.pages.estimated, 0); // no leaked/open reservation
});

test("broken variant guard: a scheduler that ignored `budget` entirely would run all 5 items -- the real contract must not", async () => {
    const budget = RunBudget.create({ maxPages: 2 });
    const results = await runBounded([1, 2, 3, 4, 5], 5, async (x) => x, { budget });
    const done = results.filter((r) => r.status === "done").length;
    assert.notStrictEqual(done, 5);
    assert.strictEqual(done, 2);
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
