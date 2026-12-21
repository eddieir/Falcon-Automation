"use strict";
// Runs every tests/unit/*.check.js in its own process; continues on failure.
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

function listChecks(dir) {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".check.js")).sort();
}

function runAll(dir, { quiet = false, exclude = [] } = {}) {
    const files = listChecks(dir).filter((f) => !exclude.includes(f));
    const results = [];
    for (const f of files) {
        const r = spawnSync(process.execPath, [path.join(dir, f)], { encoding: "utf8", env: process.env });
        const out = (r.stdout || "") + (r.stderr || "");
        const skips = out.split("\n").filter((l) => /^SKIP /.test(l));
        const ok = r.status === 0;
        results.push({ file: f, ok, status: r.status, skips });
        if (!quiet) {
            if (!ok) process.stdout.write(out);
            for (const s of skips) console.log(`  ${f}: ${s}`);
            console.log(`${ok ? "PASS" : "FAIL"} ${f}${ok ? "" : ` (exit ${r.status})`}`);
        }
    }
    return results;
}

function main() {
    const results = runAll(__dirname);
    const failed = results.filter((r) => !r.ok);
    const skipped = results.reduce((n, r) => n + r.skips.length, 0);
    console.log(`\n${results.length} files, ${results.length - failed.length} passed, ${failed.length} failed, ${skipped} skipped case(s)`);
    if (failed.length) console.log(`Failed: ${failed.map((r) => r.file).join(", ")}`);
    process.exit(failed.length ? 1 : 0);
}

if (require.main === module) main();
module.exports = { listChecks, runAll };
