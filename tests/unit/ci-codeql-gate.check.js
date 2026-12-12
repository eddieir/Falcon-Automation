"use strict";

const assert = require("assert");
const { classify, classifyAll, REASONS } = require("../../scripts/ci/codeql-gate");

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    process.stdout.write(`ok - ${name}\n`);
}

test("success with full language coverage -> PASS", () => {
    const r = classify({
        status: "completed",
        conclusion: "success",
        headSha: "abc",
        expectedSha: "abc",
        languages: ["javascript-typescript", "actions"],
        expectedLanguages: ["javascript-typescript", "actions"],
    });
    assert.strictEqual(r.verdict, "PASS");
    assert.strictEqual(r.reason, REASONS.FULL_PASS);
});

test("neutral with 'configurations not found' -> FAIL/NEUTRAL_CONFIG_NOT_FOUND, never PASS", () => {
    const r = classify({
        status: "completed",
        conclusion: "neutral",
        headSha: "abc",
        expectedSha: "abc",
        output: { title: "CodeQL", summary: "2 configurations not found" },
    });
    assert.strictEqual(r.verdict, "FAIL");
    assert.strictEqual(r.reason, REASONS.NEUTRAL_CONFIG_NOT_FOUND);
});

test("generic neutral -> FAIL/NEUTRAL", () => {
    const r = classify({ status: "completed", conclusion: "neutral", headSha: "abc", expectedSha: "abc", output: {} });
    assert.strictEqual(r.verdict, "FAIL");
    assert.strictEqual(r.reason, REASONS.NEUTRAL);
});

test("skipped -> FAIL/SKIPPED, never PASS", () => {
    const r = classify({ status: "completed", conclusion: "skipped", headSha: "abc", expectedSha: "abc" });
    assert.strictEqual(r.verdict, "FAIL");
    assert.strictEqual(r.reason, REASONS.SKIPPED);
});

test("failure -> FAIL/FAILURE", () => {
    const r = classify({ status: "completed", conclusion: "failure", headSha: "abc", expectedSha: "abc" });
    assert.strictEqual(r.verdict, "FAIL");
    assert.strictEqual(r.reason, REASONS.FAILURE);
});

test("stale SHA with success conclusion -> FAIL/STALE (success against wrong commit proves nothing)", () => {
    const r = classify({ status: "completed", conclusion: "success", headSha: "old-sha", expectedSha: "new-sha" });
    assert.strictEqual(r.verdict, "FAIL");
    assert.strictEqual(r.reason, REASONS.STALE);
});

test("missing check entirely -> FAIL/MISSING", () => {
    const r = classify(null);
    assert.strictEqual(r.verdict, "FAIL");
    assert.strictEqual(r.reason, REASONS.MISSING);

    const r2 = classify({ expectedSha: "abc" }); // no headSha at all
    assert.strictEqual(r2.verdict, "FAIL");
    assert.strictEqual(r2.reason, REASONS.MISSING);
});

test("partial language coverage -> FAIL/PARTIAL_LANGUAGE", () => {
    const r = classify({
        status: "completed",
        conclusion: "success",
        headSha: "abc",
        expectedSha: "abc",
        languages: ["actions"],
        expectedLanguages: ["javascript-typescript", "actions"],
    });
    assert.strictEqual(r.verdict, "FAIL");
    assert.strictEqual(r.reason, REASONS.PARTIAL_LANGUAGE);
    assert.deepStrictEqual(r.missing, ["javascript-typescript"]);
});

test("not completed (in_progress/queued) -> FAIL/NOT_COMPLETED", () => {
    const r = classify({ status: "in_progress", conclusion: null, headSha: "abc", expectedSha: "abc" });
    assert.strictEqual(r.verdict, "FAIL");
    assert.strictEqual(r.reason, REASONS.NOT_COMPLETED);
});

test("cancelled / timed_out / action_required are all FAIL, never PASS", () => {
    for (const conclusion of ["cancelled", "timed_out", "action_required"]) {
        const r = classify({ status: "completed", conclusion, headSha: "abc", expectedSha: "abc" });
        assert.strictEqual(r.verdict, "FAIL", conclusion);
    }
});

test("classifyAll: empty/missing entries -> FAIL/MISSING, not an implicit pass", () => {
    const r = classifyAll([], "abc", ["actions"]);
    assert.strictEqual(r.verdict, "FAIL");
    assert.strictEqual(r.reason, REASONS.MISSING);

    const r2 = classifyAll(undefined, "abc", ["actions"]);
    assert.strictEqual(r2.verdict, "FAIL");
});

test("classifyAll: one neutral entry among passes fails the whole gate", () => {
    const entries = [
        { status: "completed", conclusion: "success", headSha: "abc", languages: ["actions"] },
        { status: "completed", conclusion: "neutral", headSha: "abc", output: { summary: "configurations not found" } },
    ];
    const r = classifyAll(entries, "abc", ["actions"]);
    assert.strictEqual(r.verdict, "FAIL");
});

test("classifyAll: all pass -> PASS", () => {
    const entries = [
        { status: "completed", conclusion: "success", headSha: "abc", languages: ["actions"] },
        { status: "completed", conclusion: "success", headSha: "abc", languages: ["actions"] },
    ];
    const r = classifyAll(entries, "abc", ["actions"]);
    assert.strictEqual(r.verdict, "PASS");
});

process.stdout.write(`\n${passed} passing\n`);
