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

// --- Item 4: every representation of the forbidden pull_request_target trigger ---

function perm() {
    return "permissions:\n  contents: read\n";
}
function job() {
    return "jobs:\n  a:\n    steps:\n      - uses: actions/checkout@" + "a".repeat(40) + "\n";
}

const representations = {
    "scalar (no colon)": "on: pull_request_target\n",
    "flow list": "on: [push, pull_request_target]\n",
    "flow map": "on: {pull_request_target: {}}\n",
    "block list item": "on:\n  - pull_request_target\n",
    "double-quoted": 'on: "pull_request_target"\n',
    "single-quoted": "on: 'pull_request_target'\n",
    "anchor definition": "on: &trig pull_request_target\n",
    "multi-document YAML": "---\non: push\n---\non: pull_request_target\n",
    "comment-adjacent (trigger itself, trailing comment)": "on: pull_request_target # noqa\n",
    "uppercase/case variant": "on: PULL_REQUEST_TARGET\n",
    "mixed-case with surrounding whitespace": "on:   Pull_Request_Target   \n",
};

for (const [label, onBlock] of Object.entries(representations)) {
    test(`item4: pull_request_target representation "${label}" is flagged`, () => {
        const text = perm() + onBlock + job();
        const result = lintWorkflowText(text);
        assert.ok(
            result.problems.some((p) => p.code === "PULL_REQUEST_TARGET"),
            `expected PULL_REQUEST_TARGET for: ${label}`
        );
        assert.strictEqual(result.ok, false);
    });
}

test("item4: workflow_run combined with artifact download is flagged", () => {
    const text =
        perm() +
        "on:\n  workflow_run:\n    workflows: [build]\n    types: [completed]\n" +
        "jobs:\n  a:\n    steps:\n      - uses: actions/download-artifact@" +
        "a".repeat(40) +
        "\n      - uses: actions/checkout@" +
        "b".repeat(40) +
        "\n";
    const result = lintWorkflowText(text);
    assert.ok(result.problems.some((p) => p.code === "WORKFLOW_RUN_UNTRUSTED_ARTIFACT"));
});

test("item4: workflow_run without artifact download is not flagged for that code", () => {
    const text = perm() + "on:\n  workflow_run:\n    workflows: [build]\n    types: [completed]\n" + job();
    const result = lintWorkflowText(text);
    assert.ok(!result.problems.some((p) => p.code === "WORKFLOW_RUN_UNTRUSTED_ARTIFACT"));
});

test("item4: github.event.pull_request.head.* expression in run: is flagged", () => {
    const text =
        perm() +
        "on:\n  pull_request: {}\n" +
        'jobs:\n  a:\n    steps:\n      - run: echo "${{ github.event.pull_request.head.ref }}"\n      - uses: actions/checkout@' +
        "a".repeat(40) +
        "\n";
    const result = lintWorkflowText(text);
    assert.ok(result.problems.some((p) => p.code === "UNSAFE_PR_HEAD_EXPRESSION"));
    assert.strictEqual(result.ok, false);
});

test("item4: a documentation comment merely naming pull_request_target (not a live trigger) is not flagged", () => {
    const text = perm() + "on: push # never pull_request_target here\n" + job();
    const result = lintWorkflowText(text);
    assert.ok(!result.problems.some((p) => p.code === "PULL_REQUEST_TARGET"));
});

test("item4: safe workflow with no forbidden patterns passes clean", () => {
    const text = perm() + "on:\n  pull_request: {}\n" + job();
    const result = lintWorkflowText(text);
    assert.ok(!result.problems.some((p) => p.code === "PULL_REQUEST_TARGET"));
    assert.ok(!result.problems.some((p) => p.code === "WORKFLOW_RUN_UNTRUSTED_ARTIFACT"));
    assert.ok(!result.problems.some((p) => p.code === "UNSAFE_PR_HEAD_EXPRESSION"));
    assert.strictEqual(result.ok, true);
});

const PINNED = "      - uses: actions/checkout@" + "a".repeat(40) + "\n";
const wf = (onBlock, extra) => "permissions:\n  contents: read\n" + (extra || "") + onBlock + "jobs:\n  a:\n    steps:\n" + PINNED;

test("negative control: YAML-escaped pull_request_target in a double-quoted flow sequence is flagged", () => {
    const hexEscaped = 'on: ["pull_request_\\x74arget"]\n';
    const uniEscaped = 'on: ["pull_request_\\u0074arget"]\n';
    for (const on of [hexEscaped, uniEscaped, 'on: [ "pull_request_target" ]\n', "on: { 'pull_request_target': {} }\n"]) {
        const r = lintWorkflowText(wf(on));
        assert.ok(r.problems.some((p) => p.code === "PULL_REQUEST_TARGET"), on);
    }
});

test("negative control: line-continuation split of pull_request_target is flagged", () => {
    const r = lintWorkflowText(wf('on: ["pull_request_\\\n    target"]\n'));
    assert.ok(r.problems.some((p) => p.code === "PULL_REQUEST_TARGET"));
});

test("negative control: permissions: write-all (top level, job level, quoted) is flagged; scoped permissions are not", () => {
    const bad = [
        "permissions: write-all\non: pull_request\njobs:\n  a:\n    steps:\n" + PINNED,
        "permissions:\n  contents: read\non: pull_request\njobs:\n  a:\n    permissions: write-all\n    steps:\n" + PINNED,
        "permissions: 'write-all'\non: pull_request\njobs:\n  a:\n    steps:\n" + PINNED,
    ];
    for (const t of bad) assert.ok(lintWorkflowText(t).problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), t);
    const ok = lintWorkflowText(wf("on: pull_request\n"));
    assert.ok(!ok.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS" || p.code === "PULL_REQUEST_TARGET"));
});

test("positive control: a benign pull_request workflow stays clean after the escape decoding", () => {
    assert.strictEqual(lintWorkflowText(wf("on: pull_request\n")).ok, true);
});

// Job-level permissions injected under job "a", varying only the
// permissions line/block itself; base structure is otherwise identical to
// a clean workflow (top-level contents: read, one pinned action).
const jobWrap = (permBlock) =>
    "permissions:\n  contents: read\non: pull_request\njobs:\n  a:\n    " + permBlock + "\n    steps:\n" + PINNED;

test("item5: permissions: write-all is still flagged when hidden behind an anchor, a tag+anchor combo (either order), a verbatim tag, a flow mapping nested mid-line, or a block scalar", () => {
    const bad = [
        jobWrap("permissions: &p write-all"),
        jobWrap("permissions: !!str &p write-all"),
        jobWrap("permissions: &p !!str write-all"),
        jobWrap("permissions: !<tag:yaml.org,2002:str> write-all"),
        "permissions:\n  contents: read\non: pull_request\njobs:\n  a:\n    b: { permissions: write-all }\n    steps:\n" + PINNED,
        jobWrap("permissions: >-\n      write-all"),
        jobWrap("permissions: |\n      write-all"),
        jobWrap("? permissions\n    : write-all"),
    ];
    for (const t of bad) assert.ok(lintWorkflowText(t).problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), t);
});

test("item5: negative controls -- a scoped mapping, read-all, {}, write-all only in a comment, and a step literally named write-all are not flagged", () => {
    const clean = [
        jobWrap("permissions:\n      contents: write"),
        jobWrap("permissions: read-all"),
        jobWrap("permissions: {}"),
        jobWrap("permissions: read-all # not write-all"),
        "permissions:\n  contents: read\non: pull_request\njobs:\n  a:\n    steps:\n      - name: write-all\n" + PINNED,
    ];
    for (const t of clean) assert.ok(!lintWorkflowText(t).problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), t);
});

test("item6: permissions: write-all is flagged when a flow mapping's value is pushed onto a continuation line", () => {
    const bad = jobWrap("jobs2: {b: {permissions:\n    write-all}}");
    assert.ok(lintWorkflowText(bad).problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), bad);
});

test("item6: negative control -- a multi-line flow mapping with scoped permissions is not flagged", () => {
    const clean = jobWrap("x: {b: {permissions: {\n    contents: read\n}}}");
    assert.ok(!lintWorkflowText(clean).problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), clean);
});

test("item6: negative control -- a block permissions: whose scoped mapping is on the next lines is not flagged", () => {
    const clean = jobWrap("permissions:\n      contents: read");
    assert.ok(!lintWorkflowText(clean).problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), clean);
});

test("item4: permissions: write-all is flagged under a YAML tag, case variant, and alias; scoped mapping is not", () => {
    const bad = [
        "permissions: !!str write-all\non: pull_request\njobs:\n  a:\n    steps:\n" + PINNED,
        "permissions:\n  contents: read\non: pull_request\njobs:\n  a:\n    permissions: !!str write-all\n    steps:\n" + PINNED,
        "permissions: WRITE-ALL\non: pull_request\njobs:\n  a:\n    steps:\n" + PINNED,
        "permissions: Write-All\non: pull_request\njobs:\n  a:\n    steps:\n" + PINNED,
        "x: &wa write-all\npermissions: *wa\non: pull_request\njobs:\n  a:\n    steps:\n" + PINNED,
    ];
    for (const t of bad) assert.ok(lintWorkflowText(t).problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), t);
    // negative control: a job-level mapping granting write to a specific scope
    // (not write-all) must not be flagged by this code, only by NOT_READ_ONLY
    // at the top level, which this workflow already satisfies.
    const scoped =
        "permissions:\n  contents: read\non: pull_request\njobs:\n  a:\n    permissions:\n      contents: write\n    steps:\n" + PINNED;
    assert.ok(!lintWorkflowText(scoped).problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"));
});

// ---- #95 P2 follow-up: split-colon flow mappings ----

test("P2a: split-colon flow mapping ({permissions\\n  : write-all}) is flagged", () => {
    const text = "permissions: {permissions\n  : write-all}\non: pull_request\njobs:\n  a:\n    steps:\n" + PINNED;
    const r = lintWorkflowText(text);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("P2a: split-colon flow mapping at job level is flagged", () => {
    const text = jobWrap("b: { jobs2:\n  { permissions\n   : write-all } }");
    const r = lintWorkflowText(text);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("P2a: negative control -- split-colon flow mapping with a safe read-all value is not flagged", () => {
    const text = "permissions: {permissions\n  : read-all}\non: pull_request\njobs:\n  a:\n    steps:\n" + PINNED;
    const r = lintWorkflowText(text);
    assert.ok(!r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

// ---- #95 P2 follow-up: unsafe merge-key permission inheritance ----

test("P2b: merge key (<<: *x) at job level inheriting an anchor with permissions: write-all is flagged", () => {
    const text =
        "permissions:\n  contents: read\non: pull_request\n" +
        "x: &x\n  permissions: write-all\n" +
        "jobs:\n  a:\n    <<: *x\n    steps:\n" +
        PINNED;
    const r = lintWorkflowText(text);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("P2b: merge key at workflow level inheriting an anchor with permissions: write-all is flagged", () => {
    const text = "x: &x\n  permissions: write-all\n<<: *x\non: pull_request\n" + job();
    const r = lintWorkflowText(text);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("P2b: merge-sourced write scope inside a permissions mapping (<<: *x bringing in contents: write) is flagged even though a direct explicit write scope is allowed", () => {
    const text =
        "x: &x\n  contents: write\n" +
        "permissions:\n  <<: *x\n  actions: read\n" +
        "on: pull_request\n" +
        job();
    const r = lintWorkflowText(text);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("P2b: a merge key placed alongside an explicit (safe) permissions key at job level is still flagged, not shadowed by the override", () => {
    const text =
        "permissions:\n  contents: read\non: pull_request\n" +
        "x: &x\n  permissions: write-all\n" +
        "jobs:\n  a:\n    <<: *x\n    permissions:\n      contents: read\n    steps:\n" +
        PINNED;
    const r = lintWorkflowText(text);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("P2b: negative control -- a merge key whose anchor contains only a read-all/safe permissions fragment is not flagged", () => {
    const text =
        "permissions:\n  contents: read\non: pull_request\n" +
        "x: &x\n  permissions: read-all\n" +
        "jobs:\n  a:\n    <<: *x\n    steps:\n" +
        PINNED;
    const r = lintWorkflowText(text);
    assert.ok(!r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("P2b: negative control -- a merge key bringing in only read/none scopes to a permissions mapping is not flagged", () => {
    const text =
        "x: &x\n  contents: read\n" +
        "permissions:\n  <<: *x\n  actions: none\n" +
        "on: pull_request\n" +
        job();
    const r = lintWorkflowText(text);
    assert.ok(!r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("P2b: negative control -- a direct (non-merge) job-level write scope stays allowed (existing policy unchanged)", () => {
    const text = jobWrap("permissions:\n      contents: write");
    const r = lintWorkflowText(text);
    assert.ok(!r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

process.stdout.write(`\n${passed} passing\n`);
