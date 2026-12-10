"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { lintWorkflowText } = require("../../scripts/ci/workflow-lint");

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    process.stdout.write(`ok - ${name}\n`);
}

test("existing .github/workflows/ci.yml: contents:read, no pull_request_target, every uses: pinned", () => {
    const text = fs.readFileSync(path.join(__dirname, "..", "..", ".github", "workflows", "ci.yml"), "utf8");
    const result = lintWorkflowText(text);
    const codes = result.problems.map((p) => p.code);
    assert.ok(!codes.includes("PULL_REQUEST_TARGET"), "ci.yml must not use pull_request_target");
    assert.ok(!codes.includes("NOT_READ_ONLY"), "ci.yml must declare contents: read");
    assert.ok(!codes.includes("UNPINNED_ACTION"), `ci.yml has unpinned actions: ${JSON.stringify(result.problems)}`);
    assert.strictEqual(result.ok, true, JSON.stringify(result.problems));
});

test("GitHub template: no pull_request_target, contents:read present; every action is pinned to a full SHA", () => {
    const text = fs.readFileSync(path.join(__dirname, "..", "..", "docs", "ci", "github-reusable-workflow.yml"), "utf8");
    const result = lintWorkflowText(text);
    const codes = result.problems.map((p) => p.code);
    assert.ok(!codes.includes("PULL_REQUEST_TARGET"));
    assert.ok(!codes.includes("NOT_READ_ONLY"));
    const unpinned = result.problems.filter((p) => p.code === "UNPINNED_ACTION");
    assert.strictEqual(unpinned.length, 0, `unexpected unpinned actions: ${JSON.stringify(unpinned)}`);
});

test("negative control: missing permissions block -> NO_PERMISSIONS_BLOCK", () => {
    const text = "on: { pull_request: {} }\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@" + "a".repeat(40) + "\n";
    const result = lintWorkflowText(text);
    assert.ok(result.problems.some((p) => p.code === "NO_PERMISSIONS_BLOCK"));
    assert.strictEqual(result.ok, false);
});

test("negative control: permissions present but write -> NOT_READ_ONLY", () => {
    const text = "permissions:\n  contents: write\non:\n  pull_request: {}\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@" + "a".repeat(40) + "\n";
    const result = lintWorkflowText(text);
    assert.ok(result.problems.some((p) => p.code === "NOT_READ_ONLY"));
});

test("negative control: pull_request_target is always flagged", () => {
    const text = "permissions:\n  contents: read\non:\n  pull_request_target: {}\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@" + "a".repeat(40) + "\n";
    const result = lintWorkflowText(text);
    assert.ok(result.problems.some((p) => p.code === "PULL_REQUEST_TARGET"));
    assert.strictEqual(result.ok, false);
});

test("negative control: tag-pinned (not SHA-pinned) action is flagged", () => {
    const text = "permissions:\n  contents: read\non:\n  pull_request: {}\njobs:\n  a:\n    steps:\n      - uses: actions/checkout@v4\n";
    const result = lintWorkflowText(text);
    assert.ok(result.problems.some((p) => p.code === "UNPINNED_ACTION"));
});

test("negative control: secrets referenced alongside pull_request produces a warning, not silently ignored", () => {
    const text = "permissions:\n  contents: read\non:\n  pull_request: {}\njobs:\n  a:\n    steps:\n      - run: echo ${{ secrets.TOKEN }}\n      - uses: actions/checkout@" + "a".repeat(40) + "\n";
    const result = lintWorkflowText(text);
    assert.ok(result.warnings.some((w) => w.code === "SECRETS_WITH_PULL_REQUEST"));
});

process.stdout.write(`\n${passed} passing\n`);
