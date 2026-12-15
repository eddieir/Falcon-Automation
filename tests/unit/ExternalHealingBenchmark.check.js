"use strict";

const assert = require("assert");
const Scorer = require("../../src/core/locator/ExternalHealingScorer");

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

function baseCase(overrides = {}) {
    return {
        id: "case-1",
        app: { name: "App A", version: "1.0.0", fixturePath: "./fixtures/app-a" },
        mutation: "id-only-change",
        expectedOutcome: "correct_heal",
        holdout: false,
        reviewers: ["reviewer-a", "reviewer-b"],
        ...overrides,
    };
}

// --- expected labels required ---

check("loadManifest rejects a case missing expectedOutcome", () => {
    const manifest = { schemaVersion: 1, cases: [baseCase({ expectedOutcome: undefined })] };
    assert.throws(() => Scorer.loadManifest(manifest), Scorer.ManifestError);
});

check("loadManifest rejects an invalid expectedOutcome value", () => {
    const manifest = { schemaVersion: 1, cases: [baseCase({ expectedOutcome: "false_heal" })] };
    assert.throws(() => Scorer.loadManifest(manifest), /expectedOutcome/);
});

check("loadManifest rejects a case missing holdout", () => {
    const manifest = { schemaVersion: 1, cases: [baseCase({ holdout: undefined })] };
    assert.throws(() => Scorer.loadManifest(manifest), Scorer.ManifestError);
});

check("loadManifest rejects a case with neither fixturePath nor url", () => {
    const manifest = { schemaVersion: 1, cases: [baseCase({ app: { name: "App A", version: "1.0.0" } })] };
    assert.throws(() => Scorer.loadManifest(manifest), /fixturePath/);
});

check("loadManifest rejects a case missing app.version", () => {
    const manifest = { schemaVersion: 1, cases: [baseCase({ app: { name: "App A", fixturePath: "./f" } })] };
    assert.throws(() => Scorer.loadManifest(manifest), /version/);
});

check("loadManifest rejects a duplicate case id", () => {
    const manifest = { schemaVersion: 1, cases: [baseCase(), baseCase()] };
    assert.throws(() => Scorer.loadManifest(manifest), /duplicate/);
});

check("loadManifest rejects a wrong schemaVersion", () => {
    assert.throws(() => Scorer.loadManifest({ schemaVersion: 2, cases: [] }), Scorer.ManifestError);
});

check("loadManifest accepts zero cases (not a manifest error)", () => {
    const { cases } = Scorer.loadManifest({ schemaVersion: 1, cases: [] });
    assert.strictEqual(cases.length, 0);
});

// --- reviewer flag: absence is flagged, never a hard rejection ---

check(">=2 distinct reviewers: reviewerFlag is false", () => {
    const { cases } = Scorer.loadManifest({ schemaVersion: 1, cases: [baseCase({ reviewers: ["a", "b"] })] });
    assert.strictEqual(cases[0].reviewerFlag, false);
});

check("fewer than 2 distinct reviewers is flagged, not rejected", () => {
    const { cases } = Scorer.loadManifest({ schemaVersion: 1, cases: [baseCase({ reviewers: ["a"] })] });
    assert.strictEqual(cases.length, 1);
    assert.strictEqual(cases[0].reviewerFlag, true);
});

check("duplicate reviewer ids do not count as 2 distinct reviewers", () => {
    const { cases } = Scorer.loadManifest({ schemaVersion: 1, cases: [baseCase({ reviewers: ["a", "a"] })] });
    assert.strictEqual(cases[0].reviewerFlag, true);
});

check("empty reviewers array is flagged", () => {
    const { cases } = Scorer.loadManifest({ schemaVersion: 1, cases: [baseCase({ reviewers: [] })] });
    assert.strictEqual(cases[0].reviewerFlag, true);
});

// --- classification: mislabelled expectations count as incorrect ---

check("classify: correct_heal matching expected correct_heal -> correct", () => {
    assert.strictEqual(Scorer.classify("correct_heal", "correct_heal"), "correct");
});

check("classify: refused matching expected refuse -> refused", () => {
    assert.strictEqual(Scorer.classify("refused", "refuse"), "refused");
});

check("classify: no_candidate matching expected no_candidate -> no_candidate", () => {
    assert.strictEqual(Scorer.classify("no_candidate", "no_candidate"), "no_candidate");
});

check("classify: false_heal is always incorrect, regardless of expectation", () => {
    assert.strictEqual(Scorer.classify("false_heal", "correct_heal"), "incorrect");
    assert.strictEqual(Scorer.classify("false_heal", "refuse"), "incorrect");
});

check("classify: mislabelled expectation (expected correct_heal, actually refused) -> incorrect", () => {
    assert.strictEqual(Scorer.classify("refused", "correct_heal"), "incorrect");
});

check("classify: mislabelled expectation (expected refuse, actually correct_heal) -> incorrect", () => {
    assert.strictEqual(Scorer.classify("correct_heal", "refuse"), "incorrect");
});

check("classify: mislabelled expectation (expected no_candidate, actually correct_heal) -> incorrect", () => {
    assert.strictEqual(Scorer.classify("correct_heal", "no_candidate"), "incorrect");
});

check("classify: rejects an unknown actual outcome", () => {
    assert.throws(() => Scorer.classify("bogus", "correct_heal"), Scorer.ManifestError);
});

check("classify: rejects an unknown expected outcome", () => {
    assert.throws(() => Scorer.classify("correct_heal", "bogus"), Scorer.ManifestError);
});

// --- aggregate: denominators, "no observations", holdout separation ---

check("aggregate on zero rows reports no observations, not zero rates", () => {
    const report = Scorer.aggregate([]);
    assert.strictEqual(report.tuning.total.n, 0);
    assert.strictEqual(report.tuning.total.rates.correct.rate, null);
    assert.strictEqual(report.tuning.total.rates.correct.note, "no observations");
    assert.strictEqual(report.holdout.total.n, 0);
    assert.strictEqual(report.holdout.total.rates.correct.note, "no observations");
});

check("aggregate: denominators equal the case count in scope, numerators equal the bucket count", () => {
    const rows = [
        { appName: "App A", holdout: false, bucket: "correct" },
        { appName: "App A", holdout: false, bucket: "correct" },
        { appName: "App A", holdout: false, bucket: "incorrect" },
        { appName: "App A", holdout: false, bucket: "refused" },
    ];
    const report = Scorer.aggregate(rows);
    assert.strictEqual(report.tuning.total.n, 4);
    assert.deepStrictEqual(report.tuning.total.rates.correct, { num: 2, den: 4, rate: 0.5 });
    assert.deepStrictEqual(report.tuning.total.rates.incorrect, { num: 1, den: 4, rate: 0.25 });
    assert.deepStrictEqual(report.tuning.total.rates.refused, { num: 1, den: 4, rate: 0.25 });
    assert.deepStrictEqual(report.tuning.total.rates.no_candidate, { num: 0, den: 4, rate: 0 });
});

check("aggregate: per-app denominators are scoped to that app only, not the total", () => {
    const rows = [
        { appName: "App A", holdout: false, bucket: "correct" },
        { appName: "App A", holdout: false, bucket: "correct" },
        { appName: "App B", holdout: false, bucket: "incorrect" },
    ];
    const report = Scorer.aggregate(rows);
    assert.strictEqual(report.tuning.byApp["App A"].n, 2);
    assert.strictEqual(report.tuning.byApp["App A"].counts.correct, 2);
    assert.strictEqual(report.tuning.byApp["App B"].n, 1);
    assert.strictEqual(report.tuning.byApp["App B"].counts.incorrect, 1);
    // total must still be the sum across apps, never an app's own count.
    assert.strictEqual(report.tuning.total.n, 3);
});

check("aggregate: holdout rows never leak into the tuning report", () => {
    const rows = [
        { appName: "App A", holdout: false, bucket: "correct" },
        { appName: "App A", holdout: true, bucket: "incorrect" },
    ];
    const report = Scorer.aggregate(rows);
    assert.strictEqual(report.tuning.total.n, 1);
    assert.strictEqual(report.tuning.total.counts.correct, 1);
    assert.strictEqual(report.tuning.total.counts.incorrect, 0);
    assert.strictEqual(report.holdout.total.n, 1);
    assert.strictEqual(report.holdout.total.counts.incorrect, 1);
    assert.strictEqual(report.holdout.total.counts.correct, 0);
});

check("aggregate: tuning rows never leak into the holdout report", () => {
    const rows = [
        { appName: "App A", holdout: true, bucket: "correct" },
        { appName: "App A", holdout: false, bucket: "incorrect" },
    ];
    const report = Scorer.aggregate(rows);
    assert.strictEqual(report.holdout.total.n, 1);
    assert.strictEqual(report.holdout.total.counts.correct, 1);
    assert.strictEqual(report.tuning.total.n, 1);
    assert.strictEqual(report.tuning.total.counts.incorrect, 1);
});

check("aggregate: a holdout-only app does not appear with a 0-row byApp entry in tuning", () => {
    const rows = [{ appName: "App Z", holdout: true, bucket: "correct" }];
    const report = Scorer.aggregate(rows);
    assert.strictEqual(Object.hasOwn(report.tuning.byApp, "App Z"), false);
    assert.strictEqual(report.holdout.byApp["App Z"].n, 1);
});

// --- determinism ---

check("aggregate is deterministic: same rows produce byte-identical JSON twice", () => {
    const rows = [
        { appName: "App B", holdout: false, bucket: "correct" },
        { appName: "App A", holdout: true, bucket: "refused" },
        { appName: "App A", holdout: false, bucket: "incorrect" },
    ];
    const first = JSON.stringify(Scorer.aggregate(rows));
    const second = JSON.stringify(Scorer.aggregate([...rows]));
    assert.strictEqual(first, second);
});

check("classify is a pure function: repeated calls with the same inputs agree", () => {
    for (let i = 0; i < 50; i++) {
        assert.strictEqual(Scorer.classify("refused", "refuse"), "refused");
        assert.strictEqual(Scorer.classify("correct_heal", "no_candidate"), "incorrect");
    }
});

// --- network opt-in flagging at the manifest level ---

check("a case naming only app.url is marked remote; a case with fixturePath is not", () => {
    const manifest = {
        schemaVersion: 1,
        cases: [
            baseCase({ id: "local-case" }),
            baseCase({ id: "remote-case", app: { name: "App A", version: "1.0.0", url: "https://example.invalid/app" } }),
        ],
    };
    const { cases } = Scorer.loadManifest(manifest);
    assert.strictEqual(cases.find((c) => c.id === "local-case").remote, false);
    assert.strictEqual(cases.find((c) => c.id === "remote-case").remote, true);
});

process.stdout.write(`\n${failures === 0 ? "PASS" : "FAIL"}: ExternalHealingBenchmark.check.js (${failures} failing)\n`);
if (failures > 0) process.exit(1);
