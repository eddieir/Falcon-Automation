"use strict";

/**
 * StrictCli.js — what `falcon.js --require-verified` needs before and after a
 * run: argument checks, the stale-report removal, the operator's expectation
 * file and the commit it names, and the observed-value collector.
 *
 * Errors are fixed sentences. They never quote the expectation file, which
 * holds expected values.
 */

const fs = require("node:fs");
const path = require("node:path");

const StrictTrust = require("./StrictTrust");
const { defaultStoreRoot } = require("./ContractStore");
const StrictRun = require("./StrictRun");

const MAX_VALID_DAYS = 7;
const DEFAULT_SETTLE_MS = 1500;
const MAX_SETTLE_MS = 60000;

/** The signed limits on an expectation: how long it lasts and how long a page must be quiet. */
function signedLimits(text, now = Date.now()) {
    const { expiresAt, settleMs = DEFAULT_SETTLE_MS } = JSON.parse(text);
    const expires = typeof expiresAt === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?Z$/.test(expiresAt) ? Date.parse(expiresAt) : NaN;
    if (Number.isNaN(expires)) return { error: 'The expectation needs "expiresAt" as a UTC time, for example 2030-01-31T12:00:00Z.' };
    if (expires <= now) return { error: "The expectation has expired. Set a new expiresAt and sign it again." };
    if (expires - now > MAX_VALID_DAYS * 86400000) return { error: `The expectation may be valid for at most ${MAX_VALID_DAYS} days. Shorten expiresAt and sign it again.` };
    if (!Number.isInteger(settleMs) || settleMs < DEFAULT_SETTLE_MS || settleMs > MAX_SETTLE_MS) {
        return { error: `"settleMs" must be a whole number from ${DEFAULT_SETTLE_MS} to ${MAX_SETTLE_MS}.` };
    }
    return { settleMs };
}

const EXIT = Object.freeze({ ALLOW: 0, HOLD: 3, BLOCK: 4 });

// An allow-list, so a mode added later is refused until someone decides it is safe.
const ALLOWED = /^--(require-verified|no-dashboard|dashboard|repeat=1|(expectation|plan|url|store-root|llm-[a-z-]+|auth-[a-z-]+)=.*)$/;

function wantsStrict(args) {
    return args.some((a) => /^--(require-verified|expectation)(=|$)/.test(a));
}

function values(args, name) {
    const prefix = `--${name}=`;
    return args.filter((a) => a.startsWith(prefix)).map((a) => a.slice(prefix.length));
}

function refuse(message, exitCode = 2) {
    return { ok: false, message, exitCode };
}

/** Removed before any other check, so no failure can leave a report that looks current. */
function discardPreviousReport(cwd = process.cwd()) {
    try {
        fs.rmSync(path.join(cwd, "reports", "test-report.json"), { force: true });
        return true;
    } catch {
        return false;
    }
}

/** Runs every check that needs no browser and no contract binding. */
function begin(args, { cwd = process.cwd() } = {}) {
    if (!args.includes("--require-verified")) return refuse("--expectation needs --require-verified.");
    if (args.some((a) => !ALLOWED.test(a))) {
        return refuse("--require-verified runs one saved plan once. It cannot be combined with --workers, --shard, --repeat, --single-page, merge, several --plan flags or unknown flags. Remove them and run again.");
    }
    const expectations = values(args, "expectation").filter(Boolean);
    if (expectations.length !== 1 || values(args, "expectation").length !== 1) return refuse("--require-verified needs exactly one --expectation=<file>.");
    if (values(args, "plan").filter(Boolean).length !== 1) return refuse("--require-verified needs exactly one --plan=<file>.");

    const file = path.resolve(cwd, expectations[0]);
    let bytes;
    let text;
    try {
        // Size is checked before reading; the parser enforces the same limit on the text.
        if (fs.statSync(file).size > 256 * 1024) return refuse("The expectation file is too large (limit 256 KB). Shrink it and sign it again.");
        bytes = fs.readFileSync(file);
    } catch {
        return refuse("The expectation file could not be read.");
    }
    // Verified and parsed from the same bytes.
    const untrusted = StrictTrust.checkSignature({ bytes, sigFile: `${file}.sig`, cwd });
    if (untrusted) return refuse(untrusted);
    text = bytes.toString("utf8");
    const parsed = StrictRun.parseExpectationFile(text);
    if (!parsed.ok) return refuse(`The expectation file is not valid (${parsed.code}). Compare it with the example in the strict verification guide.`);

    const limits = signedLimits(text);
    if (limits.error) return refuse(limits.error);

    let commit;
    try {
        commit = StrictTrust.git(cwd, ["rev-parse", "HEAD"]).trim();
    } catch {
        return refuse("Strict run refused: the current git commit could not be read.");
    }
    if (parsed.input.commit !== commit) return refuse("The expectation names a different commit than the one checked out.");

    const tree = { cwd, commit, expectation: file, plan: values(args, "plan")[0], storeRoot: values(args, "store-root")[0] || defaultStoreRoot() };
    const dirty = StrictTrust.checkCleanTree(tree);
    if (dirty) return refuse(dirty);

    return { ok: true, tree, settleMs: limits.settleMs, file, text, input: parsed.input, commit, runId: new Date().toISOString() };
}

/** Binds the parsed expectation to the approved contract this run will use. */
function bind(started, binding) {
    if (!binding || !binding.ok) return refuse("--require-verified needs a plan bound to an approved contract.");
    const prepared = StrictRun.prepare({
        input: started.input, fileText: started.text, binding, commit: started.commit, runId: started.runId,
    });
    if (!prepared.ok) return refuse(`The expectation does not match the approved contract (${prepared.code}). Update it from the contract and sign it again.`);

    const observations = new Map();
    const onObserved = (id, value) => {
        const token = require("./ObservedToken").toObservedValue(value);
        // Two different readings of one assertion prove nothing.
        const conflicting = observations.has(id) && observations.get(id) !== token;
        observations.set(id, conflicting ? null : token);
    };

    const decide = ({ rows, report }) => {
        let fileTextAfter = "";
        try {
            fileTextAfter = fs.readFileSync(started.file, "utf8");
        } catch { /* a removed file counts as changed */ }
        return StrictRun.decide({
            prepared: prepared.prepared,
            observations,
            rows,
            verification: report.verification,
            result: report.result,
            fileTextAfter,
            // Checked again after the run: files must not have moved underneath it.
            treeChanged: StrictTrust.checkCleanTree(started.tree) !== null,
        });
    };

    return { ok: true, runId: started.runId, settleMs: started.settleMs, onObserved, decide };
}

/** No healing and no locator memory in a strict run: a healed step can act on a different element. */
function healerOptions() {
    return {
        noHealing: true,
        locatorMemory: {
            getTrusted: () => null,
            getApprovedAlternatives: () => [],
            recordEvidence: async () => {},
            recordPendingCandidate: async () => {},
        },
    };
}

module.exports = { EXIT, wantsStrict, discardPreviousReport, begin, bind, healerOptions };
