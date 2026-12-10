"use strict";

/**
 * ImpactBudgetE2E.check.js (QA-02): real `node falcon.js --no-dashboard ...`
 * process runs for #89 (--select-impacted/--base/--full-run) and #91 budgets
 * (--max-pages/--max-wall-ms). Hermetic: a 127.0.0.1 fixture server, a throw
 * away copy of the repo (which is made a temp git repo for base-revision map
 * experiments), a dummy key pointing at a loopback LLM stub, run history off.
 * Needs a local Chromium (skips with exit 0 and a message if none launches).
 * Everything created is removed in the finally block; the run also asserts no
 * node/chromium process started by this file survives.
 *
 * KNOWN-DEFECT cases are marked as such: they pass while the defect reproduces
 * and name the defect in their title so a fix is noticed (they then fail).
 */
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { spawn, spawnSync, execFileSync } = require("child_process");

const R = path.join(__dirname, "..", "..");
const Contract = require(path.join(R, "src/core/outcome/Contract"));
const { canonicalJson } = require(path.join(R, "src/core/parallel/Planning"));
const E = require(path.join(R, "scripts/demo/lib/env"));

const prov = { source: "spec", ref: "plan:qa02" };
const cases = [];
const test = (name, fn) => cases.push([name, fn]);

let root, copy, work, store, fixture, llm, base, headSha, baseSha;
const startedPids = new Set();

const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
const git = (args) => execFileSync("git", args, { cwd: copy, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function run(args) {
    return new Promise((resolve) => {
        const env = {};
        for (const [k, v] of Object.entries(process.env)) {
            if (/KEY|TOKEN|SECRET|PASSWORD|^GITHUB_|^GIT_/i.test(k)) continue;
            env[k] = v;
        }
        Object.assign(env, {
            CI: "1", HEADLESS: "true", FALCON_RUN_HISTORY: "off",
            OPENAI_API_KEY: "sk-fixture-unused-0000000000000000", OPENAI_BASE_URL: `http://127.0.0.1:${llm.address().port}`,
        });
        const child = spawn(process.execPath, [path.join(copy, "falcon.js"), ...args], { cwd: copy, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
        startedPids.add(child.pid);
        let out = "";
        child.stdout.on("data", (d) => { out += d; });
        child.stderr.on("data", (d) => { out += d; });
        const killer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } }, 120000);
        child.on("close", (code) => {
            clearTimeout(killer);
            try { process.kill(-child.pid, "SIGTERM"); } catch { /* group already gone */ }
            resolve({ code, out });
        });
    });
}

const contractObj = (journeyId, assertions) => ({ schemaVersion: 1, journeyId, requirementId: `${journeyId}-REQ`, revision: 1, assertions });
const nav = (id, page) => ({ id, required: true, check: "pathEquals", locator: "url:pathname", expected: `/page/${page}`, provenance: prov });
const heading = (id, expected) => ({ id, required: true, check: "textEquals", locator: "h1", expected, provenance: prov });

async function addJourney(journeyId, page, assertions) {
    const cFile = path.join(work, `${journeyId}.contract.json`);
    const c = contractObj(journeyId, assertions);
    fs.writeFileSync(cFile, JSON.stringify(c));
    const digest = Contract.parse(JSON.stringify(c)).digest;
    const p = await run([`--contract-propose=${cFile}`, `--store-root=${store}`]);
    assert.strictEqual(p.code, 0, p.out.slice(-600));
    const a = await run([`--contract-approve=${cFile}`, `--confirm-digest=${digest}`, `--store-root=${store}`]);
    assert.strictEqual(a.code, 0, a.out.slice(-600));
    const planFile = path.join(work, `${journeyId}.plan.json`);
    fs.writeFileSync(planFile, JSON.stringify({
        format: "falcon-test-plan", version: 1, url: `${base}/page/${page}`, journey: true,
        scenarios: [{ action: "click", locator: "#ping", description: "Open panel" }, { action: "verify", description: "Verify" }],
        contract: cFile, journeyId,
    }));
    return planFile;
}

const readReport = () => {
    const p = path.join(copy, "reports", "test-report.json");
    return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
};
const clean = () => fs.rmSync(path.join(copy, "reports"), { recursive: true, force: true });
async function exec(plans, extra = []) {
    clean();
    const r = await run([...plans.map((p) => `--plan=${p}`), "--no-dashboard", `--store-root=${store}`, ...extra]);
    return { ...r, report: readReport() };
}

function writeMap(relPath, over = {}) {
    const body = { schema: "falcon.impact-map", version: 1, project: "qa02", baseRevision: "c".repeat(40), entries: [{ path: "marker.txt", tests: ["j-a.plan.json"] }], ...over };
    const full = { ...body, mapDigest: crypto.createHash("sha256").update(canonicalJson(body)).digest("hex") };
    fs.writeFileSync(path.join(copy, relPath), JSON.stringify(full));
    return full;
}
const commitAll = (files, msg) => { git(["add", "--", ...files]); git(["commit", "-q", "-m", msg]); return git(["rev-parse", "HEAD"]); };
// falcon.run-summary is not persisted in the report (only failureClusters derives from it);
// observable run-summary semantics are report.result + verification.level + perJourney.
const summaryOf = (report) => report && (report.runSummary || null);

async function setup() {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-qa02-"));
    copy = path.join(root, "falcon");
    work = path.join(root, "work");
    store = path.join(root, "store");
    fs.mkdirSync(work);
    await E.prepareFalconCopy(copy);
    git(["init", "-q"]);
    git(["config", "user.email", "qa@example.invalid"]);
    git(["config", "user.name", "qa"]);
    git(["config", "commit.gpgsign", "false"]);
    fs.writeFileSync(path.join(copy, "marker.txt"), "v1\n");
    writeMap("impact-map.json");
    baseSha = commitAll(["marker.txt", "impact-map.json"], "base");
    fs.writeFileSync(path.join(copy, "marker.txt"), "v2\n");
    headSha = commitAll(["marker.txt"], "head");

    fixture = await listen(http.createServer((req, res) => {
        const u = req.url.split("?")[0];
        if (u === "/page/a" || u === "/page/b") {
            res.writeHead(200, { "content-type": "text/html" });
            res.end(`<!doctype html><title>f</title><h1>Panel</h1><button id="ping" type="button">Ping</button>`);
        } else { res.writeHead(404); res.end(); }
    }));
    llm = await listen(http.createServer((req, res) => { res.writeHead(500); res.end("{}"); }));
    base = `http://127.0.0.1:${fixture.address().port}`;
}

function strayProcesses() {
    // Any process whose command line names our temp root (node falcon.js, chromium user-data dirs).
    const r = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
    return r.stdout.split("\n").filter((l) => l.includes(root) && !l.includes(`${process.pid} `) && !/ps -axo/.test(l));
}

test("invalid flags exit 2 (real process, before any browser)", async () => {
    for (const bad of [["--max-pages=0"], ["--max-wall-ms=-1"], ["--base=zzz"], ["--select-impacted=impact-map.json"], ["--full-run", "--full-run"]]) {
        const r = await run(["--no-dashboard", ...bad]);
        assert.strictEqual(r.code, 2, `${bad.join(" ")} => ${r.code}\n${r.out.slice(0, 300)}`);
    }
});

let planA, planB, planBad;
test("default run (no impact/budget flags): two passing journeys => exit 0, PASSED, no run-summary degradation", async () => {
    planA = await addJourney("j-a", "a", [nav("a-nav", "a")]);
    planB = await addJourney("j-b", "b", [nav("b-nav", "b")]);
    const r = await exec([planA, planB]);
    assert.strictEqual(r.code, 0, r.out.slice(-1200));
    assert.strictEqual(r.report.result, "PASSED");
    const s = summaryOf(r.report);
    assert.ok(!s || (s.verification === "VERIFIED" && s.completion === "COMPLETE"), JSON.stringify(s));
});

test("default run with a failing journey: FAILED and exit 1 (failure never masked)", async () => {
    planBad = await addJourney("j-bad", "b", [heading("bad-h", "WRONG-HEADING")]);
    const r = await exec([planA, planBad]);
    assert.strictEqual(r.code, 1, r.out.slice(-1200));
    assert.notStrictEqual(r.report.result, "PASSED");
    assert.strictEqual(r.report.verification.level, "FAILED");
});

for (const [label, setupFn] of [
    ["malformed map (not JSON)", () => { fs.writeFileSync(path.join(copy, "bad-map.json"), "{ nope"); return ["bad-map.json"]; }],
    ["map absent from base revision", () => []],
    ["map with wrong digest", () => { writeMap("tamper-map.json"); const f = path.join(copy, "tamper-map.json"); const m = JSON.parse(fs.readFileSync(f, "utf8")); m.entries[0].tests = ["j-b.plan.json"]; fs.writeFileSync(f, JSON.stringify(m)); return ["tamper-map.json"]; }],
]) {
    test(`selection with ${label} => full fallback: all journeys run, none NOT_TESTED, exit 0`, async () => {
        const files = setupFn();
        const mapRel = files[0] || "no-such-map.json";
        const b = files.length ? commitAll(files, `m-${label}`) : headSha;
        const r = await exec([planA, planB], [`--select-impacted=${mapRel}`, `--base=${b === headSha && !files.length ? baseSha : git(["rev-parse", "HEAD~1"])}`]);
        assert.strictEqual(r.code, 0, r.out.slice(-1200));
        assert.strictEqual(r.report.result, "PASSED");
        assert.strictEqual(r.report.verification.perJourney.length, 2, "both journeys must have run");
        const s = summaryOf(r.report);
        if (s) { assert.notStrictEqual(s.verification, "UNVERIFIED"); assert.ok(!JSON.stringify(s).includes("NOT_TESTED")); }
        assert.match(r.out, /falling back to full run/);
    });
}

test("KNOWN-DEFECT (QA-02-D1): a base-revision map can never match --base (map.baseRevision must equal the commit that contains the map) => selection never skips via CLI; run falls back to full (safe)", async () => {
    // Even a map whose baseRevision names the real base SHA cannot exist at that same commit
    // (self-referential hash), so the CLI always reports stale-map. When fixed this case fails: update it
    // to assert the skipped journey is NOT_TESTED / UNVERIFIED / PARTIAL.
    writeMap("impact-map.json", { baseRevision: baseSha });
    const b2 = commitAll(["impact-map.json"], "map-names-base");
    const r = await exec([planA, planB], ["--select-impacted=impact-map.json", `--base=${baseSha}`]);
    assert.strictEqual(r.code, 0, r.out.slice(-800));
    assert.match(r.out, /stale-map|falling back to full run|stale/);
    const s = summaryOf(r.report);
    assert.ok(!s || s.selection === undefined || s.selection.fullReason, JSON.stringify(s));
    assert.ok(b2);
});

test("working-tree map edits are ignored: only the base revision copy is trusted", async () => {
    fs.writeFileSync(path.join(copy, "impact-map.json"), "{ garbage that would not parse");
    const r = await exec([planA, planB], ["--select-impacted=impact-map.json", `--base=${baseSha}`]);
    fs.writeFileSync(path.join(copy, "impact-map.json"), git(["show", `HEAD:impact-map.json`]));
    assert.strictEqual(r.code, 0, r.out.slice(-800));
    assert.ok(!/Unexpected token|JSON/.test(r.out.replace(/falcon.impact-map/g, "")), "working tree copy must not be read");
});

test("--full-run beats selection flags: exit 0, every journey runs", async () => {
    const r = await exec([planA, planB], ["--full-run", "--select-impacted=impact-map.json", `--base=${baseSha}`]);
    assert.strictEqual(r.code, 0, r.out.slice(-800));
    assert.strictEqual(r.report.verification.perJourney.length, 2);
});

test("budget exhausted (--max-pages=1, 2 journeys) => second journey NOT_TESTED, UNVERIFIED/PARTIAL, non-success exit, never PASSED/VERIFIED", async () => {
    const r = await exec([planA, planB], ["--max-pages=1"]);
    assert.notStrictEqual(r.code, 0, r.out.slice(-1200));
    assert.ok(r.report, "report must still be written\n" + r.out.slice(-800));
    assert.notStrictEqual(r.report.result, "PASSED");
    assert.strictEqual(r.report.result, "PARTIAL");
    assert.strictEqual(r.report.verification.level, "UNVERIFIED");
    const skipped = r.report.verification.perJourney.find((j) => j.journeyId === "j-b.plan.json");
    assert.ok(skipped && skipped.level === "UNVERIFIED", JSON.stringify(r.report.verification.perJourney));
    assert.match(r.out, /PARTIAL/);
});

test("budget exhausted does not hide a real failure: failing journey stays FAILED, exit non-zero", async () => {
    const r = await exec([planBad, planA], ["--max-pages=1"]);
    assert.notStrictEqual(r.code, 0, r.out.slice(-1200));
    assert.ok(r.report);
    assert.notStrictEqual(r.report.result, "PASSED");
    const lv = r.report.verification.perJourney.map((j) => j.level);
    assert.ok(lv.includes("FAILED"), JSON.stringify(lv));
});

test("generous budget (--max-pages=10 --max-wall-ms=600000) leaves a passing run passing: exit 0", async () => {
    const r = await exec([planA, planB], ["--max-pages=10", "--max-wall-ms=600000"]);
    assert.strictEqual(r.code, 0, r.out.slice(-1200));
    assert.strictEqual(r.report.result, "PASSED");
});

test("tiny wall budget (--max-wall-ms=1) never yields a PASSED/VERIFIED success exit", async () => {
    const r = await exec([planA, planB], ["--max-wall-ms=1"]);
    const s = r.report && summaryOf(r.report);
    const succeeded = r.code === 0 && r.report && r.report.result === "PASSED" && (!s || s.verification === "VERIFIED");
    if (succeeded) {
        // Wall clock only counted once the run ended; record rather than guess.
        assert.fail(`QA-02-D2 candidate: --max-wall-ms=1 yielded exit 0/PASSED/${s ? s.verification : "no-summary"}`);
    }
});

async function main() {
    try {
        await setup();
        const probe = await run(["--no-dashboard", "--max-pages=0"]);
        assert.strictEqual(probe.code, 2);
    } catch (e) {
        console.log(`setup failed: ${e && e.stack}`);
        await cleanup();
        process.exit(1);
    }
    // Local browser availability probe: skip (exit 0) only if Chromium cannot launch at all.
    try {
        const { chromium } = require("playwright");
        const b = await chromium.launch({ headless: true });
        await b.close();
    } catch (e) {
        console.log(`SKIP: Chromium unavailable here (${String(e.message).split("\n")[0]}); process-level flag checks only.`);
        for (const [name, fn] of cases.slice(0, 1)) { try { await fn(); console.log(`ok - ${name}`); } catch (err) { console.log(`not ok - ${name}\n${err.stack}`); await cleanup(); process.exit(1); } }
        await cleanup();
        process.exit(0);
    }
    let failed = 0;
    for (const [name, fn] of cases) {
        try { await fn(); console.log(`ok - ${name}`); } catch (e) { failed++; console.log(`not ok - ${name}\n${e && e.stack}`); }
    }
    const stray = strayProcesses();
    if (stray.length) { failed++; console.log(`not ok - stray processes after runs:\n${stray.join("\n")}`); }
    await cleanup();
    if (fs.existsSync(root)) { failed++; console.log(`not ok - temp root not removed: ${root}`); }
    console.log(`${cases.length - failed}/${cases.length} passed`);
    process.exit(failed ? 1 : 0);
}

async function cleanup() {
    try { fixture && fixture.close(); llm && llm.close(); } catch { /* ignore */ }
    try { await E.stopAll && await E.stopAll(); } catch { /* ignore */ }
    if (root) fs.rmSync(root, { recursive: true, force: true });
}

main();
