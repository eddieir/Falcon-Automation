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
            CI: "1", HEADLESS: "true", FALCON_RUN_HISTORY: "off", FALCON_IMPACT_DEBUG: "1",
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
    // #89 item 1b (dirty-tree safety): commit the whole copied tree as a
    // baseline first so `git status --porcelain` is clean afterwards --
    // otherwise every file E.prepareFalconCopy copied in (falcon.js, src/,
    // etc.) would show as untracked forever and selection would always see
    // an "unsafe dirty tree", by design, for files that are not actually
    // part of any test's change under test.
    fs.writeFileSync(path.join(copy, ".gitignore"), "node_modules\ndata/\nreports/\n");
    git(["add", "-A"]);
    git(["commit", "-q", "-m", "baseline"]);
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

test("QA-02-D1 fixed: real selection via CLI -- ancestor baseRevision, mapped change selects strict subset, --mandatory included, unselected NOT_TESTED, seeded defect fails", async () => {
    // Freshness is proven via git ancestry, not a self-referential hash: the
    // map's own baseRevision names an ANCESTOR commit (the repo tip right
    // now), distinct from the commit the map itself ships in (`mapBase`)
    // and from head (the change commit after it).
    const ancestorSha = git(["rev-parse", "HEAD"]);
    writeMap("impact-map2.json", { baseRevision: ancestorSha, entries: [{ path: "marker.txt", tests: ["j-a.plan.json"] }] });
    const mapBase = commitAll(["impact-map2.json"], "qa02-positive-map");
    fs.writeFileSync(path.join(copy, "marker.txt"), "v-positive\n");
    commitAll(["marker.txt"], "qa02-positive-change");

    const r = await exec([planA, planB, planBad], ["--select-impacted=impact-map2.json", `--base=${mapBase}`, "--mandatory=j-bad.plan.json"]);
    const lv = r.report.verification.perJourney.map((j) => j.level);
    assert.ok(lv.includes("FAILED"), `seeded defect in a selected (mandatory) journey must FAIL: ${JSON.stringify(r.report.verification.perJourney)}`);
    assert.notStrictEqual(r.code, 0, r.out.slice(-1500));
    assert.notStrictEqual(r.report.result, "PASSED");

    const pj = r.report.verification.perJourney;
    const byId = (id) => pj.find((j) => j.journeyId === id);
    // selection is evidenced by which journeys actually ran: the mapped journey and the
    // --mandatory journey executed (real levels), the unmapped journey did not.
    assert.ok(byId("j-a") && !/UNVERIFIED|PARTIAL/.test(byId("j-a").level), "mapped journey must run: " + JSON.stringify(pj));
    assert.strictEqual(byId("j-bad").level, "FAILED", "--mandatory journey must run");
    assert.ok(pj.length === 3 && pj.filter((j) => /UNVERIFIED|PARTIAL/.test(j.level)).length === 1, "exactly the unselected journey is NOT_TESTED: " + JSON.stringify(pj));

    const unselected = r.report.verification.perJourney.find((j) => j.journeyId === "j-b.plan.json");
    assert.ok(unselected, JSON.stringify(r.report.verification.perJourney));
    assert.match(unselected.level, /UNVERIFIED|PARTIAL/);
});

for (const [label, setupFn] of [
    ["map file itself changed since baseRevision", () => {
        const ancestorSha = git(["rev-parse", "HEAD"]);
        writeMap("impact-map3.json", { baseRevision: ancestorSha, entries: [{ path: "marker.txt", tests: ["j-a.plan.json"] }] });
        const mb = commitAll(["impact-map3.json"], "qa02-neg-mapbase");
        writeMap("impact-map3.json", { baseRevision: ancestorSha, entries: [{ path: "marker.txt", tests: ["j-a.plan.json"] }], global: [] });
        commitAll(["impact-map3.json"], "qa02-neg-maptampered");
        return { mapRel: "impact-map3.json", baseArg: mb };
    }],
    ["non-ancestor baseRevision in the map", () => {
        writeMap("impact-map4.json", { baseRevision: headSha === baseSha ? "d".repeat(40) : "e".repeat(40), entries: [{ path: "marker.txt", tests: ["j-a.plan.json"] }] });
        const mb = commitAll(["impact-map4.json"], "qa02-neg-nonancestor");
        return { mapRel: "impact-map4.json", baseArg: mb };
    }],
    ["duplicate test ids inside one map entry", () => {
        const ancestorSha = git(["rev-parse", "HEAD"]);
        writeMap("impact-map5.json", { baseRevision: ancestorSha, entries: [{ path: "marker.txt", tests: ["j-a.plan.json", "j-a.plan.json"] }] });
        const mb = commitAll(["impact-map5.json"], "qa02-neg-dup");
        return { mapRel: "impact-map5.json", baseArg: mb };
    }],
    ["catch-all glob **/** in map entry", () => {
        const ancestorSha = git(["rev-parse", "HEAD"]);
        writeMap("impact-map6.json", { baseRevision: ancestorSha, entries: [{ glob: "**/**", tests: ["j-a.plan.json"] }] });
        const mb = commitAll(["impact-map6.json"], "qa02-neg-catchall");
        return { mapRel: "impact-map6.json", baseArg: mb };
    }],
]) {
    test(`negative control: ${label} => full run`, async () => {
        const { mapRel, baseArg } = setupFn();
        fs.writeFileSync(path.join(copy, "marker.txt"), `v-${label}\n`);
        commitAll(["marker.txt"], `qa02-neg-change-${label}`);
        const r = await exec([planA, planB], [`--select-impacted=${mapRel}`, `--base=${baseArg}`]);
        assert.strictEqual(r.code, 0, r.out.slice(-1200));
        assert.strictEqual(r.report.verification.perJourney.length, 2, "full run: both journeys must have run");
        assert.match(r.out, /falling back to full run/);
    });
}

test("negative control: dirty working tree (untracked file) forces full run", async () => {
    const ancestorSha = git(["rev-parse", "HEAD"]);
    writeMap("impact-map7.json", { baseRevision: ancestorSha, entries: [{ path: "marker.txt", tests: ["j-a.plan.json"] }] });
    const mb = commitAll(["impact-map7.json"], "qa02-neg-dirty-map");
    fs.writeFileSync(path.join(copy, "marker.txt"), "v-dirty\n");
    commitAll(["marker.txt"], "qa02-neg-dirty-change");
    fs.writeFileSync(path.join(copy, "untracked-dirty.txt"), "dirty\n");
    try {
        const r = await exec([planA, planB], ["--select-impacted=impact-map7.json", `--base=${mb}`]);
        assert.strictEqual(r.code, 0, r.out.slice(-1200));
        assert.strictEqual(r.report.verification.perJourney.length, 2, "dirty tree: both journeys must have run (safe fallback)");
    } finally {
        fs.rmSync(path.join(copy, "untracked-dirty.txt"), { force: true });
    }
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
        console.log(`SKIP: [required-browser] Chromium unavailable here (${String(e.message).split("\n")[0]}); process-level flag checks only.`);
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
