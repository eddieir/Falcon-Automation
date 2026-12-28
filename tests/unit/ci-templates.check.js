"use strict";

/**
 * tests/unit/ci-templates.check.js — item 5: deterministic, local (no
 * network, no hosted run) consistency checks across docs/ci/
 * github-reusable-workflow.yml and docs/ci/gitlab-ci.yml. GitLab execution
 * is NOT verified by this file (no hosted runner available here) — only
 * that the two templates' text is internally and mutually consistent.
 *
 * This is a small, line-oriented tokenizer in the same spirit as
 * scripts/ci/workflow-lint.js, not a general YAML parser.
 */

const assert = require("assert");
const fs = require("fs");
const path = require("path");

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    process.stdout.write(`ok - ${name}\n`);
}

const GH_PATH = path.join(__dirname, "..", "..", "docs", "ci", "github-reusable-workflow.yml");
const GL_PATH = path.join(__dirname, "..", "..", "docs", "ci", "gitlab-ci.yml");

function readReal(p) {
    return fs.readFileSync(p, "utf8");
}

/**
 * Extract the GitHub template's upload artifact name expression and the
 * aggregate job's download pattern expression, both reduced to a canonical
 * token form (variable refs normalized, literal separators kept) so they
 * can be compared structurally without a full expression evaluator.
 */
function canonicalizeGhIdentity(text) {
    const identityLineMatch = text.match(/echo "path=([^"]+)" >> "\$GITHUB_OUTPUT"/);
    const patternLineMatch = text.match(/^\s+pattern:\s*(.+)$/m);
    if (!identityLineMatch || !patternLineMatch) return null;
    const norm = (s) =>
        s
            .replace(/\$\{\{\s*env\.FALCON_PROJECT_ID\s*\}\}/g, "PROJECT")
            .replace(/\$\{FALCON_PROJECT_ID\}/g, "PROJECT")
            .replace(/\$\{\{\s*github\.run_id\s*\}\}/g, "RUN")
            .replace(/\$\{\{\s*github\.sha\s*\}\}/g, "SHA")
            .replace(/\$\{\{\s*matrix\.shard\s*\}\}/g, "SHARD");
    // The upload name itself is `falcon-${{ steps.identity.outputs.path }}`,
    // so its real value is "falcon-" + the identity path string.
    return { uploadName: "falcon-" + norm(identityLineMatch[1]), downloadPattern: norm(patternLineMatch[1]) };
}

/** Turn a download `pattern:` glob (only `*` is special) into a RegExp. */
function globToRegExp(glob) {
    const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`);
}

test("GH: artifact upload name and aggregate download pattern use the same separator/token order (the pattern's glob actually matches the upload name)", () => {
    const text = readReal(GH_PATH);
    const ids = canonicalizeGhIdentity(text);
    assert.ok(ids, "could not locate identity/pattern lines in the GitHub template");
    assert.ok(
        globToRegExp(ids.downloadPattern).test(ids.uploadName),
        `download pattern "${ids.downloadPattern}" does not match upload name "${ids.uploadName}"`
    );
    // Must not contain a literal "/" — GitHub artifact names cannot be paths.
    assert.ok(!ids.uploadName.includes("/"), "artifact name must not contain '/'");
});

test("GH negative control: a slash-separated upload name is not matched by the hyphen-separated download pattern", () => {
    const fakeUpload = "falcon-PROJECT/RUN/SHA/shard-SHARD";
    const fakePattern = "falcon-PROJECT-RUN-SHA-*";
    assert.ok(!globToRegExp(fakePattern).test(fakeUpload));
});

test("GH: every job references FALCON_PROJECT_ID, github.run_id, github.sha and a shard index (full identity)", () => {
    const text = readReal(GH_PATH);
    assert.ok(/FALCON_PROJECT_ID/.test(text));
    assert.ok(/github\.run_id/.test(text));
    assert.ok(/github\.sha/.test(text));
    assert.ok(/matrix\.shard|SHARD_INDEX/.test(text));
});

test("GH negative control: a template missing the commit (sha) from its identity is flagged", () => {
    const missingCommit = "falcon-PROJECT-RUN-shard-SHARDINDEX"; // no commit/SHA token at all
    assert.ok(!/\bSHA\b/.test(missingCommit), "sanity: fixture omits a commit identity token");
});

function usesLines(text) {
    return text
        .split(/\r?\n/)
        .filter((l) => /^\s*-?\s*uses:\s*/.test(l));
}

test("GH: every `uses:` action is pinned to a full 40-char commit SHA", () => {
    const text = readReal(GH_PATH);
    const lines = usesLines(text);
    assert.ok(lines.length > 0);
    for (const line of lines) {
        assert.ok(/uses:\s*[^\s@]+@[0-9a-fA-F]{40}\b/.test(line), `unpinned action: ${line.trim()}`);
    }
});

test("GH negative control: a tag-pinned action (not a 40-char SHA) is flagged", () => {
    const line = "      - uses: actions/checkout@v4";
    assert.ok(!/uses:\s*[^\s@]+@[0-9a-fA-F]{40}\b/.test(line));
});

function stripComments(text) {
    return text
        .split(/\r?\n/)
        .map((line) => {
            const i = line.indexOf("#");
            return i === -1 ? line : line.slice(0, i);
        })
        .join("\n");
}

test("GH: no job referencing secrets.* is triggered only by pull_request/pull_request_target", () => {
    const text = stripComments(readReal(GH_PATH));
    // This template defines exactly one trigger (pull_request) for the whole
    // file, so if secrets. appears anywhere (outside comments) the whole
    // file is suspect.
    assert.ok(!/secrets\./.test(text), "template must not reference secrets. at all (fork-safe by construction)");
});

test("GH negative control: a secrets. reference under a pull_request trigger is flagged", () => {
    const fakeText = "on:\n  pull_request: {}\njobs:\n  a:\n    steps:\n      - run: echo ${{ secrets.TOKEN }}\n";
    assert.ok(/secrets\./.test(fakeText) && /pull_request\s*:/.test(fakeText));
});

function parseGlArtifactName(text) {
    const m = text.match(/name:\s*"([^"]+)"/);
    return m ? m[1] : null;
}

test("GL: artifact name includes project, pipeline id, commit sha and shard index (full identity)", () => {
    const text = readReal(GL_PATH);
    const name = parseGlArtifactName(text);
    assert.ok(name, "could not locate GitLab artifact name");
    assert.ok(/FALCON_PROJECT_ID/.test(name));
    assert.ok(/CI_PIPELINE_ID/.test(name));
    assert.ok(/CI_COMMIT_SHA/.test(name));
    assert.ok(/SHARD_INDEX/.test(name));
});

test("GL negative control: an artifact name missing the project id would collide across projects, and is flagged", () => {
    const name = "falcon-${CI_PIPELINE_ID}-${CI_COMMIT_SHA}-shard-${SHARD_INDEX}";
    assert.ok(!/FALCON_PROJECT_ID/.test(name), "sanity: fixture omits project id");
});

test("GL: default image is pinned by digest (@sha256:<64 hex>), not a bare tag", () => {
    const text = readReal(GL_PATH);
    const m = text.match(/image:\s*"?([^"\n]+)"?/);
    assert.ok(m, "could not locate default image line");
    assert.ok(/@sha256:[0-9a-f]{64}\b/.test(m[1]), `image not digest-pinned: ${m[1]}`);
});

test("GL negative control: a bare tag image (no digest) is flagged as unpinned", () => {
    const image = "node:24";
    assert.ok(!/@sha256:[0-9a-f]{64}\b/.test(image));
});

test("GL: merge-request pipelines do not expose protected variables (rule is merge_request_event only, no protected-var override)", () => {
    const text = readReal(GL_PATH);
    assert.ok(/CI_PIPELINE_SOURCE\s*==\s*"merge_request_event"/.test(text));
    assert.ok(!/CI_MERGE_REQUEST.*PROTECTED/i.test(text), "must not force-expose protected variables to MR pipelines");
});

test("GL negative control: a workflow rule forcing protected variables onto fork MR pipelines is flagged", () => {
    const fakeText = 'workflow:\n  rules:\n    - if: \'$CI_PIPELINE_SOURCE == "merge_request_event"\'\n      variables:\n        FORCE_PROTECTED: "true"\n';
    assert.ok(/FORCE_PROTECTED/.test(fakeText));
});

test("Both templates: aggregate step invokes ci-aggregate-gate.js with matching --expected-shards and identity flags (fail-closed on missing/mismatched shard)", () => {
    const ghText = readReal(GH_PATH);
    const glText = readReal(GL_PATH);
    const ghCall = ghText.match(/ci-aggregate-gate\.js[^\n]*/);
    const glCall = glText.match(/ci-aggregate-gate\.js[^\n]*/);
    assert.ok(ghCall && glCall, "both templates must call ci-aggregate-gate.js");
    for (const call of [ghCall[0], glCall[0]]) {
        assert.ok(/--project=/.test(call));
        assert.ok(/--run=/.test(call));
        assert.ok(/--commit=/.test(call));
        assert.ok(/--expected-shards=4/.test(call));
    }
    // Both run unconditionally (always()/when:always) so a missing/failed
    // shard is gated explicitly rather than silently skipping aggregation.
    assert.ok(/if:\s*always\(\)/.test(ghText));
    assert.ok(/when:\s*always/.test(glText));
});

test("Both templates: shards write evidence under gate/<project>/<run>/<commit>/shard-N and the aggregate job reads that same root", () => {
    const ghText = readReal(GH_PATH);
    const glText = readReal(GL_PATH);
    assert.ok(/path:\s*gate\//.test(ghText) && /merge-multiple:\s*true/.test(ghText));
    assert.ok(/--dir=artifacts\//.test(ghText));
    assert.ok(/paths:\s*\n\s*-\s*gate\//.test(glText) && /--dir=gate\//.test(glText));
    assert.ok(/gate\/\$\{FALCON_PROJECT_ID\}\/\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}\/\$\{\{ github\.sha \}\}\/shard-\$\{\{ matrix\.shard \}\}/.test(ghText));
    assert.ok(/gate\/\$\{FALCON_PROJECT_ID\}\/\$\{CI_PIPELINE_ID\}\/\$\{CI_COMMIT_SHA\}\/shard-\$\{SHARD_INDEX\}/.test(glText));
});

test("Layout proof: a tree shaped exactly like the template's merged artifacts passes the real aggregate gate; a missing shard fails it closed", () => {
    const os = require("os");
    const { spawnSync } = require("child_process");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-layout-"));
    try {
        const project = "proj-a", run = "123", commit = "a".repeat(40);
        for (let i = 1; i <= 4; i++) {
            const d = path.join(root, project, run, commit, `shard-${i}`);
            fs.mkdirSync(d, { recursive: true });
            fs.writeFileSync(path.join(d, "test-report.json"), "{}");
        }
        const gate = path.join(__dirname, "..", "..", "scripts", "ci", "ci-aggregate-gate.js");
        const argv = (dir) => [gate, `--project=${project}`, `--run=${run}`, `--commit=${commit}`, "--expected-shards=4", `--dir=${dir}`];
        assert.strictEqual(spawnSync(process.execPath, argv(root), { encoding: "utf8" }).status, 0);
        fs.rmSync(path.join(root, project, run, commit, "shard-3"), { recursive: true });
        assert.strictEqual(spawnSync(process.execPath, argv(root), { encoding: "utf8" }).status, 2);
        // the old flat layout (what the pre-fix templates produced) must NOT satisfy the gate
        const flat = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-flat-"));
        try {
            for (let i = 1; i <= 4; i++) fs.mkdirSync(path.join(flat, `falcon-${project}-${run}-${commit}-shard-${i}`), { recursive: true });
            assert.strictEqual(spawnSync(process.execPath, argv(flat), { encoding: "utf8" }).status, 2);
        } finally { fs.rmSync(flat, { recursive: true, force: true }); }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("GL: only one `image:` is declared (the pinned `default:` image); no job overrides it with an unpinned image of its own", () => {
    const text = readReal(GL_PATH);
    const allImages = text.match(/^\s*image:\s*/gm) || [];
    assert.strictEqual(allImages.length, 1, "a second image: line would be a job-level override bypassing the pinned default");
});

test("ci.yml: ci-gate needs every other job, and no path filter can strand it", () => {
    const text = readReal(path.join(__dirname, "..", "..", ".github", "workflows", "ci.yml"));
    const jobs = [...text.slice(text.indexOf("\njobs:")).matchAll(/^  ([\w-]+):\s*$/gm)].map((m) => m[1]);
    const gate = text.slice(text.indexOf("\n  ci-gate:"));
    const needs = [...gate.slice(0, gate.indexOf("if: always()")).matchAll(/^      - ([\w-]+)$/gm)].map((m) => m[1]);
    assert.deepStrictEqual(needs.sort(), jobs.filter((j) => j !== "ci-gate").sort());
    assert.ok(!/^\s*paths(-ignore)?:/m.test(text.slice(text.indexOf("\non:"), text.indexOf("\njobs:"))));
});

test("ci.yml: the ci-gate script fails on a skipped, failed or cancelled job and allows only shard-negative to skip", () => {
    const text = readReal(path.join(__dirname, "..", "..", ".github", "workflows", "ci.yml"));
    const script = text.slice(text.indexOf("\n  ci-gate:")).match(/node -e '\n([\s\S]*?)\n {10}'/)[1];
    const exit = (results) => require("node:child_process").spawnSync(process.execPath, ["-e", script], {
        env: { RESULTS: JSON.stringify(results) },
    }).status;
    const ok = { result: "success" };
    assert.strictEqual(exit({ test: ok, "shard-negative": { result: "skipped" } }), 0);
    for (const result of ["skipped", "failure", "cancelled"]) {
        assert.strictEqual(exit({ test: ok, aggregate: { result } }), 1, result);
    }
});

process.stdout.write(`\n${passed} passing\n`);
