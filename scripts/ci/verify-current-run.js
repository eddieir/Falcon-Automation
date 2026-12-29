"use strict";
// Runs a strict Falcon run and accepts it only if that very run left an ALLOW
// report behind. A crash, a kill or an older report can never pass.
//
//   node scripts/ci/verify-current-run.js --plan=plan.json --expectation=expect.json

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const FALCON = path.join(__dirname, "..", "..", "falcon.js");

/** @returns {number} the exit code for a finished run. */
function judge({ code, reportText, startedAt }) {
    // A native non-zero exit always survives; a signal has no code.
    if (code !== 0) return code === null ? 1 : code;
    try {
        const report = JSON.parse(reportText);
        const { decision, runId } = report.strictDecision;
        const current = runId === report.runId && Date.parse(runId) >= startedAt;
        return current && decision === "ALLOW" ? 0 : 3;
    } catch {
        return 3;
    }
}

function main(args, cwd = process.cwd()) {
    const startedAt = Date.now();
    const report = path.join(cwd, "reports", "test-report.json");
    const flags = args.includes("--require-verified") ? args : [...args, "--require-verified"];
    const child = spawn(process.execPath, [FALCON, "--no-dashboard", ...flags], { cwd, stdio: "inherit" });
    child.on("close", (code) => {
        let reportText = "";
        try { reportText = fs.readFileSync(report, "utf8"); } catch { /* judged as missing */ }
        process.exitCode = judge({ code, reportText, startedAt });
        if (process.exitCode !== 0) process.stderr.write(`verify-current-run: not verified (exit ${process.exitCode})\n`);
    });
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { judge };
