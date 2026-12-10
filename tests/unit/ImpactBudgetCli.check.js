"use strict";

/**
 * ImpactBudgetCli.check.js: process-level checks for the #89/#91 flags.
 * Invalid flags and the unprovable shard+global-cap combination are checked by
 * spawning falcon.js and reading the real exit code (they exit before any
 * browser or network use). Runs needing a browser (budget exhausted mid-run,
 * skipped -> NOT_TESTED in a live multi-journey run) are covered through the
 * extracted wiring (parse*Args, RunBudget, applyBudgetGate, selectImpacted),
 * which falcon.js calls verbatim; this file says so rather than faking it.
 */
const assert = require("assert");
const path = require("path");
const { spawnSync } = require("child_process");
const { parseImpactArgs, parseBudgetArgs } = require("../../src/core/parallel/Args");
const { RunBudget, applyBudgetGate, refuseIfUnprovable } = require("../../src/core/parallel/RunBudget");
const { selectImpacted } = require("../../src/core/parallel/Impact");

const FALCON = path.join(__dirname, "..", "..", "falcon.js");
const SHA = "a".repeat(40);

function cli(args) {
    const r = spawnSync(process.execPath, [FALCON, "--no-dashboard", ...args], { encoding: "utf8", timeout: 60000, stdio: ["ignore", "pipe", "pipe"] });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

for (const bad of [
    ["--base=zzz"], ["--base=" + SHA], ["--select-impacted=x.json"], ["--select-impacted"], ["--select-impacted=x.json", "--base=zzz"],
    ["--full-run", "--full-run"], ["--max-pages=0"], ["--max-pages=abc"], ["--max-pages"], ["--max-wall-ms=-1"], ["--max-pages=1", "--max-pages=2"],
]) {
    test(`process: invalid flags ${bad.join(" ")} => exit 2`, () => {
        const r = cli(bad);
        assert.strictEqual(r.code, 2, `expected 2, got ${r.code}\n${r.out.slice(0, 400)}`);
    });
}
test("process: --shard + --budget-global-cap is unprovable => exit 2", () => {
    const r = cli(["--shard=1/2", "--run-id=qa-shard-run-1", "--budget-global-cap"]);
    assert.strictEqual(r.code, 2, r.out.slice(0, 400));
    assert.match(r.out, /cannot be proven/);
});
test("process: --full-run with select/base is accepted by validation (not exit 2 for impact flags)", () => {
    const r = cli(["--full-run", "--select-impacted=missing.json", `--base=${SHA}`, "--plan=/nonexistent/qa-plan.json"]);
    assert.ok(!/select-impacted|--base/.test(r.out), "impact flags must not be rejected when --full-run wins:\n" + r.out.slice(0, 400));
});
test("default unchanged: no impact/budget flags => parsers are inert", () => {
    assert.deepStrictEqual(parseImpactArgs([]), { ok: true, select: null, base: null, fullRun: false, mandatory: [] });
    const b = parseBudgetArgs([]);
    assert.strictEqual(b.hasAny, false);
    assert.deepStrictEqual(b.limits, {});
});
test("--full-run precedence: parser keeps fullRun with select/base (falcon.js then skips selection)", () => {
    const p = parseImpactArgs(["--full-run", "--select-impacted=m.json", `--base=${SHA}`]);
    assert.strictEqual(p.ok, true);
    assert.strictEqual(p.fullRun, true);
    const src = require("fs").readFileSync(FALCON, "utf8");
    assert.match(src, /if \(impactArgs\.fullRun \|\| !impactArgs\.select \|\| !impactArgs\.base\) return null;/);
});
test("skipped by selection => NOT_TESTED, never selected-as-pass", () => {
    const ids = ["a", "b", "c"];
    const map = (() => {
        const crypto = require("crypto");
        const { canonicalJson } = require("../../src/core/parallel/Planning");
        const body = { schema: "falcon.impact-map", version: 1, project: "p", baseRevision: SHA, entries: [{ path: "src/x.js", tests: ["a"] }] };
        return { ...body, mapDigest: crypto.createHash("sha256").update(canonicalJson(body)).digest("hex") };
    })();
    const r = selectImpacted({ map, changed: ["src/x.js"], allIds: ids, optIn: true, headRevision: "b".repeat(40), baseRevision: SHA });
    assert.deepStrictEqual(r.selected, ["a"]);
    assert.deepStrictEqual(r.skipped, [{ id: "b", reason: "NOT_TESTED" }, { id: "c", reason: "NOT_TESTED" }]);
});
test("exhausted budget => UNVERIFIED/PARTIAL, never VERIFIED/COMPLETE", () => {
    const b = RunBudget.create({ maxPages: 1 });
    assert.ok(b.reserve("pages", 1).ok !== false);
    const second = b.reserve("pages", 1);
    assert.strictEqual(second.ok, false);
    const snap = b.snapshot();
    assert.strictEqual(snap.status, "EXHAUSTED");
    const g = applyBudgetGate({ verification: "VERIFIED", completion: "COMPLETE", outcomes: [] }, snap);
    assert.strictEqual(g.verification, "UNVERIFIED");
    assert.strictEqual(g.completion, "PARTIAL");
    const src = require("fs").readFileSync(FALCON, "utf8");
    assert.match(src, /budgetSnapshot\.status === "EXHAUSTED"\) process\.exitCode = 1/);
});
test("unprovable shard global cap => refuse with exit 2; single shard / no cap allowed", () => {
    assert.deepStrictEqual(refuseIfUnprovable({ shardTotal: 2, globalCapRequested: true }), { refuse: true, exitCode: 2, reason: "global-cap-unshardable" });
    assert.strictEqual(refuseIfUnprovable({ shardTotal: 2, globalCapRequested: false }).refuse, false);
    assert.strictEqual(refuseIfUnprovable({ shardTotal: null, globalCapRequested: true }).refuse, false);
});

let failed = 0;
for (const [name, fn] of cases) {
    try { fn(); console.log(`ok - ${name}`); } catch (e) { failed++; console.log(`not ok - ${name}\n${e && e.stack}`); }
}
console.log(`${cases.length - failed}/${cases.length} passed`);
process.exit(failed ? 1 : 0);
