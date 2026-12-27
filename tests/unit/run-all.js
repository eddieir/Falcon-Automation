"use strict";
// Runs every tests/unit/*.check.js in its own process; continues on failure.
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

function listChecks(dir) {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".check.js")).sort();
}

// Line-start "SKIP " or "SKIP:" (CRLF-safe: split on \r?\n so a trailing \r
// never hides behind the match, and a line never matches twice). Embedded
// occurrences of the word "SKIP" elsewhere in a line are not counted.
const SKIP_RE = /^SKIP[ :]/;
// Stable marker a check.js can print alongside its own SKIP line when the
// skip is specifically "no browser could launch here" (e.g. ImpactBudgetE2E
// probing Chromium), as opposed to any other (e.g. optional-DB) skip. Only
// this marker is ever treated as a required-mode failure.
const REQUIRED_BROWSER_SKIP_MARKER = "[required-browser]";

function runAll(dir, { quiet = false, exclude = [] } = {}) {
    const files = listChecks(dir).filter((f) => !exclude.includes(f));
    const results = [];
    for (const f of files) {
        const r = spawnSync(process.execPath, [path.join(dir, f)], { encoding: "utf8", env: process.env });
        const out = (r.stdout || "") + (r.stderr || "");
        const skips = out.split(/\r?\n/).filter((l) => SKIP_RE.test(l));
        const browserSkips = skips.filter((l) => l.includes(REQUIRED_BROWSER_SKIP_MARKER));
        const ok = r.status === 0;
        results.push({ file: f, ok, status: r.status, skips, browserSkips });
        if (!quiet) {
            if (!ok) process.stdout.write(out);
            for (const s of skips) console.log(`  ${f}: ${s}`);
            console.log(`${ok ? "PASS" : "FAIL"} ${f}${ok ? "" : ` (exit ${r.status})`}`);
        }
    }
    return results;
}

function main() {
    // FALCON_UNIT_REQUIRE_BROWSER=1 is the test-runner-only "required" mode:
    // a synthetic/real missing-browser skip (REQUIRED_BROWSER_SKIP_MARKER)
    // then fails the run. Unset (the plain `node tests/unit/run-all.js` /
    // `npm run test:unit` path, local dev included), such a skip is still
    // reported but never fails the run.
    const requireBrowser = process.env.FALCON_UNIT_REQUIRE_BROWSER === "1";
    const results = runAll(__dirname);
    const failed = results.filter((r) => !r.ok);
    const skipped = results.reduce((n, r) => n + r.skips.length, 0);
    const browserSkipped = results.reduce((n, r) => n + r.browserSkips.length, 0);
    console.log(`\n${results.length} files, ${results.length - failed.length} passed, ${failed.length} failed, ${skipped} skipped case(s)`);
    if (failed.length) console.log(`Failed: ${failed.map((r) => r.file).join(", ")}`);
    if (browserSkipped) {
        console.log(`${browserSkipped} required-browser skip(s)${requireBrowser ? " (failing: FALCON_UNIT_REQUIRE_BROWSER=1)" : " (not required here)"}`);
    }
    process.exit(failed.length || (requireBrowser && browserSkipped) ? 1 : 0);
}

if (require.main === module) main();
module.exports = { listChecks, runAll, SKIP_RE, REQUIRED_BROWSER_SKIP_MARKER };
