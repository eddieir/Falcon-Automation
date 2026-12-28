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
        exists: (p) => !p.includes(`${path.sep}shard-2${path.sep}`),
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

test("CLI: full run with real fs against a tmp dir, all shards present (with evidence file) -> exit 0", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-agg-"));
    const base = path.join(root, "proj-x", "run-7", "commitsha");
    fs.mkdirSync(path.join(base, "shard-1"), { recursive: true });
    fs.writeFileSync(path.join(base, "shard-1", "test-report.json"), "{}");
    fs.mkdirSync(path.join(base, "shard-2"), { recursive: true });
    fs.writeFileSync(path.join(base, "shard-2", "test-report.json"), "{}");
    const script = path.join(__dirname, "..", "..", "scripts", "ci", "ci-aggregate-gate.js");
    const out = execFileSync("node", [script, "--project=proj-x", "--run=run-7", "--commit=commitsha", "--expected-shards=2", `--dir=${root}`], { encoding: "utf8" });
    assert.ok(/aggregate gate PASSED/.test(out));
});

test("CLI: missing shard -> non-zero exit, never exit 0", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-agg-"));
    const base = path.join(root, "proj-y", "run-8", "commitsha2");
    fs.mkdirSync(path.join(base, "shard-1"), { recursive: true });
    fs.writeFileSync(path.join(base, "shard-1", "test-report.json"), "{}");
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

test("CLI: shard directory present but empty (no evidence file) -> non-zero exit, never a silent pass", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-agg-empty-"));
    const base = path.join(root, "proj-empty", "run-1", "commitshaempty");
    fs.mkdirSync(path.join(base, "shard-1"), { recursive: true });
    fs.writeFileSync(path.join(base, "shard-1", "test-report.json"), "{}");
    fs.mkdirSync(path.join(base, "shard-2"), { recursive: true }); // present but empty
    const script = path.join(__dirname, "..", "..", "scripts", "ci", "ci-aggregate-gate.js");
    let threw = false;
    try {
        execFileSync("node", [script, "--project=proj-empty", "--run=run-1", "--commit=commitshaempty", "--expected-shards=2", `--dir=${root}`], { encoding: "utf8" });
    } catch (err) {
        threw = true;
        assert.strictEqual(err.status, 2);
        assert.ok(/FAILED/.test(err.stderr));
    }
    assert.ok(threw, "an empty shard directory must never be treated as a present shard");
});

test("CLI: a folder named test-report.json is not evidence", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-agg-dir-"));
    fs.mkdirSync(path.join(root, "p", "r", "c", "shard-1", "test-report.json"), { recursive: true });
    const script = path.join(__dirname, "..", "..", "scripts", "ci", "ci-aggregate-gate.js");
    assert.throws(
        () => execFileSync("node", [script, "--project=p", "--run=r", "--commit=c", "--expected-shards=1", `--dir=${root}`], { stdio: "pipe" }),
        (err) => err.status === 2,
    );
});

test("CLI: stale attempt -- a run id that omits the attempt segment used by an earlier, incomplete attempt must not be satisfied by that attempt's leftover evidence", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-agg-stale-"));
    // Attempt 1 only wrote shard-1 before being superseded; a correctly
    // attempt-scoped run id ("run-9-2") for the real attempt 2 has its own,
    // separate (and here, empty) directory -- it must not see attempt 1's
    // leftover evidence under the old attempt's run id.
    const attempt1Base = path.join(root, "proj-stale", "run-9-1", "commitshastale");
    fs.mkdirSync(path.join(attempt1Base, "shard-1"), { recursive: true });
    fs.writeFileSync(path.join(attempt1Base, "shard-1", "test-report.json"), "{}");
    const script = path.join(__dirname, "..", "..", "scripts", "ci", "ci-aggregate-gate.js");
    let threw = false;
    try {
        execFileSync("node", [script, "--project=proj-stale", "--run=run-9-2", "--commit=commitshastale", "--expected-shards=1", `--dir=${root}`], { encoding: "utf8" });
    } catch (err) {
        threw = true;
        assert.strictEqual(err.status, 2);
    }
    assert.ok(threw, "a stale attempt's evidence must never satisfy a different attempt's run identity");
});

test("clashing project file names never exchange evidence: two projects with the same shard/evidence file names stay isolated", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-agg-clash-"));
    const baseA = path.join(root, "project-a", "run-1", "deadbeef");
    const baseB = path.join(root, "project-b", "run-1", "deadbeef"); // same run/commit, different project
    fs.mkdirSync(path.join(baseA, "shard-1"), { recursive: true });
    fs.writeFileSync(path.join(baseA, "shard-1", "test-report.json"), JSON.stringify({ project: "a" }));
    // project-b never wrote shard-1 at all.
    const script = path.join(__dirname, "..", "..", "scripts", "ci", "ci-aggregate-gate.js");
    let threw = false;
    try {
        execFileSync("node", [script, "--project=project-b", "--run=run-1", "--commit=deadbeef", "--expected-shards=1", `--dir=${root}`], { encoding: "utf8" });
    } catch (err) {
        threw = true;
        assert.strictEqual(err.status, 2, "project-b must not pass using project-a's evidence despite identical run/commit/shard names");
    }
    assert.ok(threw);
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
