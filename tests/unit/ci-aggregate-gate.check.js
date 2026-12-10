"use strict";

const assert = require("assert");
const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { checkShards } = require("../../scripts/ci/ci-aggregate-gate");

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    process.stdout.write(`ok - ${name}\n`);
}

const pureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-agg-pure-"));

test("all shards present -> ok true", () => {
    const seen = new Set();
    const outcome = checkShards({
        artifactsRoot: pureRoot,
        project: "p",
        run: "r",
        commit: "c",
        expectedShards: 3,
        exists: (p) => {
            seen.add(p);
            return true;
        },
    });
    assert.strictEqual(outcome.ok, true);
    assert.strictEqual(outcome.results.length, 3);
    assert.strictEqual(seen.size, 3, "each shard must resolve to a distinct path");
});

test("partial coverage (one missing shard) -> FAIL, not a lesser partial-success", () => {
    const outcome = checkShards({
        artifactsRoot: pureRoot,
        project: "p",
        run: "r",
        commit: "c",
        expectedShards: 3,
        exists: (p) => !p.endsWith("shard-2"),
    });
    assert.strictEqual(outcome.ok, false);
    const bad = outcome.results.find((r) => r.shard === "shard-2");
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.reason, "MISSING");
});

test("adversarial identity field is rejected, not silently skipped", () => {
    const outcome = checkShards({
        artifactsRoot: pureRoot,
        project: "../escape",
        run: "r",
        commit: "c",
        expectedShards: 1,
        exists: () => true,
    });
    assert.strictEqual(outcome.ok, false);
    assert.ok(/IDENTITY_INVALID/.test(outcome.results[0].reason));
});

test("CLI: full run with real fs against a tmp dir, all shards present -> exit 0", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-agg-"));
    const base = path.join(root, "proj-x", "run-7", "commitsha");
    fs.mkdirSync(path.join(base, "shard-1"), { recursive: true });
    fs.mkdirSync(path.join(base, "shard-2"), { recursive: true });
    const script = path.join(__dirname, "..", "..", "scripts", "ci", "ci-aggregate-gate.js");
    const out = execFileSync("node", [script, "--project=proj-x", "--run=run-7", "--commit=commitsha", "--expected-shards=2", `--dir=${root}`], { encoding: "utf8" });
    assert.ok(/aggregate gate PASSED/.test(out));
});

test("CLI: missing shard -> non-zero exit, never exit 0", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-agg-"));
    const base = path.join(root, "proj-y", "run-8", "commitsha2");
    fs.mkdirSync(path.join(base, "shard-1"), { recursive: true });
    // shard-2 intentionally absent
    const script = path.join(__dirname, "..", "..", "scripts", "ci", "ci-aggregate-gate.js");
    let threw = false;
    try {
        execFileSync("node", [script, "--project=proj-y", "--run=run-8", "--commit=commitsha2", "--expected-shards=2", `--dir=${root}`], { encoding: "utf8" });
    } catch (err) {
        threw = true;
        assert.strictEqual(err.status, 2);
        assert.ok(/FAILED/.test(err.stderr));
    }
    assert.ok(threw, "missing shard must cause a non-zero exit, never a silent pass");
});

test("CLI: bad usage (missing args) -> exit 1, distinct from gate-failure exit 2", () => {
    const script = path.join(__dirname, "..", "..", "scripts", "ci", "ci-aggregate-gate.js");
    let threw = false;
    try {
        execFileSync("node", [script, "--project=p"], { encoding: "utf8" });
    } catch (err) {
        threw = true;
        assert.strictEqual(err.status, 1);
    }
    assert.ok(threw);
});

process.stdout.write(`\n${passed} passing\n`);
