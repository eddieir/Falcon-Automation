"use strict";

/**
 * local-pipeline.check.js — regression test for the CI card that stops the
 * required `--repeat=3` autonomous-pipeline step from hitting saucedemo.com.
 *
 * AC1.1: before this change, ci.yml's step ran `node falcon.js ... --url=
 * https://www.saucedemo.com` — the "ci.yml step no longer depends on a real
 * external host" assertion below fails against that text and passes against
 * the current file, so this test is red on the old workflow and green on
 * the new one.
 * AC1.2: a forced child failure/signal must make run() return non-zero and
 * must always close the fixture's listener; a fixture startup failure must
 * return non-zero WITHOUT ever spawning the child (so no report the child
 * would have written can be mistaken for this run's result).
 * AC1.3: the replacement step still runs with --repeat=3.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const http = require("http");
const { parseCommand, run } = require("../../scripts/ci/run-local-pipeline");
const { start: realStart } = require("../../scripts/fixture/server");

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    process.stdout.write(`ok - ${name}\n`);
}

async function asyncTest(name, fn) {
    await fn();
    passed++;
    process.stdout.write(`ok - ${name}\n`);
}

// ---- AC1.1: ci.yml no longer depends on the real external site ------------

test("ci.yml: the autonomous-pipeline step does not reference saucedemo.com", () => {
    const text = fs.readFileSync(path.join(__dirname, "..", "..", ".github", "workflows", "ci.yml"), "utf8");
    assert.ok(!text.includes("saucedemo.com"), "ci.yml must not reference saucedemo.com anywhere");
    assert.ok(text.includes("run-local-pipeline.js"), "ci.yml must run the local-pipeline wrapper");
});

test("ci.yml: the local-pipeline state/history caches use a distinct key namespace from the old SauceDemo-era caches", () => {
    const text = fs.readFileSync(path.join(__dirname, "..", "..", ".github", "workflows", "ci.yml"), "utf8");
    // The fixture pipeline's cache key/restore-key (both the restore and the
    // save step, for both the state cache and the history-ledger cache) must
    // carry their own "-local-" namespace, so a cache saved before this
    // card (key prefix "falcon-state-"/"falcon-history-" with no "-local-")
    // can never satisfy these restore-keys and leak old SauceDemo-run
    // samples into the fixture's synthetic history.
    const stateKeyCount = (text.match(/key: falcon-state-local-\$\{\{ github\.ref_name \}\}-\$\{\{ github\.run_id \}\}/g) || []).length;
    const stateRestoreKeyCount = (text.match(/falcon-state-local-\$\{\{ github\.ref_name \}\}-\n/g) || []).length;
    const historyKeyCount = (text.match(/key: falcon-history-local-\$\{\{ github\.ref_name \}\}-\$\{\{ github\.run_id \}\}/g) || []).length;
    const historyRestoreKeyCount = (text.match(/falcon-history-local-\$\{\{ github\.ref_name \}\}-\n/g) || []).length;
    assert.strictEqual(stateKeyCount, 2, "both the restore and save step for state must use the -local- namespaced key");
    assert.strictEqual(stateRestoreKeyCount, 1, "the state restore-keys fallback must also use the -local- namespace");
    assert.strictEqual(historyKeyCount, 2, "both the restore and save step for history must use the -local- namespaced key");
    assert.strictEqual(historyRestoreKeyCount, 1, "the history restore-keys fallback must also use the -local- namespace");
    // Negative control: no bare (non-"-local-") falcon-state-/falcon-history-
    // key remains anywhere near the fixture pipeline's own cache steps.
    assert.ok(!/key: falcon-state-\$\{\{/.test(text), "no un-namespaced falcon-state- key may remain");
    assert.ok(!/key: falcon-history-\$\{\{/.test(text), "no un-namespaced falcon-history- key may remain");
});

test("ci.yml: the replacement step still runs --repeat=3 (AC1.3)", () => {
    const text = fs.readFileSync(path.join(__dirname, "..", "..", ".github", "workflows", "ci.yml"), "utf8");
    assert.ok(/run-local-pipeline\.js -- node falcon\.js[^\n]*--repeat=3/.test(text), "repeat=3 must survive the swap");
});

test("parseCommand: requires a `--` separator with at least one token after it", () => {
    assert.throws(() => parseCommand(["foo"]));
    assert.throws(() => parseCommand(["--"]));
    assert.deepStrictEqual(parseCommand(["--", "node", "x.js"]), ["node", "x.js"]);
});

// ---- AC1.2a: startup failure never spawns the child, exits non-zero -------

async function testStartupFailureNeverSpawns() {
    let spawnCalled = false;
    const failingStart = async () => {
        throw new Error("EADDRINUSE (simulated)");
    };
    const code = await run({
        command: ["node", "-e", "process.exit(0)"],
        start: failingStart,
        spawnFn: () => {
            spawnCalled = true;
            throw new Error("must never be called");
        },
    });
    assert.strictEqual(code, 1, "startup failure must exit non-zero");
    assert.strictEqual(spawnCalled, false, "child must never be spawned after a startup failure");
}

// ---- AC1.2b: forced child failure exits non-zero, closes the listener -----

async function testForcedChildFailureClosesListener() {
    const server = await realStart({ port: 0 });
    const port = server.address().port;
    const scriptPath = path.join(require("os").tmpdir(), `falcon-local-pipeline-exit7-${process.pid}.js`);
    fs.writeFileSync(scriptPath, "process.exit(7);\n");
    const code = await run({
        command: ["node", scriptPath],
        start: async () => server,
    });
    fs.rmSync(scriptPath, { force: true });
    assert.strictEqual(code, 7, "the wrapper must surface the child's real exit code");
    await assert.rejects(
        () => new Promise((resolve, reject) => http.get(`http://127.0.0.1:${port}/health`, resolve).on("error", reject)),
        "the fixture listener must be closed (finally) after the run completes"
    );
}

// ---- AC1.2c: a child killed by a signal is a real, non-zero failure -------

async function testSignalKillIsNonZero() {
    const server = await realStart({ port: 0 });
    const scriptPath = path.join(require("os").tmpdir(), `falcon-local-pipeline-hang-${process.pid}.js`);
    fs.writeFileSync(scriptPath, "setTimeout(() => {}, 60000);\n");
    const code = await run({
        command: ["node", scriptPath],
        start: async () => server,
        spawnFn: (cmd, args, opts) => {
            const { spawn } = require("child_process");
            const child = spawn(cmd, args, opts);
            setTimeout(() => child.kill("SIGKILL"), 200);
            return child;
        },
    });
    fs.rmSync(scriptPath, { force: true });
    assert.strictEqual(code, 1, "a signal-killed child must be reported as a real failure, not exit 0/null");
}

// ---- AC1.1b: public traffic denied — the child only ever receives a ------
// ---- loopback fixture URL, and the fixture actually answers requests -----

async function testUrlIsLoopbackAndFixtureIsLive() {
    const tmpMarker = path.join(require("os").tmpdir(), `falcon-local-pipeline-check-${process.pid}-${Date.now()}.json`);
    const childScript = [
        "const http = require('http');",
        "const fs = require('fs');",
        "const url = process.argv.find((a) => a.startsWith('--url=')).slice(6);",
        `http.get(url + '/health', (res) => {`,
        "  let body = '';",
        "  res.on('data', (c) => (body += c));",
        `  res.on('end', () => { fs.writeFileSync(${JSON.stringify(tmpMarker)}, JSON.stringify({ url, status: res.statusCode, body })); process.exit(0); });`,
        "});",
    ].join("\n");

    const scriptPath = path.join(require("os").tmpdir(), `falcon-local-pipeline-ping-${process.pid}.js`);
    fs.writeFileSync(scriptPath, childScript);
    try {
        const code = await run({ command: ["node", scriptPath] });
        assert.strictEqual(code, 0);
        const recorded = JSON.parse(fs.readFileSync(tmpMarker, "utf8"));
        assert.ok(recorded.url.startsWith("http://127.0.0.1:"), `expected a loopback URL, got ${recorded.url}`);
        assert.ok(!recorded.url.includes("saucedemo"), "must never be the real external site");
        assert.strictEqual(recorded.status, 200, "the fixture must have actually answered the child's request");
        assert.deepStrictEqual(JSON.parse(recorded.body), { status: "ok" });
    } finally {
        fs.rmSync(tmpMarker, { force: true });
        fs.rmSync(scriptPath, { force: true });
    }
}

async function main() {
    await asyncTest("AC1.2: fixture startup failure exits non-zero and never spawns the child", testStartupFailureNeverSpawns);
    await asyncTest("AC1.2: forced child failure surfaces its exit code and closes the fixture listener", testForcedChildFailureClosesListener);
    await asyncTest("AC1.2: a signal-killed child is reported as a real non-zero failure", testSignalKillIsNonZero);
    await asyncTest("AC1.1: child only ever sees a loopback fixture URL that actually answers requests", testUrlIsLoopbackAndFixtureIsLive);
    process.stdout.write(`\n${passed} passing\n`);
}

main().catch((error) => {
    process.stderr.write(`${error && error.stack ? error.stack : error}\n`);
    process.exitCode = 1;
});
