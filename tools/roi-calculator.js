"use strict";

/**
 * tools/roi-calculator.js — ROI / TCO estimator (#97).
 *
 * Pure functions + a thin CLI. No network access. Every numeric input must
 * carry an explicit `label` of "assumption" | "customer-verified" | "observed"
 * (LABELS below). The output is only ever described as "observed" when every
 * input that feeds it is labeled "observed"; otherwise every result is
 * annotated "forecast, not observed" so a projection is never confused with
 * a measured outcome.
 *
 * Scope covered by the estimate: time-to-value (ramp), one-time setup,
 * ongoing maintenance, compute, LLM call cost, false-repair cost, human
 * review time, and support cost — compared against a caller-supplied
 * baseline (pre-Falcon) monthly cost.
 *
 * Safety rules (acceptance criteria):
 *  - negative or NaN numeric inputs are rejected (validate() returns ok:false).
 *  - every division is guarded: a zero denominator yields `null`, never
 *    Infinity/NaN.
 *  - no ROI/benefit claim is produced when net benefit is not strictly
 *    positive; the output says so explicitly instead of a percentage.
 */

const LABELS = Object.freeze(["assumption", "customer-verified", "observed"]);

// field: [required, default label hint shown in CLI help]
const NUMERIC_FIELDS = [
    "setupHours",
    "hourlyRate",
    "maintenanceHoursPerMonth",
    "computeCostPerMonth",
    "llmCostPerRun",
    "runsPerMonth",
    "falseRepairRatePercent",
    "falseRepairCostEach",
    "reviewMinutesPerRun",
    "supportCostPerMonth",
    "baselineMonthlyCost",
    "rampMonths",
    "amortizeMonths",
];

function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isFiniteNonNegative(v) {
    return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/**
 * Validate the raw input object. Each numeric field must be supplied as
 * { value: number>=0, label: one of LABELS }. Returns a normalized
 * `fields` map plus an overall `allObserved` flag on success.
 */
function validate(raw) {
    if (!isPlainObject(raw)) return { ok: false, reason: "INPUT_INVALID", detail: "input must be an object" };
    const fields = {};
    const errors = [];
    let allObserved = true;
    for (const name of NUMERIC_FIELDS) {
        const entry = raw[name];
        if (entry === undefined) {
            errors.push(`${name}: missing`);
            continue;
        }
        if (!isPlainObject(entry)) {
            errors.push(`${name}: must be { value, label }`);
            continue;
        }
        const { value, label } = entry;
        if (!isFiniteNonNegative(value)) {
            errors.push(`${name}: value must be a finite number >= 0 (got ${JSON.stringify(value)})`);
            continue;
        }
        if (!LABELS.includes(label)) {
            errors.push(`${name}: label must be one of ${LABELS.join("|")} (got ${JSON.stringify(label)})`);
            continue;
        }
        fields[name] = { value, label };
        if (label !== "observed") allObserved = false;
    }
    if (errors.length > 0) return { ok: false, reason: "VALIDATION_FAILED", detail: errors };
    return { ok: true, fields, allObserved };
}

/** Guarded division: never returns Infinity/NaN; returns null when denominator is 0. */
function safeDiv(numerator, denominator) {
    if (!Number.isFinite(denominator) || denominator === 0) return null;
    const result = numerator / denominator;
    return Number.isFinite(result) ? result : null;
}

/**
 * Compute one scenario (low|base|high) by applying `variancePercent` to the
 * cost-driving fields (not to the baseline, setup, or ramp fields — those
 * are varied by the caller explicitly if desired).
 */
function computeScenario(fields, variancePercent) {
    const factor = 1 + variancePercent / 100;
    const v = (name) => fields[name].value;

    const maintenanceCost = v("maintenanceHoursPerMonth") * v("hourlyRate") * factor;
    const computeCost = v("computeCostPerMonth") * factor;
    const llmCost = v("llmCostPerRun") * v("runsPerMonth") * factor;
    const falseRepairCost = (v("falseRepairRatePercent") / 100) * v("runsPerMonth") * v("falseRepairCostEach") * factor;
    const reviewCost = (v("reviewMinutesPerRun") / 60) * v("runsPerMonth") * v("hourlyRate") * factor;
    const supportCost = v("supportCostPerMonth") * factor;

    const setupCostTotal = v("setupHours") * v("hourlyRate");
    const amortizeMonths = v("amortizeMonths");
    const setupCostAmortizedMonthly = safeDiv(setupCostTotal, amortizeMonths) || 0;

    const monthlyFalconCost = maintenanceCost + computeCost + llmCost + falseRepairCost + reviewCost + supportCost;
    const totalMonthlyCost = monthlyFalconCost + setupCostAmortizedMonthly;

    const baselineMonthlyCost = v("baselineMonthlyCost");
    const netBenefitMonthly = baselineMonthlyCost - totalMonthlyCost;

    const roiPercent = safeDiv(netBenefitMonthly, totalMonthlyCost);
    const roiPercentScaled = roiPercent === null ? null : roiPercent * 100;
    const paybackMonths =
        netBenefitMonthly > 0 && setupCostTotal > 0 ? safeDiv(setupCostTotal, netBenefitMonthly) : null;

    return {
        variancePercent,
        breakdown: {
            maintenanceCost,
            computeCost,
            llmCost,
            falseRepairCost,
            reviewCost,
            supportCost,
            setupCostAmortizedMonthly,
        },
        monthlyFalconCost,
        totalMonthlyCost,
        baselineMonthlyCost,
        netBenefitMonthly,
        roiPercent: roiPercentScaled,
        paybackMonths,
        hasPositiveNetBenefit: netBenefitMonthly > 0,
    };
}

/**
 * @param {object} raw labeled input object (see validate()).
 * @param {{sensitivityPercent?:number}} [opts] variance applied for the
 *   low/high scenarios around the base case (default 20).
 */
function calculate(raw, opts = {}) {
    const validated = validate(raw);
    if (!validated.ok) return validated;
    const sensitivityPercent = Number.isFinite(opts.sensitivityPercent) && Math.abs(opts.sensitivityPercent) <= 100 ? Math.abs(opts.sensitivityPercent) : 20;

    const scenarios = {
        low: computeScenario(validated.fields, -sensitivityPercent),
        base: computeScenario(validated.fields, 0),
        high: computeScenario(validated.fields, sensitivityPercent),
    };

    const rampMonths = validated.fields.rampMonths.value;
    const timeToValue = {
        rampMonths,
        note: "Time-to-value is the caller-supplied ramp estimate; Falcon does not measure organizational ramp time.",
    };

    const claim = scenarios.base.hasPositiveNetBenefit
        ? `Base case projects a positive net monthly benefit of ${scenarios.base.netBenefitMonthly.toFixed(2)}.`
        : "No ROI claim: the base case does not show a positive net benefit with these inputs.";

    const provenance = validated.allObserved
        ? "All inputs are labeled observed."
        : "forecast, not observed: one or more inputs are labeled assumption or customer-verified, not measured.";

    return {
        ok: true,
        inputs: validated.fields,
        allObserved: validated.allObserved,
        provenance,
        timeToValue,
        scenarios,
        claim,
    };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
    const out = { _: [] };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg.startsWith("--")) {
            const key = arg.slice(2);
            const next = argv[i + 1];
            if (next !== undefined && !next.startsWith("--")) {
                out[key] = next;
                i++;
            } else {
                out[key] = "true";
            }
        } else {
            out._.push(arg);
        }
    }
    return out;
}

/** Build a labeled raw-input object from flat CLI flags: --<field> <num> --<field>Label <label>. */
function buildInputFromFlags(args) {
    const raw = {};
    for (const name of NUMERIC_FIELDS) {
        if (args[name] === undefined) continue;
        const value = Number(args[name]);
        const label = args[`${name}Label`];
        raw[name] = { value, label };
    }
    return raw;
}

function loadJsonInput(args) {
    const fs = require("fs");
    if (args.input) {
        return JSON.parse(fs.readFileSync(args.input, "utf8"));
    }
    if (args.json) {
        return JSON.parse(args.json);
    }
    return null;
}

function main(argv) {
    const Logger = require("../utils/Logger");
    const args = parseCliArgs(argv);
    let raw;
    try {
        raw = loadJsonInput(args) || buildInputFromFlags(args);
    } catch (e) {
        Logger.error(`roi-calculator: invalid --json/--input: ${e && e.name ? e.name : "Error"} (details withheld; input may contain secrets)`);
        process.exitCode = 1;
        return;
    }
    const sensitivityPercent = args.sensitivityPercent !== undefined ? Number(args.sensitivityPercent) : undefined;
    const result = calculate(raw, { sensitivityPercent });
    if (!result.ok) {
        Logger.error(`roi-calculator: ${result.reason}: ${JSON.stringify(result.detail)}`);
        process.exitCode = 1;
        return;
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (require.main === module) {
    main(process.argv.slice(2));
}

module.exports = {
    LABELS,
    NUMERIC_FIELDS,
    validate,
    safeDiv,
    computeScenario,
    calculate,
    parseCliArgs,
    buildInputFromFlags,
};
