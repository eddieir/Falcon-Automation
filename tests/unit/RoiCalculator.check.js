"use strict";

const assert = require("assert");
const Roi = require("../../tools/roi-calculator");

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

function baseInput(overrides = {}) {
    const defaults = {
        setupHours: { value: 20, label: "assumption" },
        hourlyRate: { value: 50, label: "assumption" },
        maintenanceHoursPerMonth: { value: 5, label: "assumption" },
        computeCostPerMonth: { value: 100, label: "assumption" },
        llmCostPerRun: { value: 0.05, label: "assumption" },
        runsPerMonth: { value: 1000, label: "assumption" },
        falseRepairRatePercent: { value: 2, label: "assumption" },
        falseRepairCostEach: { value: 10, label: "assumption" },
        reviewMinutesPerRun: { value: 1, label: "assumption" },
        supportCostPerMonth: { value: 50, label: "assumption" },
        baselineMonthlyCost: { value: 5000, label: "assumption" },
        rampMonths: { value: 1, label: "assumption" },
        amortizeMonths: { value: 12, label: "assumption" },
    };
    const merged = { ...defaults };
    for (const [k, v] of Object.entries(overrides)) {
        merged[k] = v;
    }
    return merged;
}

// --- positive cases ---
check("positive: valid labeled input produces a result with scenarios", () => {
    const result = Roi.calculate(baseInput());
    assert.strictEqual(result.ok, true);
    assert.ok(result.scenarios.low && result.scenarios.base && result.scenarios.high);
    assert.strictEqual(typeof result.scenarios.base.totalMonthlyCost, "number");
});

check("positive: low/base/high sensitivity ordering (cost rises with variance)", () => {
    const result = Roi.calculate(baseInput());
    assert.ok(result.scenarios.low.totalMonthlyCost <= result.scenarios.base.totalMonthlyCost);
    assert.ok(result.scenarios.base.totalMonthlyCost <= result.scenarios.high.totalMonthlyCost);
});

check("positive: positive net benefit yields an ROI claim, not the no-claim message", () => {
    const result = Roi.calculate(baseInput({ baselineMonthlyCost: { value: 50000, label: "assumption" } }));
    assert.ok(result.scenarios.base.hasPositiveNetBenefit);
    assert.ok(/positive net monthly benefit/.test(result.claim));
});

check("positive: all-observed inputs are reported as observed, not forecast", () => {
    const observedInput = {};
    for (const [k, v] of Object.entries(baseInput())) observedInput[k] = { value: v.value, label: "observed" };
    const result = Roi.calculate(observedInput);
    assert.strictEqual(result.allObserved, true);
    assert.strictEqual(result.provenance, "All inputs are labeled observed.");
});

check("positive: mixed labels are reported as forecast, not observed", () => {
    const result = Roi.calculate(baseInput());
    assert.strictEqual(result.allObserved, false);
    assert.ok(/forecast, not observed/.test(result.provenance));
});

// --- negative cases ---
check("negative: missing a required field is rejected", () => {
    const input = baseInput();
    delete input.hourlyRate;
    const result = Roi.calculate(input);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, "VALIDATION_FAILED");
});

check("negative: negative numeric value is rejected", () => {
    const result = Roi.calculate(baseInput({ hourlyRate: { value: -10, label: "assumption" } }));
    assert.strictEqual(result.ok, false);
});

check("negative: NaN numeric value is rejected", () => {
    const result = Roi.calculate(baseInput({ hourlyRate: { value: NaN, label: "assumption" } }));
    assert.strictEqual(result.ok, false);
});

check("negative: Infinity numeric value is rejected", () => {
    const result = Roi.calculate(baseInput({ computeCostPerMonth: { value: Infinity, label: "assumption" } }));
    assert.strictEqual(result.ok, false);
});

check("negative: invalid label is rejected", () => {
    const result = Roi.calculate(baseInput({ hourlyRate: { value: 50, label: "guess" } }));
    assert.strictEqual(result.ok, false);
});

check("negative: non-object input is rejected without throwing", () => {
    assert.strictEqual(Roi.calculate(null).ok, false);
    assert.strictEqual(Roi.calculate("nope").ok, false);
    assert.strictEqual(Roi.calculate(42).ok, false);
});

// --- boundary / divide-by-zero safety ---
check("boundary: zero totalMonthlyCost yields null roiPercent, never Infinity/NaN", () => {
    const zeroed = baseInput();
    for (const key of [
        "maintenanceHoursPerMonth",
        "computeCostPerMonth",
        "llmCostPerRun",
        "falseRepairRatePercent",
        "reviewMinutesPerRun",
        "supportCostPerMonth",
        "setupHours",
    ]) {
        zeroed[key] = { value: 0, label: "assumption" };
    }
    const result = Roi.calculate(zeroed);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.scenarios.base.totalMonthlyCost, 0);
    assert.strictEqual(result.scenarios.base.roiPercent, null);
    assert.strictEqual(result.scenarios.base.paybackMonths, null);
});

check("boundary: zero amortizeMonths does not throw and does not produce Infinity", () => {
    const result = Roi.calculate(baseInput({ amortizeMonths: { value: 0, label: "assumption" } }));
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.scenarios.base.breakdown.setupCostAmortizedMonthly, 0);
    assert.ok(Number.isFinite(result.scenarios.base.totalMonthlyCost));
});

check("boundary: no positive net benefit produces the no-claim message, not an ROI number", () => {
    const result = Roi.calculate(baseInput({ baselineMonthlyCost: { value: 0, label: "assumption" } }));
    assert.strictEqual(result.scenarios.base.hasPositiveNetBenefit, false);
    assert.strictEqual(result.claim, "No ROI claim: the base case does not show a positive net benefit with these inputs.");
});

check("boundary: safeDiv never returns Infinity/NaN", () => {
    assert.strictEqual(Roi.safeDiv(10, 0), null);
    assert.strictEqual(Roi.safeDiv(0, 0), null);
    assert.strictEqual(Roi.safeDiv(10, 2), 5);
});

// --- CLI parsing ---
check("CLI: parseCliArgs handles flags and positional args", () => {
    const parsed = Roi.parseCliArgs(["--hourlyRate", "50", "--hourlyRateLabel", "assumption", "positional"]);
    assert.strictEqual(parsed.hourlyRate, "50");
    assert.strictEqual(parsed.hourlyRateLabel, "assumption");
    assert.deepStrictEqual(parsed._, ["positional"]);
});

check("CLI: buildInputFromFlags produces a labeled raw-input object", () => {
    const args = Roi.parseCliArgs(["--hourlyRate", "50", "--hourlyRateLabel", "observed"]);
    const raw = Roi.buildInputFromFlags(args);
    assert.deepStrictEqual(raw.hourlyRate, { value: 50, label: "observed" });
});

process.stdout.write(`\n${failures === 0 ? "PASS" : "FAIL"}: RoiCalculator.check.js (${failures} failing)\n`);
if (failures > 0) process.exit(1);
