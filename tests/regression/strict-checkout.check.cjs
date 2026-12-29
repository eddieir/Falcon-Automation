"use strict";
// `--require-verified` end to end: a real CLI run against the local store fixture,
// where the page shows 4200 cents and only what was stored is faulted.

const test = require("node:test");
const crypto = require("node:crypto");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const Render = require("../../src/core/outcome/AllureDecision");
const StrictTrust = require("../../src/core/outcome/StrictTrust");
const fixture = require("../fixtures/strict-checkout/project");

const { run } = fixture;
const prov = { source: "spec", ref: "strict:checkout" };
const project = (t, options) => fixture.project((fn) => t.after(fn), options);
test.before(fixture.startStore);
test.after(fixture.stopStore);

test("the terminal, report and CI job summary show one decision, with no values", async (t) => {
    const p = await project(t);
    await p.fault("wrong-amount");
    const summary = path.join(p.dir, "summary.md");
    const r = await p.strict([], { env: { GITHUB_STEP_SUMMARY: summary } });
    const lines = Render.lines(p.report().strictDecision);
    const written = fs.readFileSync(summary, "utf8");
    for (const line of lines) {
        assert.ok(r.out.includes(line), line);
        assert.ok(written.includes(line), line);
    }
    assert.doesNotMatch(written + JSON.stringify(p.report().strictDecision), /4100|4200|buyer-A/);
});

test("a correct run is allowed, and a run without the flag is unchanged", async (t) => {
    const p = await project(t);
    const r = await p.strict();
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /^Release decision: ALLOW$/m);
    assert.deepStrictEqual(p.report().strictDecision.decision, "ALLOW");
    assert.deepStrictEqual(Object.keys(p.report().strictDecision).sort(), ["counts", "decision", "expectationDigest", "level", "reasons", "runId"]);
    assert.strictEqual(p.report().strictDecision.runId, p.report().runId);

    const plain = await p.legacy();
    assert.strictEqual(plain.code, 0, plain.out);
    assert.doesNotMatch(plain.out, /Release decision/);
    assert.strictEqual(p.report().strictDecision, undefined);
});

for (const fault of ["wrong-amount", "wrong-buyer", "absent-order", "payment-marker", "two-items"]) {
    test(`${fault} blocks, although the page still shows 4200`, async (t) => {
        const p = await project(t);
        await p.fault(fault);
        const r = await p.strict();
        assert.strictEqual(r.code, 1, r.out); // the native failure keeps its exit code
        assert.strictEqual(p.report().strictDecision.decision, "BLOCK");
    });
}

test("a correct new run can ALLOW and leaves a saved failing record as it was", async (t) => {
    const p = await project(t);
    await p.fault("wrong-amount");
    await p.strict();
    const kept = path.join(p.dir, "reports", "failing.json");
    fs.copyFileSync(p.reportFile, kept);
    const before = fs.readFileSync(kept, "utf8");
    await p.fault(null);
    const r = await p.strict();
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(fs.readFileSync(kept, "utf8"), before);
    assert.notStrictEqual(p.report().runId, JSON.parse(before).runId);
});

test("every UI check type reports what it observed", async (t) => {
    const ui = (id, check, locator, expected) => ({ id, required: true, check, locator, ...(expected === undefined ? {} : { expected }), provenance: prov });
    const p = await project(t, { assertions: [
        ui("path", "pathEquals", "url:pathname", "/checkout-proof.html"),
        ui("title", "textEquals", "#title", "Order confirmed"),
        ui("value", "valueEquals", "#total", "4200"),
        ui("buttons", "countEquals", "button", 1),
        ui("money", "moneyEquals", "#money", { minor: 4200, currency: "USD" }),
        ui("shown", "visible", "#title"),
        ui("usable", "enabled", "#ping"),
        ui("no-error", "absent", "#error"),
    ] });
    const r = await p.strict();
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(p.report().strictDecision.counts.pass, 8, r.out);
});

test("something that appears after load is not missed", async (t) => {
    const p = await project(t, { assertions: [{ id: "no-error", required: true, check: "absent", locator: "#error", provenance: prov }] });
    p.commitPlan({ url: `${p.base}/checkout-proof.html?late=1` });
    const r = await p.strict();
    assert.strictEqual(r.code, 1, r.out);
    assert.strictEqual(p.report().strictDecision.decision, "BLOCK");
});

test("an expectation must expire soon, and can ask for a longer quiet page", async (t) => {
    const p = await project(t);
    const soon = (ms) => new Date(Date.now() + ms).toISOString();
    for (const patch of [{ expiresAt: undefined }, { expiresAt: soon(-1000) }, { expiresAt: soon(8 * 86400000) }, { expiresAt: "tomorrow" }, { settleMs: 0 }, { settleMs: 600000 }, { settleMs: "2000" }]) {
        p.write(patch);
        const r = await p.strict();
        assert.strictEqual(r.code, 2, `${JSON.stringify(patch)}: ${r.out}`);
        assert.ok(!fs.existsSync(p.reportFile));
    }
});

test("an error that appears late is caught when the signed window covers it", async (t) => {
    const p = await project(t, { assertions: [{ id: "no-error", required: true, check: "absent", locator: "#error", provenance: prov }] });
    p.commitPlan({ url: `${p.base}/checkout-proof.html?late=4000` });
    p.write({ settleMs: 6000 });
    const r = await p.strict();
    assert.strictEqual(r.code, 1, r.out);
    assert.strictEqual(p.report().strictDecision.decision, "BLOCK");
});

test("an unsigned, altered or wrongly keyed expectation is refused", async (t) => {
    const p = await project(t);
    const expectFile = path.join(p.dir, "expect.json");
    const signature = fs.readFileSync(`${expectFile}.sig`, "utf8");
    const keys = path.dirname(p.key.publicFile);
    const save = (name, text) => { const f = path.join(keys, name); fs.writeFileSync(f, text); return f; };
    const other = fixture.operatorKey((fn) => t.after(fn));
    const rsa = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" });
    const env = (value) => ({ env: { [StrictTrust.KEY_ENV]: value } });
    const refused = async (name, opts) => {
        const r = await p.strict([], opts);
        assert.strictEqual(r.code, 2, `${name}: ${r.out}`);
        assert.ok(!fs.existsSync(p.reportFile), name);
    };

    await refused("no key", env(""));
    await refused("private key", env(save("private.pem", p.key.privateKey.export({ type: "pkcs8", format: "pem" }))));
    await refused("rsa key", env(save("rsa.pem", rsa)));
    await refused("someone else's key", env(other.publicFile));
    const inTree = path.join(p.dir, "reports", "approval.pub.pem");
    fs.mkdirSync(path.dirname(inTree), { recursive: true });
    fs.copyFileSync(p.key.publicFile, inTree);
    await refused("key inside the repository", env(inTree));

    fs.appendFileSync(expectFile, " ");
    await refused("altered after signing");
    p.write();
    for (const [name, bad] of [["missing", null], ["short", "AAAA"], ["not canonical", ` ${signature}`]]) {
        if (bad === null) fs.rmSync(`${expectFile}.sig`);
        else fs.writeFileSync(`${expectFile}.sig`, bad);
        await refused(`${name} signature`);
    }
});

test("uncommitted or unexpected files are refused", async (t) => {
    const p = await project(t);
    const at = (name) => path.join(p.dir, name);
    const refused = async (name, undo) => {
        const r = await p.strict();
        assert.strictEqual(r.code, 2, `${name}: ${r.out}`);
        undo();
    };
    const planText = fs.readFileSync(at("plan.json"), "utf8");
    fs.appendFileSync(at("plan.json"), " ");
    await refused("tracked change", () => fs.writeFileSync(at("plan.json"), planText));
    for (const name of ["helper.js", "with space.js", "reports-evil.js"]) {
        fs.writeFileSync(at(name), "");
        await refused(name, () => fs.rmSync(at(name)));
    }
    fs.appendFileSync(at(".git/info/exclude"), ".env\nnode_modules/\n");
    fs.writeFileSync(at(".env"), "BASE_URL=\n");
    await refused("ignored .env", () => fs.rmSync(at(".env")));
    for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
        p.git("update-index", flag, "plan.json");
        fs.appendFileSync(at("plan.json"), " ");
        await refused(flag, () => {
            fs.writeFileSync(at("plan.json"), planText);
            p.git("update-index", flag.replace("--", "--no-"), "plan.json");
        });
    }
    // A replace ref makes git report the altered file as the committed one.
    const committed = p.git("rev-parse", "HEAD:plan.json");
    fs.appendFileSync(at("plan.json"), " ");
    const altered = p.git("hash-object", "-w", "plan.json");
    p.git("replace", committed, altered);
    await refused("replaced object", () => {
        p.git("replace", "-d", committed);
        fs.writeFileSync(at("plan.json"), planText);
    });
    // Naming a folder as the store exempts only the store's own files in it.
    fs.mkdirSync(at("src"), { recursive: true });
    fs.writeFileSync(at("src/planted"), "");
    const asStore = await p.strict([`--store-root=${at("src")}`]);
    assert.strictEqual(asStore.code, 2, asStore.out);
    fs.rmSync(at("src"), { recursive: true });
    fs.appendFileSync(at(".git/info/exclude"), "data/\n");
    for (const nested of ["src/node_modules", "src/data"]) {
        fs.mkdirSync(at(nested), { recursive: true });
        fs.writeFileSync(at(`${nested}/x.js`), "");
        await refused(`nested ${nested}`, () => fs.rmSync(at("src"), { recursive: true }));
    }
    // A repository-planted fsmonitor hook must not run.
    const marker = at("reports/hook-ran");
    fs.mkdirSync(at("reports"), { recursive: true });
    p.git("config", "core.fsmonitor", `touch '${marker}'`);
    fs.mkdirSync(at("node_modules"), { recursive: true });
    fs.writeFileSync(at("node_modules/dep.js"), "");
    const r = await p.strict();
    assert.strictEqual(r.code, 0, `ignored dependencies are fine: ${r.out}`);
    assert.ok(!fs.existsSync(marker));
});

test("Falcon installed inside the repository, a case-renamed folder and a stray link are refused", async (t) => {
    const p = await project(t);
    const at = (name) => path.join(p.dir, name);
    const check = (extra) => StrictTrust.checkCleanTree({
        cwd: p.dir, commit: p.git("rev-parse", "HEAD"), expectation: at("expect.json"), plan: "plan.json", storeRoot: at("store"), ...extra,
    });
    assert.strictEqual(check(), null);
    assert.match(check({ falconRoot: p.dir }), /outside the repository/);

    fs.mkdirSync(at("Data"));
    fs.writeFileSync(at("Data/ok.js"), "");
    fs.symlinkSync(os.tmpdir(), at("elsewhere"));
    p.git("add", "Data", "elsewhere");
    p.git("commit", "-q", "-m", "data and link");
    assert.match(check(), /elsewhere is not as committed/);
    p.git("rm", "-q", "elsewhere");
    p.git("commit", "-q", "-m", "drop link");
    assert.strictEqual(check(), null);
    // Only meaningful where the filesystem ignores case.
    if (fs.existsSync(at("data"))) {
        fs.renameSync(at("Data"), at("data"));
        fs.writeFileSync(at("data/extra.js"), "");
        assert.notStrictEqual(check(), null);
    }
});

test("a strict run leaves no history behind", async (t) => {
    const p = await project(t);
    const state = path.join(__dirname, "..", "..", "data");
    const snapshot = () => ["flakiness.json", "run_history.json"].map((f) => {
        try { return fs.readFileSync(path.join(state, f), "utf8"); } catch { return null; }
    });
    const before = snapshot();
    assert.strictEqual((await p.strict([], { env: { FALCON_RUN_HISTORY: "on" } })).code, 0);
    assert.deepStrictEqual(snapshot(), before);
});

test("refused inputs are non-green and leave no earlier report behind", async (t) => {
    const p = await project(t);
    assert.strictEqual((await p.strict()).code, 0);
    const cases = {
        "wrong commit": () => p.write({ commit: "0".repeat(40) }),
        "zero expectations": () => p.write({ journeys: [] }),
        "omitted requirement": () => p.write({ journeys: [{ ...p.expected.journeys[0], assertions: p.expected.journeys[0].assertions.slice(1) }] }),
        "another journey": () => p.write({ journeys: [{ ...p.expected.journeys[0], journeyId: "refund" }] }),
        "unreadable JSON": () => fs.writeFileSync(path.join(p.dir, "expect.json"), "{secret-9911"),
        "missing file": () => fs.rmSync(path.join(p.dir, "expect.json")),
    };
    for (const [name, break_] of Object.entries(cases)) {
        fs.mkdirSync(path.dirname(p.reportFile), { recursive: true });
        fs.writeFileSync(p.reportFile, "{}");
        break_();
        const r = await p.strict();
        assert.strictEqual(r.code, 2, `${name}: ${r.out}`);
        assert.ok(!fs.existsSync(p.reportFile), `${name}: an old report survived`);
        assert.doesNotMatch(r.out, /secret-9911/);
    }
});

test("unsupported modes and unknown flags are refused, never ignored", async (t) => {
    const p = await project(t);
    for (const extra of [["--workers=2"], ["--shard=1/2"], ["--repeat=2"], ["--single-page"], ["--plan=plan.json"], ["--nope"], ["--help"], ["--contract-propose=contract.json"]]) {
        fs.mkdirSync(path.dirname(p.reportFile), { recursive: true });
        fs.writeFileSync(p.reportFile, "{}");
        const r = await p.strict(extra);
        assert.strictEqual(r.code, 2, `${extra}: ${r.out}`);
        assert.ok(!fs.existsSync(p.reportFile), `${extra}: an old report survived`);
    }
    const alone = await run(["--expectation=expect.json", "--plan=plan.json"], p.dir);
    assert.strictEqual(alone.code, 2, alone.out);
    const crawl = await run(["--require-verified", "--expectation=expect.json", `--url=${p.base}`], p.dir);
    assert.strictEqual(crawl.code, 2, crawl.out);
});

test("an unapproved contract cannot be verified", async (t) => {
    const p = await project(t, { approve: false });
    const r = await p.strict();
    assert.strictEqual(r.code, 2, r.out);
});

test("a strict report and terminal carry no raw error text", async (t) => {
    const p = await project(t);
    const plan = JSON.parse(fs.readFileSync(path.join(p.dir, "plan.json"), "utf8"));
    for (const changed of [
        { scenarios: [{ action: "click", locator: "#gone-7731", description: "Open" }, plan.scenarios[1]] },
        { url: "http://127.0.0.1:1/" },
    ]) {
        p.commitPlan(changed);
        const r = await p.strict();
        assert.strictEqual(r.code, 1, r.out);
        assert.doesNotMatch(r.out + fs.readFileSync(p.reportFile, "utf8"), /Call log|waiting for|ERR_[A-Z_]+|#gone-7731.*Timeout/);
    }
});

test("a killed run leaves no report", async (t) => {
    const p = await project(t);
    assert.strictEqual((await p.strict()).code, 0);
    const r = await p.strict([], { killAfter: "Running saved plan" });
    assert.strictEqual(r.signal, "SIGKILL", r.out);
    assert.ok(!fs.existsSync(p.reportFile));
});

test("an unreachable page is non-green and the decision is not ALLOW", async (t) => {
    const p = await project(t);
    p.commitPlan({ url: "http://127.0.0.1:1/" });
    const r = await p.strict();
    assert.strictEqual(r.code, 1, r.out);
    assert.strictEqual(p.report().strictDecision.decision, "BLOCK");
});
