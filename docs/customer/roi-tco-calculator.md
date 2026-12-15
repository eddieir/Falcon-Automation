# ROI / TCO calculator (#97)

Status: implemented as a local, offline estimation tool. It is a forecasting
aid, not a certified financial model and not a compliance or legal
determination of any kind.

## What it is

`tools/roi-calculator.js` is a pure-function module plus a thin CLI that
estimates the monthly cost and potential net benefit of running Falcon
against a caller-supplied baseline (pre-Falcon) cost. It covers:

- time-to-value (ramp estimate),
- one-time setup cost (amortized over a caller-chosen number of months),
- ongoing maintenance hours,
- compute cost,
- LLM call cost,
- false-repair cost,
- human review time,
- support cost.

It performs no network access and reads only the JSON/flags the caller
supplies.

## Mandatory input labeling

Every numeric input must be supplied as `{ "value": <number>=0>, "label": "assumption" | "customer-verified" | "observed" }`.

- `assumption` — a value nobody has verified for this customer.
- `customer-verified` — the customer confirmed this value applies to them, but it has not been measured by Falcon.
- `observed` — Falcon (or the customer) actually measured this number from real usage.

The output's `provenance` field says `"All inputs are labeled observed."`
only when every field is `observed`. Otherwise it reads
`"forecast, not observed: ..."`. This wording is intentional: a projection
built from assumptions must never be presented as a measured result.

## Sensitivity analysis

`calculate()` always returns three scenarios — `low`, `base`, `high` — built
by varying cost-driving fields (maintenance, compute, LLM, false-repair,
review, support) by `±sensitivityPercent` (default 20%) around the base
case. The caller may pass a different `sensitivityPercent` via
`--sensitivityPercent` or the `opts` argument.

## Safety rules

- Negative, `NaN`, or non-finite numeric inputs are rejected with
  `{ ok: false, reason: "VALIDATION_FAILED" }` — never computed on silently.
- A missing required field or an invalid label value is likewise rejected.
- Every division is guarded (`safeDiv`): a zero denominator (e.g. zero total
  monthly cost, zero amortization period) returns `null`, never `Infinity`
  or `NaN`.
- `claim` only states a positive-benefit result when the base-case net
  benefit is strictly positive. Otherwise it reads:
  `"No ROI claim: the base case does not show a positive net benefit with these inputs."`

## CLI usage

```bash
# From a JSON file
node tools/roi-calculator.js --input my-inputs.json

# From an inline JSON string
node tools/roi-calculator.js --json '{"hourlyRate":{"value":50,"label":"assumption"}, ...}'

# From individual flags
node tools/roi-calculator.js --hourlyRate 50 --hourlyRateLabel assumption ...
```

The CLI exits non-zero on invalid input and prints the rejection reason via
`Logger.error` (no raw `console.log`), matching the rest of the Falcon CLI
surface.

## Illustrative example (unverified)

The following figures are **illustrative only** — not a claim about any
real customer, and not verified against any production deployment:

| Input | Value | Label |
|---|---|---|
| Setup hours | 20 | assumption |
| Hourly rate | $50 | assumption |
| Maintenance hours/month | 5 | assumption |
| Compute cost/month | $100 | assumption |
| LLM cost/run | $0.05 | assumption |
| Runs/month | 1000 | assumption |
| False-repair rate | 2% | assumption |
| False-repair cost each | $10 | assumption |
| Review minutes/run | 1 | assumption |
| Support cost/month | $50 | assumption |
| Baseline (pre-Falcon) monthly cost | $5000 | assumption |

With all inputs labeled `assumption`, the tool reports a `forecast, not
observed` provenance and a base-case net benefit — this is a projection
built entirely from unverified placeholder numbers, not a benchmark or a
customer result. Run the CLI yourself with your own labeled inputs to get a
number relevant to your situation.

## Limitations

- This tool does not measure anything; it only projects based on the
  numbers supplied to it.
- It does not model taxes, currency conversion, contractual terms, or
  organization-specific overhead beyond the fields listed above.
- It is not a substitute for a customer's own financial, tax, or legal
  review, and nothing here is a legal or compliance determination.
- Sensitivity bands are a simple symmetric percentage variance, not a
  statistical confidence interval.

## Tests

`tests/unit/RoiCalculator.check.js` (wired into `npm run test:unit`) covers
positive, negative, and boundary cases: valid labeled input, sensitivity
ordering, positive-benefit claim wording, all-observed vs. mixed-label
provenance, rejection of missing/negative/NaN/Infinity values and invalid
labels, divide-by-zero safety, the no-claim message when net benefit is not
positive, and CLI flag parsing.
