"use strict";

const assert = require("assert");
const Scorecard = require("../../tools/cross-product-scorecard");

let failures = 0;
function check(label, fn) {
    try {
        fn();
        process.stdout.write(`ok - ${label}\n`);
    } catch (e) {
        failures++;
        process.stdout.write(`FAIL - ${label}: ${e.stack}\n`);
    }
}

function baseRecord(overrides = {}) {
    return {
        workloadId: "locator-change-1",
        mode: "automated",
        run: 1,
        outcome: "PASS",
        repairAttempted: true,
        repairCorrect: true,
        wrongAction: false,
        objectivelyFailed: false,
        reportedPassed: true,
        expectedRefusal: false,
        operatorMinutes: 0,
        costUsd: 0,
        ...overrides,
    };
}

function baseToolEntry(overrides = {}) {
    return {
        tool: "Falcon",
        toolVersion: "1.1.2",
        date: "2026-12-01",
        environment: "macOS, Chromium 120, local",
        fixtureRevision: "d11c9e2",
        costUsd: 0,
        records: [baseRecord()],
        ...overrides,
    };
}

// --- disclosure requirements ---

for (const field of Scorecard.REQUIRED_TOOL_FIELDS) {
    check(`buildScorecard rejects a tool entry missing "${field}"`, () => {
        const entry = baseToolEntry();
        delete entry[field];
        assert.throws(() => Scorecard.buildScorecard({ tools: [entry] }), Scorecard.ScorecardError);
    });
}

check("buildScorecard rejects a tool entry with no records", () => {
    const entry = baseToolEntry({ records: [] });
    assert.throws(() => Scorecard.buildScorecard({ tools: [entry] }), /at least one record/);
});

check("buildScorecard rejects a negative cost", () => {
    const entry = baseToolEntry({ costUsd: -1 });
    assert.throws(() => Scorecard.buildScorecard({ tools: [entry] }), /costUsd/);
});

check("buildScorecard rejects a duplicate tool entry", () => {
    assert.throws(() => Scorecard.buildScorecard({ tools: [baseToolEntry(), baseToolEntry()] }), /duplicate/);
});

check("a fully disclosed tool entry scores successfully and carries its provenance", () => {
    const scorecard = Scorecard.buildScorecard({ tools: [baseToolEntry()] });
    assert.strictEqual(scorecard.rows.length, 1);
    assert.strictEqual(scorecard.rows[0].tool, "Falcon");
    assert.strictEqual(scorecard.rows[0].toolVersion, "1.1.2");
    assert.strictEqual(scorecard.rows[0].date, "2026-12-01");
    assert.strictEqual(scorecard.rows[0].environment, "macOS, Chromium 120, local");
    assert.strictEqual(scorecard.rows[0].fixtureRevision, "d11c9e2");
    assert.strictEqual(scorecard.rows[0].costUsd, 0);
    assert.strictEqual(scorecard.rows[0].status, "RUN");
});

// --- NOT TESTED defaults ---

check("Katalon, Testim, mabl and Healenium are NOT TESTED by default", () => {
    const scorecard = Scorecard.buildScorecard({ tools: [baseToolEntry()] });
    const names = scorecard.notTestedRows.map((r) => r.tool).sort();
    assert.deepStrictEqual(names, ["Healenium", "Katalon", "Testim", "mabl"]);
    for (const row of scorecard.notTestedRows) {
        assert.strictEqual(row.status, "NOT TESTED");
        assert.ok(row.reason && row.reason.length > 0);
    }
});

check("a tool that IS tested never also appears in notTestedRows", () => {
    const scorecard = Scorecard.buildScorecard({ tools: [baseToolEntry({ tool: "Katalon" })] });
    assert.ok(!scorecard.notTestedRows.some((r) => r.tool === "Katalon"));
    assert.ok(scorecard.rows.some((r) => r.tool === "Katalon"));
});

check("NOT TESTED is never scored as zero: it carries no metrics object at all", () => {
    const scorecard = Scorecard.buildScorecard({ tools: [baseToolEntry()] });
    const katalon = scorecard.notTestedRows.find((r) => r.tool === "Katalon");
    assert.ok(katalon);
    assert.strictEqual(Object.hasOwn(katalon, "healingPrecision"), false);
    assert.strictEqual(Object.hasOwn(katalon, "metrics"), false);
});

// --- fixture revision disclosure / comparability ---

check("tools on the same fixture revision are marked comparable", () => {
    const scorecard = Scorecard.buildScorecard({
        tools: [baseToolEntry({ tool: "Falcon" }), baseToolEntry({ tool: "Playwright", fixtureRevision: "d11c9e2" })],
    });
    assert.strictEqual(scorecard.comparable, true);
    assert.deepStrictEqual(scorecard.fixtureRevisions, ["d11c9e2"]);
});

check("tools on different fixture revisions are flagged not directly comparable, each keeping its own revision", () => {
    const scorecard = Scorecard.buildScorecard({
        tools: [baseToolEntry({ tool: "Falcon", fixtureRevision: "rev-a" }), baseToolEntry({ tool: "Playwright", fixtureRevision: "rev-b" })],
    });
    assert.strictEqual(scorecard.comparable, false);
    assert.deepStrictEqual(scorecard.fixtureRevisions, ["rev-a", "rev-b"]);
    assert.strictEqual(scorecard.rows.find((r) => r.tool === "Falcon").fixtureRevision, "rev-a");
    assert.strictEqual(scorecard.rows.find((r) => r.tool === "Playwright").fixtureRevision, "rev-b");
});

check("a missing fixtureRevision is rejected outright, never treated as an implicit shared revision", () => {
    const entry = baseToolEntry();
    delete entry.fixtureRevision;
    assert.throws(() => Scorecard.buildScorecard({ tools: [entry] }), /fixtureRevision/);
});

// --- markdown rendering never fabricates and never names a winner ---

check("renderMarkdown shows N/A for a NOT TESTED tool's metrics, not 0", () => {
    const scorecard = Scorecard.buildScorecard({ tools: [baseToolEntry()] });
    const markdown = Scorecard.renderMarkdown(scorecard);
    assert.ok(markdown.includes("Katalon"));
    assert.ok(/\| Katalon \|.*N\/A.*NOT TESTED/.test(markdown));
});

check("renderMarkdown discloses version, date, environment and cost for a scored tool", () => {
    const scorecard = Scorecard.buildScorecard({ tools: [baseToolEntry()] });
    const markdown = Scorecard.renderMarkdown(scorecard);
    assert.ok(markdown.includes("1.1.2"));
    assert.ok(markdown.includes("2026-12-01"));
    assert.ok(markdown.includes("macOS, Chromium 120, local"));
    assert.ok(markdown.includes("d11c9e2"));
});

check("renderMarkdown prints a real numerator/denominator, never \"undefined/undefined\"", () => {
    const scorecard = Scorecard.buildScorecard({ tools: [baseToolEntry()] });
    const markdown = Scorecard.renderMarkdown(scorecard);
    assert.ok(!markdown.includes("undefined"));
    assert.ok(markdown.includes("1/1"));
});

check("renderMarkdown never prints a winner declaration", () => {
    const scorecard = Scorecard.buildScorecard({ tools: [baseToolEntry()] });
    const markdown = Scorecard.renderMarkdown(scorecard);
    assert.ok(!/\bwinner\b/i.test(markdown));
    assert.ok(!/\bbest\b/i.test(markdown));
});

// --- empty input ---

check("buildScorecard with no tools reports only the default NOT TESTED rows", () => {
    const scorecard = Scorecard.buildScorecard({ tools: [] });
    assert.strictEqual(scorecard.rows.length, 0);
    assert.strictEqual(scorecard.notTestedRows.length, 4);
});

check("buildScorecard rejects a non-object input", () => {
    assert.throws(() => Scorecard.buildScorecard(null), Scorecard.ScorecardError);
});

process.stdout.write(`\n${failures === 0 ? "PASS" : "FAIL"}: CrossProductScorecard.check.js (${failures} failing)\n`);
if (failures > 0) process.exit(1);
