"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const ShardBundle = require("../../src/core/parallel/ShardBundle");
const { globMatch, compileAllowList, isAllowed, NAME_CHARSET } = require("../../scripts/ci/stage-evidence");

const SCRIPT = path.join(__dirname, "..", "..", "scripts", "ci", "stage-evidence.js");

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    process.stdout.write(`ok - ${name}\n`);
}

function mkdirTmp(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function run(args) {
    try {
        const stdout = execFileSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
        return { code: 0, stdout };
    } catch (e) {
        return { code: e.status, stdout: e.stdout ? e.stdout.toString() : "", stderr: e.stderr ? e.stderr.toString() : "" };
    }
}

// ── pure glob/allowlist unit tests ──────────────────────────────────────────

test("glob matches nested path with single star within a segment", () => {
    assert.ok(globMatch("reports/*.json", "reports/test-report.json"));
    assert.ok(!globMatch("reports/*.json", "reports/sub/test-report.json"));
});

test("** matches across directory boundaries", () => {
    assert.ok(globMatch("allure-report/**", "allure-report/data/suites/a.json"));
    assert.ok(globMatch("allure-report/**", "allure-report/index.html"));
});

test("every pattern shape used in the workflows matches what it should and no more", () => {
    const cases = [
        ["a.json", "a.json", true], ["a.json", "aXjson", false], ["a.json", "sub/a.json", false],
        ["history/*", "history/x.csv", true], ["history/*", "history/sub/x.csv", false],
        ["allure-results/*-result.json", "allure-results/u-result.json", true],
        ["allure-results/*-result.json", "allure-results/u-attachment.json", false],
        ["fragments/page-*.json", "fragments/page-.json", true], ["fragments/page-*.json", "fragments/page.json", false],
        ["**/error-context.md", "error-context.md", true], ["**/error-context.md", "a/b/error-context.md", true],
        ["**/*.png", "a/shot.png", true], ["**/*.png", "a/video.webm", false],
        ["allure-report/**", "allure-report", false], ["a*a", "a", false], ["?.json", "x.json", false],
    ];
    for (const [glob, rel, want] of cases) assert.strictEqual(globMatch(glob, rel), want, `${glob} vs ${rel}`);
});

test("exclusion glob (!) removes files matched by a broader include", () => {
    const allow = compileAllowList(["allure-report/**", "!allure-report/data/attachments/**"]);
    assert.ok(isAllowed("allure-report/index.html", allow));
    assert.ok(!isAllowed("allure-report/data/attachments/secret.png", allow));
});

test("NAME_CHARSET rejects disallowed characters", () => {
    assert.ok(NAME_CHARSET.test("reports/test-report.json"));
    assert.ok(!NAME_CHARSET.test("reports/test report.json"));
    assert.ok(!NAME_CHARSET.test("reports/$(whoami).json"));
});

// ── CLI integration tests ───────────────────────────────────────────────────

test("stages only allowlisted files; canary/secret/raw-trace names never staged", () => {
    const src = mkdirTmp("falcon-stage-src-");
    const out = mkdirTmp("falcon-stage-out-");
    fs.writeFileSync(path.join(src, "test-report.json"), "{}");
    fs.writeFileSync(path.join(src, "canary_state.json"), "{}");
    fs.writeFileSync(path.join(src, "AWS_SECRET_KEY.json"), "{}");
    fs.mkdirSync(path.join(src, "test-artifacts"));
    fs.writeFileSync(path.join(src, "test-artifacts", "trace.zip"), "x");

    const r = run(["--out=" + out, "--src=" + src, "--allow=test-report.json"]);
    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(out, "test-report.json")));
    assert.ok(!fs.existsSync(path.join(out, "canary_state.json")));
    assert.ok(!fs.existsSync(path.join(out, "AWS_SECRET_KEY.json")));
    assert.ok(!fs.existsSync(path.join(out, "test-artifacts")));
    assert.ok(/staged=1/.test(r.stdout));
});

test("symlink escape inside src is never staged", () => {
    const src = mkdirTmp("falcon-stage-src-");
    const out = mkdirTmp("falcon-stage-out-");
    const outsideFile = path.join(mkdirTmp("falcon-stage-outside-"), "secret.json");
    fs.writeFileSync(outsideFile, "{\"leak\":true}");
    fs.symlinkSync(outsideFile, path.join(src, "test-report.json"));

    const r = run(["--out=" + out, "--src=" + src, "--allow=test-report.json"]);
    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(out, "test-report.json")), "symlinked file must not be staged");
    assert.ok(/staged=0/.test(r.stdout));
});

test("traversal-shaped allow pattern cannot escape src", () => {
    const src = mkdirTmp("falcon-stage-src-");
    const out = mkdirTmp("falcon-stage-out-");
    fs.writeFileSync(path.join(src, "test-report.json"), "{}");

    const r = run(["--out=" + out, "--src=" + src, "--allow=../../etc/passwd"]);
    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(/staged=0/.test(r.stdout));
});

test("disallowed-named file (not matching the allowlist) is skipped", () => {
    const src = mkdirTmp("falcon-stage-src-");
    const out = mkdirTmp("falcon-stage-out-");
    fs.writeFileSync(path.join(src, "test-report.json"), "{}");
    fs.writeFileSync(path.join(src, "healing_logs.json"), "{}");

    const r = run(["--out=" + out, "--src=" + src, "--allow=test-report.json"]);
    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(out, "test-report.json")));
    assert.ok(!fs.existsSync(path.join(out, "healing_logs.json")));
    assert.ok(/skipped_not_allowed=1/.test(r.stdout));
});

test("missing required file blocks export with exit 2 and stages nothing", () => {
    const src = mkdirTmp("falcon-stage-src-");
    const out = mkdirTmp("falcon-stage-out-");
    fs.writeFileSync(path.join(src, "test-report.json"), "{}");

    const r = run(["--out=" + out, "--src=" + src, "--allow=test-report.json", "--require=run_history.json"]);
    assert.strictEqual(r.code, 2);
    assert.ok(!fs.existsSync(path.join(out, "test-report.json")), "nothing staged when a required file is missing");
});

test("corrupt (non-JSON) required file blocks export with exit 2", () => {
    const src = mkdirTmp("falcon-stage-src-");
    const out = mkdirTmp("falcon-stage-out-");
    fs.writeFileSync(path.join(src, "run_history.json"), "{not valid json");

    const r = run(["--out=" + out, "--src=" + src, "--allow=run_history.json", "--require=run_history.json"]);
    assert.strictEqual(r.code, 2);
});

test("valid required JSON allows the run to proceed and stage it", () => {
    const src = mkdirTmp("falcon-stage-src-");
    const out = mkdirTmp("falcon-stage-out-");
    fs.writeFileSync(path.join(src, "run_history.json"), JSON.stringify({ runs: [] }));

    const r = run(["--out=" + out, "--src=" + src, "--allow=run_history.json", "--require=run_history.json"]);
    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(out, "run_history.json")));
});

test("writes a manifest listing staged file counts", () => {
    const src = mkdirTmp("falcon-stage-src-");
    const out = mkdirTmp("falcon-stage-out-");
    fs.writeFileSync(path.join(src, "test-report.json"), "{}");

    const r = run(["--out=" + out, "--src=" + src, "--allow=test-report.json", "--manifest=my-manifest.json"]);
    assert.strictEqual(r.code, 0, r.stderr);
    const manifest = JSON.parse(fs.readFileSync(path.join(out, "my-manifest.json"), "utf8"));
    assert.strictEqual(manifest.staged, 1);
    assert.strictEqual(manifest.schema, "falcon.stage-manifest");
    assert.deepStrictEqual(manifest.files, ["test-report.json"]);
});

test("a non-empty --out is refused so stale files are never uploaded", () => {
    const src = mkdirTmp("falcon-stage-src-");
    const out = mkdirTmp("falcon-stage-out-");
    fs.writeFileSync(path.join(out, "stale.json"), "{}");
    const r = run(["--out=" + out, "--src=" + src, "--allow=*.json"]);
    assert.strictEqual(r.code, 1);
});

test("an unreadable sub-directory is counted, not silently dropped", () => {
    const src = mkdirTmp("falcon-stage-src-");
    const out = mkdirTmp("falcon-stage-out-");
    const locked = path.join(src, "locked");
    fs.mkdirSync(locked);
    fs.writeFileSync(path.join(locked, "a.json"), "{}");
    fs.chmodSync(locked, 0o000);
    let r;
    try {
        r = run(["--out=" + out, "--src=" + src, "--allow=**"]);
    } finally {
        fs.chmodSync(locked, 0o700);
    }
    assert.strictEqual(r.code, 0, r.stderr);
    if (process.getuid && process.getuid() === 0) return; // root can read it anyway
    const manifest = JSON.parse(fs.readFileSync(path.join(out, "stage-manifest.json"), "utf8"));
    assert.strictEqual(manifest.skipped.unreadableDirs, 1);
});

test("a missing --src blocks a required export", () => {
    const src = path.join(mkdirTmp("falcon-stage-src-"), "absent");
    const out = mkdirTmp("falcon-stage-out-");
    const r = run(["--out=" + out, "--src=" + src, "--allow=a.json", "--require=a.json"]);
    assert.strictEqual(r.code, 2);
});

test("usage error (no --allow) exits 1", () => {
    const src = mkdirTmp("falcon-stage-src-");
    const out = mkdirTmp("falcon-stage-out-");
    const r = run(["--out=" + out, "--src=" + src]);
    assert.strictEqual(r.code, 1);
});

// ── shard bundle stays merge-readable after staging ─────────────────────────

async function testAsync(name, fn) {
    await fn();
    passed++;
    process.stdout.write(`ok - ${name}\n`);
}

async function run_shardBundleTest() {
    const shardsParent = mkdirTmp("falcon-stage-shards-");
    const dir = path.join(shardsParent, "shard-1-of-3");
    await ShardBundle.write({
        dir,
        runId: "run-stage-test",
        commit: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        configFp: "a".repeat(64),
        frontierDigest: require("../../src/core/parallel/Planning").frontierDigest(["http://x/1"]),
        planDigest: require("../../src/core/parallel/Planning").planDigest([[]]),
        shard: { index: 1, total: 3 },
        pages: [{ ordinal: 1, url: "http://x/1", assigned: true, disposition: "completed", status: "ok", results: [], scenarioNames: [] }],
    });

    const out = mkdirTmp("falcon-stage-out-");
    const r = run([
        "--out=" + out,
        "--src=" + shardsParent,
        "--allow=shard-1-of-3/manifest.json",
        "--allow=shard-1-of-3/analysis.json",
        "--allow=shard-1-of-3/fragments/page-*.json",
        "--require=shard-1-of-3/manifest.json",
    ]);
    assert.strictEqual(r.code, 0, r.stderr);

    const read = await ShardBundle.read(path.join(out, "shard-1-of-3"));
    assert.strictEqual(read.manifest.runId, "run-stage-test");
}

(async () => {
    await testAsync("a staged falcon shard bundle is still readable by ShardBundle.read", run_shardBundleTest);
    process.stdout.write(`\n${passed} passing\n`);
})();

// Secret names, case-variant exclusions and required files that never reach --out.
{
    const fs = require("fs"), os = require("os"), path = require("path"), assert = require("assert");
    const { spawnSync } = require("child_process");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stage-secret-"));
    const src = path.join(dir, "src");
    for (const rel of ["h/.env", "h/id_rsa", "h/storageState.json", "h/x.pem", "h/ok.json", "h/Attachments/trace.zip", "other.json"]) {
        fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
        fs.writeFileSync(path.join(src, rel), "{}");
    }
    const script = path.join(__dirname, "../../scripts/ci/stage-evidence.js");
    const run = (out, ...args) => spawnSync(process.execPath, [script, `--src=${src}`, `--out=${path.join(dir, out)}`, ...args]).status;
    assert.strictEqual(run("a", "--allow=h/**", "--allow=!h/attachments/**"), 0);
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, "a", "h")), ["ok.json"]);
    assert.strictEqual(run("b", "--allow=h/ok.json", "--require=other.json"), 2);
    assert.ok(!fs.existsSync(path.join(dir, "b")));
    fs.rmSync(dir, { recursive: true, force: true });
    console.log("PASS secret names, exclusion case and unstaged required file");
}
