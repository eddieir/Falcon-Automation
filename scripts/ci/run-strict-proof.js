"use strict";
// CI step: build the offline checkout project, run it through
// verify-current-run.js, and expect ALLOW for the correct order and a refusal
// for a wrong amount. The correct run's decision lands in the job summary.

const path = require("node:path");
const { spawn } = require("node:child_process");
const fixture = require("../../tests/fixtures/strict-checkout/project");
const { KEY_ENV } = require("../../src/core/outcome/StrictTrust");

const VERIFY = path.join(__dirname, "verify-current-run.js");

async function main() {
    const cleanups = [];
    await fixture.startStore();
    try {
        const project = await fixture.project((fn) => cleanups.push(fn));
        const verify = (env) => new Promise((resolve) => {
            spawn(process.execPath, [VERIFY, "--plan=plan.json", "--expectation=expect.json", `--store-root=${path.join(project.dir, "store")}`], {
                cwd: project.dir, stdio: "inherit", env: { ...process.env, CI: "1", [KEY_ENV]: project.key.publicFile, ...env },
            }).on("close", resolve);
        });
        const good = await verify({});
        await project.fault("wrong-amount");
        const bad = await verify({ GITHUB_STEP_SUMMARY: "" });
        if (good !== 0 || bad === 0) throw new Error(`strict proof failed: correct order exit ${good}, wrong amount exit ${bad}`);
    } finally {
        cleanups.forEach((fn) => fn());
        fixture.stopStore();
    }
}

main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
});
