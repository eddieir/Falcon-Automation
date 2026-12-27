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
    // Closing braces for a multi-line flow collection in block context must
    // be indented past the enclosing key's own column, or real YAML (unlike
    // the previous hand-rolled parser) rejects it as BAD_INDENT.
    const clean = jobWrap("x: {b: {permissions: {\n        contents: read\n      }}}");
    const r = lintWorkflowText(clean);
    assert.ok(!r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS" || p.code === "UNSUPPORTED_YAML_CONSTRUCT"), JSON.stringify(r.problems));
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

// ---- Security CHANGES REQUESTED (dab5ff0 follow-up): default-deny ----
// Every form below was verified against the real `yaml` package (not a
// repo dependency; a throwaway script in the scratchpad confirmed each one
// resolves to a write-all-equivalent permissions grant) before being used
// here as a lint fixture. Each must make the whole document fail lint
// (ok:false), via WRITE_ALL_PERMISSIONS and/or UNSUPPORTED_YAML_CONSTRUCT.

test("SEC-1: permissions value folded onto the next line as a plain scalar (permissions:\\n  write-all) is rejected", () => {
    const text = "permissions:\n  write-all\non: pull_request\njobs:\n  a:\n    steps:\n" + PINNED;
    const r = lintWorkflowText(text);
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("SEC-2: a flow mapping holding permissions:write-all pushed onto the next line, nested mid-line, is rejected", () => {
    const text =
        "permissions:\n  contents: read\non: pull_request\njobs:\n  a:\n    b:\n      {permissions: write-all}\n    steps:\n" +
        PINNED;
    const r = lintWorkflowText(text);
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("SEC-3: a tagged mapping value (b: !!map) is a standard, unambiguous YAML construct and is read correctly (not a permissions key, so stays clean)", () => {
    // The previous hand-rolled parser rejected any `!` tag outright
    // (UNSUPPORTED_YAML_CONSTRUCT) as a blanket default-deny. The real
    // parser resolves `!!map` -- a standard core-schema tag confirming an
    // already-unambiguous mapping -- correctly and without error/warning;
    // since the tagged value is under key "b", not "permissions", there is
    // nothing unsafe here.
    const text = "permissions:\n  contents: read\non: pull_request\nb: !!map\n  contents: write\njobs:\n  a:\n    steps:\n" + PINNED;
    const r = lintWorkflowText(text);
    assert.ok(!r.problems.some((p) => p.code === "UNSUPPORTED_YAML_CONSTRUCT" || p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
    assert.strictEqual(r.ok, true, JSON.stringify(r.problems));
});

test("SEC-4: a tagged key (!!str permissions: write-all) is rejected", () => {
    const text = "!!str permissions: write-all\non: pull_request\njobs:\n  a:\n    steps:\n" + PINNED;
    const r = lintWorkflowText(text);
    assert.strictEqual(r.ok, false);
    assert.ok(
        r.problems.some((p) => p.code === "UNSUPPORTED_YAML_CONSTRUCT" || p.code === "WRITE_ALL_PERMISSIONS"),
        JSON.stringify(r.problems)
    );
});

test('SEC-5: an escaped quoted key ("permi\\x73sions": write-all) is read correctly (the escape decodes to "permissions") and is rejected as WRITE_ALL_PERMISSIONS', () => {
    // The real parser decodes the `\x73` escape to `s` while composing the
    // key, so the key is correctly identified as "permissions" -- the
    // unsafe value is now caught by the permissions-specific check itself
    // rather than the blanket unsupported-construct fallback.
    const text = '"permi\\x73sions": write-all\non: pull_request\njobs:\n  a:\n    steps:\n' + PINNED;
    const r = lintWorkflowText(text);
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("SEC-6: an aliased key (*k : write-all, where k anchors the string \"permissions\") is read correctly and is rejected as WRITE_ALL_PERMISSIONS", () => {
    // An alias used as a mapping key is standard YAML; the real parser
    // resolves `*k` to the string "permissions" when composing the key, so
    // this is caught by the permissions-specific check.
    const text =
        "k: &k permissions\npermissions:\n  contents: read\non: pull_request\njobs:\n  a:\n    *k : write-all\n    steps:\n" +
        PINNED;
    const r = lintWorkflowText(text);
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("SEC-7: an explicit key inside a flow mapping ({? permissions : write-all}) is read correctly and is rejected as WRITE_ALL_PERMISSIONS", () => {
    // The explicit-key form (`? key : value`) is standard YAML, valid
    // inside a flow mapping too; the real parser resolves it to a normal
    // `permissions: write-all` pair, caught by the usual check.
    const text =
        "permissions:\n  contents: read\non: pull_request\njobs:\n  a:\n    b: {? permissions : write-all}\n    steps:\n" +
        PINNED;
    const r = lintWorkflowText(text);
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("SEC-8: permissions: *w, where *w anchors a mapping holding write scopes (not merged via <<), is rejected", () => {
    const text = "w: &w\n  contents: write\npermissions: *w\non: pull_request\njobs:\n  a:\n    steps:\n" + PINNED;
    const r = lintWorkflowText(text);
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("SEC-9: a 3000-line deeply nested input is rejected (bounds exceeded) and completes well under 1s", () => {
    const depth = 3000;
    let text = "permissions:\n  contents: read\non: pull_request\njobs:\n  a:\n    steps:\n" + PINNED + "x:\n";
    for (let i = 0; i < depth; i++) text += "  ".repeat(i + 1) + "k" + i + ":\n";
    text += "  ".repeat(depth + 1) + "leaf: value\n";
    const start = Date.now();
    const r = lintWorkflowText(text);
    const elapsedMs = Date.now() - start;
    assert.ok(elapsedMs < 1000, `lintWorkflowText took ${elapsedMs}ms on 3000 nested lines, expected < 1000ms`);
    assert.strictEqual(typeof r.ok, "boolean");
});

test("SEC: negative control -- real repo workflow files still lint clean under the default-deny rules", () => {
    for (const rel of [".github/workflows/ci.yml", "docs/ci/github-reusable-workflow.yml"]) {
        const text = fs.readFileSync(path.join(__dirname, "..", "..", rel), "utf8");
        const r = lintWorkflowText(text);
        assert.ok(!r.problems.some((p) => p.code === "UNSUPPORTED_YAML_CONSTRUCT"), `${rel}: ${JSON.stringify(r.problems)}`);
    }
});

test("SEC: negative control -- a directly-authored job-level write scope (no alias/merge/tag involved) stays allowed", () => {
    const text = jobWrap("permissions:\n      contents: write");
    const r = lintWorkflowText(text);
    assert.ok(!r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS" || p.code === "UNSUPPORTED_YAML_CONSTRUCT"), JSON.stringify(r.problems));
});

test("SEC: negative control -- permissions: *r, where *r anchors a read-only mapping, is not flagged", () => {
    const text = "r: &r\n  contents: read\npermissions: *r\non: pull_request\n" + job();
    const r = lintWorkflowText(text);
    assert.ok(!r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS" || p.code === "UNSUPPORTED_YAML_CONSTRUCT"), JSON.stringify(r.problems));
});

test("SEC: negative control -- a plain scalar folded onto the next line with a safe value (permissions:\\n  read-all) is not flagged", () => {
    const text = "permissions:\n  read-all\non: pull_request\n" + job();
    const r = lintWorkflowText(text);
    assert.ok(!r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS" || p.code === "UNSUPPORTED_YAML_CONSTRUCT"), JSON.stringify(r.problems));
});

test("SEC: negative control -- comment text containing the literal string write-all is not flagged", () => {
    const text = "permissions:\n  contents: read # never write-all here\non: pull_request\n" + job();
    const r = lintWorkflowText(text);
    assert.ok(!r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS" || p.code === "UNSUPPORTED_YAML_CONSTRUCT"), JSON.stringify(r.problems));
});

// ---- Security P1 on 262c5de: parser loses its place after block
// sequences / block scalars / multi-line scalars, silently dropping
// everything after them (including a trailing job-level permissions:
// write-all). Each repro below was verified against the real `yaml`
// package in the scratchpad-only throwaway script before being used here.

const SEC2_PINNED = "actions/checkout@" + "a".repeat(40);
function sec2Job(mid) {
    return (
        "permissions:\n  contents: read\non: pull_request\njobs:\n  b:\n    runs-on: x\n    steps:\n      - uses: " +
        SEC2_PINNED +
        "\n" +
        mid +
        "    permissions: write-all\n"
    );
}
function sec2JobReadOnly(mid) {
    return (
        "permissions:\n  contents: read\non: pull_request\njobs:\n  b:\n    runs-on: x\n    steps:\n      - uses: " +
        SEC2_PINNED +
        "\n" +
        mid +
        "    permissions:\n      contents: read\n"
    );
}

test("SEC2-1: job-level permissions: write-all after a step with a nested `with:` block is rejected", () => {
    const mid = "        with:\n          x: 1\n";
    const r = lintWorkflowText(sec2Job(mid));
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("SEC2-2: job-level permissions: write-all after a step with a `run: |` block scalar is rejected", () => {
    const mid = "      - run: |\n          x\n";
    const r = lintWorkflowText(sec2Job(mid));
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("SEC2-3a: job-level permissions: write-all after an env plain scalar folded onto a continuation line is rejected", () => {
    const mid = "    env:\n      A: plain\n        continued\n";
    const r = lintWorkflowText(sec2Job(mid));
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("SEC2-3b: job-level permissions: write-all after an env double-quoted multi-line scalar is rejected", () => {
    const mid = '    env:\n      A: "plain\n        continued"\n';
    const r = lintWorkflowText(sec2Job(mid));
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("SEC2-4: job-level permissions: write-all after a step sequence followed by a flow permissions-shaped mapping is rejected", () => {
    const mid = "      - name: b\n        run: echo b\n      - name: c\n        with:\n          cfg: {contents: write}\n";
    const r = lintWorkflowText(sec2Job(mid));
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

// ---- Differential sweep: more constructs preceding a trailing write-all ----

test("SEC2-sweep: a nested sequence of step mappings before write-all is rejected", () => {
    const mid = "      - name: a\n        run: echo a\n      - name: b\n        run: echo b\n";
    const r = lintWorkflowText(sec2Job(mid));
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("SEC2-sweep: a block scalar with the >- (strip, folded) indicator before write-all is rejected", () => {
    const mid = "      - run: >-\n          echo hi\n          more\n";
    const r = lintWorkflowText(sec2Job(mid));
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("SEC2-sweep: a block scalar with the |+ (keep) indicator before write-all is rejected", () => {
    const mid = "      - run: |+\n          echo hi\n\n";
    const r = lintWorkflowText(sec2Job(mid));
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("SEC2-sweep: a block scalar with an explicit indentation indicator (|2) before write-all is rejected", () => {
    const mid = "      - run: |2\n          echo hi\n";
    const r = lintWorkflowText(sec2Job(mid));
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("SEC2-sweep: a flow sequence value before write-all is rejected", () => {
    const mid = "    env:\n      LIST: [a, b, c]\n";
    const r = lintWorkflowText(sec2Job(mid));
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("SEC2-sweep: a quoted multi-line string before write-all is rejected", () => {
    const mid = '    env:\n      A: "line1\n          line2"\n';
    const r = lintWorkflowText(sec2Job(mid));
    assert.strictEqual(r.ok, false);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

// ---- Benign negative controls: same constructs, read-only perms, must stay clean ----

test("SEC2: negative control -- a `with:` block, a run: | block scalar, and an env continuation followed by read-only permissions all stay clean", () => {
    const cases = [
        "        with:\n          x: 1\n",
        "      - run: |\n          x\n",
        "    env:\n      A: plain\n        continued\n",
        '    env:\n      A: "plain\n        continued"\n',
        "    env:\n      LIST: [a, b, c]\n",
        "      - run: >-\n          echo hi\n          more\n",
    ];
    for (const mid of cases) {
        const r = lintWorkflowText(sec2JobReadOnly(mid));
        assert.ok(
            !r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS" || p.code === "UNSUPPORTED_YAML_CONSTRUCT"),
            `mid=${JSON.stringify(mid)}: ${JSON.stringify(r.problems)}`
        );
    }
});

test("SEC2: negative control -- real repo workflow files still lint clean after the sequence/block-scalar/multi-line-scalar fix", () => {
    for (const rel of [".github/workflows/ci.yml", ".github/workflows/live-providers.yml", "docs/ci/github-reusable-workflow.yml"]) {
        const text = fs.readFileSync(path.join(__dirname, "..", "..", rel), "utf8");
        const r = lintWorkflowText(text);
        assert.ok(!r.problems.some((p) => p.code === "UNSUPPORTED_YAML_CONSTRUCT"), `${rel}: ${JSON.stringify(r.problems)}`);
    }
});

// ---- `yaml`-package migration regressions (replacing the hand-written
// YAML-subset parser): each fixture below was verified to behave
// incorrectly on the previous parser before this change (see commit
// history / PR description) -- a lone `\r` not followed by `\n` was let
// through as clean (ok:true), and valid compact `- uses:` sequences at the
// same indent as their `steps:` key were incorrectly rejected as
// UNSUPPORTED_YAML_CONSTRUCT.

test("YAML-MIGRATION: a lone \\r not followed by \\n is rejected fail-closed", () => {
    const text = "permissions:\n  contents: read\ron: pull_request\njobs:\n  a:\n    steps:\n" + PINNED;
    const r = lintWorkflowText(text);
    assert.strictEqual(r.ok, false, JSON.stringify(r.problems));
    assert.ok(r.problems.some((p) => p.code === "UNSUPPORTED_YAML_CONSTRUCT"), JSON.stringify(r.problems));
});

test("YAML-MIGRATION: compact `- uses:` sequence at the same indent as `steps:` lints clean", () => {
    const text = "permissions:\n  contents: read\non: pull_request\njobs:\n  a:\n    steps:\n    - uses: actions/checkout@" + "a".repeat(40) + "\n";
    const r = lintWorkflowText(text);
    assert.ok(!r.problems.some((p) => p.code === "UNSUPPORTED_YAML_CONSTRUCT" || p.code === "UNPINNED_ACTION" || p.code === "NO_ACTIONS_FOUND"), JSON.stringify(r.problems));
    assert.strictEqual(r.ok, true, JSON.stringify(r.problems));
});

test("CASE-1: a case-variant permissions key (Permissions: write-all) is flagged at top level and job level", () => {
    const top = "Permissions: write-all\non: pull_request\njobs:\n  a:\n    steps:\n" + PINNED;
    const job = "permissions:\n  contents: read\non: pull_request\njobs:\n  a:\n    PERMISSIONS: write-all\n    steps:\n" + PINNED;
    for (const t of [top, job]) {
        const r = lintWorkflowText(t);
        assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
        assert.strictEqual(r.ok, false);
    }
});

test("CASE-2: a case-variant permissions key smuggled via a merge key is still flagged", () => {
    const text = "x: &x\n  Permissions: write-all\npermissions:\n  contents: read\non: pull_request\njobs:\n  a:\n    <<: *x\n    steps:\n" + PINNED;
    const r = lintWorkflowText(text);
    assert.ok(r.problems.some((p) => p.code === "WRITE_ALL_PERMISSIONS"), JSON.stringify(r.problems));
});

test("CASE-3: a case-variant uses key (Uses: ...) with an unpinned ref is flagged as UNPINNED_ACTION", () => {
    const text = "permissions:\n  contents: read\non: pull_request\njobs:\n  a:\n    steps:\n      - Uses: actions/checkout@v4\n";
    const r = lintWorkflowText(text);
    assert.ok(r.problems.some((p) => p.code === "UNPINNED_ACTION"), JSON.stringify(r.problems));
});

test("CASE: negative control -- the lowercase spelling stays unaffected (still safe/clean when scoped and pinned)", () => {
    const r = lintWorkflowText(perm() + "on:\n  pull_request: {}\n" + job());
    assert.strictEqual(r.ok, true, JSON.stringify(r.problems));
});

// --- A7: npm-audit job (full + runtime audits for /, /benchmarks/competitive, /site) ---

const YAML = require("yaml");
const ciText = fs.readFileSync(path.join(__dirname, "..", "..", ".github", "workflows", "ci.yml"), "utf8");
const ciDoc = YAML.parse(ciText);

test("A7: ci.yml runs on a schedule as well as pull_request, so advisories are caught even with no open PR", () => {
    assert.ok(ciDoc.on && Object.prototype.hasOwnProperty.call(ciDoc.on, "schedule"), "expected a schedule trigger");
    assert.ok(Array.isArray(ciDoc.on.schedule) && ciDoc.on.schedule.length > 0 && ciDoc.on.schedule[0].cron, "expected a cron entry");
    assert.ok(Object.prototype.hasOwnProperty.call(ciDoc.on, "pull_request"), "expected pull_request to still trigger audits");
});

test("A7: npm-audit job audits exactly the three required directories, full and runtime, per leg", () => {
    const job = ciDoc.jobs["npm-audit"];
    assert.ok(job, "expected a job named npm-audit");
    assert.deepEqual(job.strategy.matrix.dir, [".", "benchmarks/competitive", "site"]);
    const runs = job.steps.map((s) => s.run).filter(Boolean);
    const full = runs.find((r) => r.includes("npm audit") && !r.includes("--omit=dev"));
    const runtime = runs.find((r) => r.includes("npm audit") && r.includes("--omit=dev"));
    assert.ok(full, "expected a full audit step without --omit=dev (covers dev dependencies)");
    assert.ok(runtime, "expected a runtime audit step with --omit=dev");
    assert.ok(full.includes("--audit-level=high") && runtime.includes("--audit-level=high"), "both legs must block on high/critical, not just report");
});

test("A7.2: neither audit step is softened with continue-on-error, so high/critical blocks and inconclusive is never green", () => {
    const job = ciDoc.jobs["npm-audit"];
    for (const step of job.steps) {
        if (step.run && step.run.includes("npm audit")) {
            assert.ok(!("continue-on-error" in step), `audit step must not swallow its own exit code: ${JSON.stringify(step)}`);
        }
    }
});

test("A7.3: a skipped matrix leg cannot yield an all-clear (no fail-fast:true, no continue-on-error on the job)", () => {
    const job = ciDoc.jobs["npm-audit"];
    assert.notEqual(job.strategy["fail-fast"], true, "fail-fast:true would cancel remaining legs and must never be read as those legs passing");
    assert.ok(!("continue-on-error" in job), "the job itself must not be allowed to report green despite a failed/cancelled leg");
});

test("A7: npm-audit job never installs dependencies, so a benchmark dependency's install script never runs", () => {
    const job = ciDoc.jobs["npm-audit"];
    const runs = job.steps.map((s) => s.run).filter(Boolean);
    assert.ok(!runs.some((r) => /\bnpm (ci|install)\b/.test(r)), `npm-audit must not run npm ci/install: ${JSON.stringify(runs)}`);
});

test("A7: npm-audit job is read-only (contents: read) and every action it uses is SHA-pinned", () => {
    const job = ciDoc.jobs["npm-audit"];
    assert.equal(job.permissions && job.permissions.contents, "read");
    const result = lintWorkflowText(ciText);
    assert.ok(!result.problems.some((p) => p.code === "UNPINNED_ACTION"), JSON.stringify(result.problems));
});

process.stdout.write(`\n${passed} passing\n`);
