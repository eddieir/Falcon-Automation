"use strict";
// `--require-verified` end to end: a real CLI run against the local store fixture,
// where the page shows 4200 cents and only what was stored is faulted.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const Render = require("../../src/core/outcome/AllureDecision");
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
    const kept = path.join(p.dir, "failing.json");
    fs.copyFileSync(p.reportFile, kept);
    const before = fs.readFileSync(kept, "utf8");
    await p.fault(null);
    const r = await p.strict();
    assert.strictEqual(r.code, 0, r.out);
    assert.strictEqual(fs.readFileSync(kept, "utf8"), before);
    assert.notStrictEqual(p.report().runId, JSON.parse(before).runId);
});

test("a passing check whose value cannot be observed holds with exit 3", async (t) => {
    const p = await project(t, { assertions: [{ id: "path", required: true, check: "pathEquals", locator: "url:pathname", expected: "/checkout-proof.html", provenance: prov }] });
    const r = await p.strict();
    assert.strictEqual(r.code, 3, r.out);
    assert.strictEqual(p.report().strictDecision.decision, "HOLD");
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
        fs.writeFileSync(path.join(p.dir, "plan.json"), JSON.stringify({ ...plan, ...changed }));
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
    const plan = JSON.parse(fs.readFileSync(path.join(p.dir, "plan.json"), "utf8"));
    fs.writeFileSync(path.join(p.dir, "plan.json"), JSON.stringify({ ...plan, url: "http://127.0.0.1:1/" }));
    const r = await p.strict();
    assert.strictEqual(r.code, 1, r.out);
    assert.strictEqual(p.report().strictDecision.decision, "BLOCK");
});
