"use strict";

/** Argv checks that run before any other parsing: --help and unknown flags. */

const USAGE = `Usage: node falcon.js --url=<url> [options]
       node falcon.js --plan=<file> [options]
       node falcon.js merge --input=<dir> [--expect-total=N] [--expect-run-id=ID] [--expect-commit=SHA]
       node falcon.js preflight [--example]
       node falcon.js proposals list
       node falcon.js proposals show <key>

Run      --url= --plan= --save-plan= --single-page --repeat= --max-pages= --budget-ms=
         --no-dedupe --allow-cross-origin --dashboard --no-dashboard
Strict   --require-verified --expectation=
Safety   --interaction=safe|read-only|allowlist|unrestricted --allow-action=
Login    --auth-login-url= --auth-storage-state= --auth-save-state= --auth-success-url=
         --auth-success-selector= --auth-username-selector= --auth-password-selector=
         --auth-submit-selector= --auth-username-env= --auth-password-env= --auth-timeout-ms=
Scale    --workers= --shard=I/N --run-id=
Impact   --select-impacted= --base= --full-run --mandatory=
Budgets  --max-wall-ms= --max-browsers= --max-provider-attempts= --max-tokens-per-step=
         --max-tokens-run= --max-retries-per-step= --budget-global-cap
AI       --llm-profile= --llm-provider= --llm-model=
Contract --contract-draft= --out= --contract-propose= --contract-approve= --contract-reject=
         --confirm-digest= --store-root=
Help     -h, --help

Options that take a value are written --name=value.`;

const names = (text) => text.split(" ").map((n) => `--${n}`);

const BOOLEAN = new Set(names("single-page no-dedupe allow-cross-origin dashboard no-dashboard full-run budget-global-cap require-verified"));
// Their parsers ignore a bare flag, so it is rejected here.
const NEEDS_VALUE = new Set(names("url plan save-plan repeat max-pages budget-ms interaction allow-action llm-profile llm-provider llm-model auth-login-url auth-storage-state auth-save-state auth-success-url auth-success-selector auth-username-selector auth-password-selector auth-submit-selector auth-username-env auth-password-env auth-timeout-ms expectation"));
// Their own parsers report a missing value. The --auth-* secrets are listed so Authenticator can say why it refuses them.
const OTHER = new Set(names("workers shard run-id input expect-total select-impacted base mandatory max-wall-ms max-browsers max-provider-attempts max-tokens-per-step max-tokens-run max-retries-per-step contract-draft out contract-propose contract-approve contract-reject confirm-digest store-root auth-username auth-password auth-token auth-cookie"));

const wantsHelp = (args) => args.includes("--help") || args.includes("-h");

/** First problem with argv, or null. `merge`, `preflight` and `proposals`
 * validate their own arguments. */
function unknownArgError(args) {
    if (args[0] === "merge" || args[0] === "preflight" || args[0] === "proposals") return null;
    for (const arg of args) {
        const eq = arg.indexOf("=");
        const name = eq === -1 ? arg : arg.slice(0, eq);
        // Only the name is echoed: a value could be a secret.
        const shown = JSON.stringify(name.slice(0, 40));
        if (NEEDS_VALUE.has(name)) {
            if (eq === -1 || (name === "--url" && eq === arg.length - 1)) return `${name} requires a value: ${name}=<value>.`;
        } else if (BOOLEAN.has(name)) {
            if (eq !== -1) return `${name} takes no value.`;
        } else if (!OTHER.has(name)) {
            return name.startsWith("-") ? `Unknown option ${shown}. Run with --help.` : "Unexpected argument (options are written --name=value). Run with --help.";
        }
    }
    return null;
}

module.exports = { USAGE, wantsHelp, unknownArgError };
