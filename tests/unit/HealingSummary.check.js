"use strict";

const assert = require("assert");
const { summarizeHealing } = require("../../src/core/AIHealer/HealingSummary");
const ReportManager = require("../../src/core/ReportManager");

let n = 0;
function test(name, fn) { fn(); n++; process.stdout.write(`ok - ${name}\n`); }
const M = "LocatorMemory";

test("no events -> clean, no rate", () => {
    const s = summarizeHealing([]);
    assert.deepStrictEqual([s.healedCount, s.review, s.refusals.refusalRate], [0, "CLEAN", null]);
});
test("t2 with a named approver is approved; shared-token and t25/t3 heals are not", () => {
    const s = summarizeHealing([
        { original: "#a", resolved: "[x]", tier: M, status: "approved_reuse", approvedBy: "alice" },
        { original: "#b", resolved: "[y]", tier: M, status: "approved_reuse", approvedBy: "dashboard" },
        { original: "#c", resolved: "[z]", tier: M, status: "accepted", score: 0.91 },
        { original: "#d", resolved: "[w]", tier: "LLM", trust: "pending" },
    ]);
    assert.deepStrictEqual(s.healed.map((h) => h.approvalState), ["approved", "approved_unattributed", "unapproved", "unapproved"]);
    assert.strictEqual(s.unapprovedCount, 3);
    assert.strictEqual(s.review, "REVIEW_REQUIRED");
    assert.strictEqual(s.healed[2].evidence.score, 0.91);
});
test("a heal approved only through the shared token still needs a named approver", () => {
    const s = summarizeHealing([{ original: "#b", resolved: "[y]", tier: M, status: "approved_reuse", approvedBy: "dashboard" }]);
    assert.deepStrictEqual([s.healed[0].approvalState, s.healed[0].approvedBy, s.review], ["approved_unattributed", "dashboard", "REVIEW_REQUIRED"]);
});
test("a null entry in the review store does not hide a later decision", () => {
    const mem = require("../../src/core/locator/sharedLocatorMemory").shared();
    const saved = mem.list;
    try {
        mem.list = () => ({ a: null, b: { decisionHistory: [{ kind: "approve", actor: "alice", at: "t", proposal: { selector: "[z]" } }] } });
        assert.deepStrictEqual(ReportManager.reviewLookup()({ original: "#c", resolved: "[z]" }, "t25"), { state: "approved", by: "alice", at: "t" });
    } finally { mem.list = saved; }
});
test("only named approvals -> CLEAN", () => {
    const s = summarizeHealing([{ original: "#a", resolved: "[x]", tier: M, status: "approved_reuse", approvedBy: "alice" }]);
    assert.strictEqual(s.review, "CLEAN");
});
test("refusal rate, reasons and per-target outcomes", () => {
    const s = summarizeHealing([
        { original: "#r1", resolved: null, tier: M, status: "refused", reason: "insufficient_margin" },
        { original: "#r1", resolved: "[ai]", tier: "LLM", trust: "pending" },
        { original: "#r2", resolved: null, tier: M, status: "refused", reason: "ambiguous_stable_identity" },
        { original: "#r2", resolved: null, tier: "exhausted" },
        { original: "#r3", resolved: null, tier: M, status: "no_candidate" },
        { original: "#ok", resolved: "[k]", tier: M, status: "accepted", score: 0.9 },
    ]);
    const r = s.refusals;
    assert.deepStrictEqual([r.refused, r.noCandidate, r.matcherDecisions], [2, 1, 3]);
    assert.ok(Math.abs(r.refusalRate - 2 / 3) < 1e-9);
    assert.deepStrictEqual(r.byReason, { insufficient_margin: 1, ambiguous_stable_identity: 1 });
    assert.deepStrictEqual(r.outcomes, { escalated_unapproved: 1, test_failed: 1, unresolved: 1 });
});
test("junk input never throws", () => {
    assert.doesNotThrow(() => summarizeHealing([null, 1, "x", {}, { tier: M, status: "refused" }]));
});

const pass = [{ name: "t", status: "passed", duration: 1 }];
const heal = [{ original: "#c", resolved: "[z]", tier: M, status: "accepted" }];
test("report: healed pass is its own category and stays PASSED by default", () => {
    const r = ReportManager.buildReport({ tests: pass, healingEvents: heal, runId: "r", duration: "1s" });
    assert.strictEqual(r.result, "PASSED");
    assert.deepStrictEqual([r.summary.healed, r.summary.healedUnapproved, r.healing.review], [1, 1, "REVIEW_REQUIRED"]);
});
test("report: opt-in gate turns an unapproved healed pass into PARTIAL", () => {
    const r = ReportManager.buildReport({ tests: pass, healingEvents: heal, requireApprovedHeals: true, runId: "r", duration: "1s" });
    assert.strictEqual(r.result, "PARTIAL");
    const ok = ReportManager.buildReport({ tests: pass, healingEvents: [{ original: "#a", resolved: "[x]", tier: M, status: "approved_reuse", approvedBy: "alice" }], requireApprovedHeals: true, runId: "r", duration: "1s" });
    assert.strictEqual(ok.result, "PASSED");
});
test("report: no healing events -> no healing block, summary unchanged", () => {
    const r = ReportManager.buildReport({ tests: pass, runId: "r", duration: "1s" });
    assert.ok(!("healing" in r) && !("healed" in r.summary));
});
test("dashboard shows healed-unreviewed and declined-to-guess apart from Passed", () => {
    const html = require("fs").readFileSync(require("path").join(__dirname, "..", "..", "src", "dashboard", "index.html"), "utf8");
    for (const id of ['id="t-heal-unreviewed"', 'id="t-declined"', "state.healUnreviewed++", "state.declined++"]) assert.ok(html.includes(id), id);
    assert.ok(/approved_reuse" && payload\.approvedBy && payload\.approvedBy !== "dashboard"/.test(html));
});

const RR = require("../../src/core/history/RunRecord");
test("evidence is attached to every heal, including the AI step", () => {
    const s = summarizeHealing([
        { original: "#c", resolved: "[z]", tier: M, status: "accepted", score: 0.9 },
        { original: "#d", resolved: "[w]", tier: "LLM", trust: "pending" },
    ]);
    assert.strictEqual(s.healed[0].evidence.score, 0.9);
    assert.match(s.healed[1].evidence.basis, /AI suggestion/);
});
test("a later human decision is reported with who and when; a rejection is not approval", () => {
    const ev = [{ original: "#a", resolved: "[x]", tier: "LLM", trust: "pending", description: "s1" }];
    const ok = summarizeHealing(ev, { lookup: () => ({ state: "approved", by: "alice", at: "2026-12-15T10:00:00.000Z" }) });
    assert.deepStrictEqual([ok.healed[0].approvalState, ok.healed[0].approvedBy, ok.healed[0].decidedAt], ["approved", "alice", "2026-12-15T10:00:00.000Z"]);
    assert.strictEqual(ok.review, "CLEAN");
    const no = summarizeHealing(ev, { lookup: () => ({ state: "rejected", by: "bob" }) });
    assert.deepStrictEqual([no.healed[0].approvalState, no.healed[0].approvedBy, no.review], ["rejected", null, "REVIEW_REQUIRED"]);
    const anon = summarizeHealing(ev, { lookup: () => ({ state: "approved", by: "dashboard" }) });
    assert.strictEqual(anon.healed[0].approvalState, "approved_unattributed");
    assert.strictEqual(summarizeHealing(ev, { lookup: () => { throw new Error("x"); } }).healed[0].approvalState, "unapproved");
});
test("refusal outcomes are matched per scenario, not per selector, and carry the follow-up decision", () => {
    const ev = [
        { original: "#x", resolved: null, tier: M, status: "refused", reason: "insufficient_margin", description: "A" },
        { original: "#x", resolved: "[ai]", tier: "LLM", trust: "pending", description: "A" },
        { original: "#x", resolved: null, tier: M, status: "refused", reason: "insufficient_margin", description: "B" },
        { original: "#x", resolved: null, tier: "exhausted", description: "B" },
    ];
    const s = summarizeHealing(ev, { lookup: (e) => (e.tier === "LLM" ? { state: "rejected", by: "bob", at: "t" } : null) });
    assert.deepStrictEqual(s.refusals.cases.map((c) => [c.scenario, c.outcome]), [["A", "escalated_unapproved"], ["B", "test_failed"]]);
    assert.deepStrictEqual(s.refusals.cases[0].followUp, { state: "rejected", by: "bob", at: "t" });
    assert.strictEqual(s.refusals.cases[1].followUp, null);
});
const base = { report: { result: "PASSED", summary: { total: 1, passed: 1, failed: 0, skipped: 0, quarantined: 0, deduped: 0, unavailable: 0 } }, now: new Date("2026-12-15T00:00:00Z") };
const ids = "123e4567-e89b-42d3-a456-426614174000";
test("run record stores refusals and heal review, validates, and survives a round trip", () => {
    const rec = RR.buildRunRecord({ ...base, runId: ids, healLog: [
        { original: "#r", resolved: null, tier: M, status: "refused", reason: "x", description: "A" },
        { original: "#r", resolved: null, tier: "exhausted", description: "A" },
        { original: "#c", resolved: "[z]", tier: M, status: "accepted", description: "B" },
    ] });
    assert.deepStrictEqual(rec.refusals, { refused: 1, noCandidate: 0, escalated: 0, failed: 1, unresolved: 0 });
    assert.deepStrictEqual(rec.healReview, { healed: 1, unapproved: 1 });
    const v = RR.validateRecord(JSON.parse(JSON.stringify(rec)));
    assert.ok(v.ok, v.reason);
    assert.deepStrictEqual(v.record.refusals, rec.refusals);
});
test("a record written before these keys existed still validates; a half-present or tampered one does not", () => {
    const rec = RR.buildRunRecord({ ...base, runId: ids, healLog: [] });
    const { refusals, healReview, ...old } = rec;
    assert.ok(RR.validateRecord(old).ok);
    assert.strictEqual(RR.validateRecord({ ...old, refusals }).reason, "invalid_healReview", "a half-present trend pair names the missing key");
    assert.strictEqual(RR.validateRecord({ ...rec, refusals: { ...refusals, refused: -1 } }).ok, false);
    assert.strictEqual(RR.validateRecord({ ...rec, healReview: { healed: 1 } }).ok, false);
    assert.strictEqual(RR.validateRecord({ ...old, healReview: rec.healReview }).reason, "invalid_refusals");
});
test("reviewed_pass_rate excludes passes resting on unapproved heals, only when the record carries it", () => {
    const c = { total: 4, passed: 4, failed: 0, skipped: 0, quarantined: 0, deduped: 0, unavailable: 0 };
    assert.strictEqual(RR.computeMetrics(c, { t2: 0, t25: 1, t3: 0 }, { healed: 1, unapproved: 1 }).reviewed_pass_rate, 0.75);
    assert.strictEqual(RR.computeMetrics(c, 0, { healed: 9, unapproved: 9 }).reviewed_pass_rate, 0);
    assert.ok(!("reviewed_pass_rate" in RR.computeMetrics(c, 0)));
});
test("report lookup reads the real review stores: a decided AI fix is named, an undecided one is pending", () => {
    const HealingTrust = require("../../src/core/AIHealer/HealingTrust");
    const saved = HealingTrust.decisions;
    try {
        HealingTrust.decisions = [{ original: "#a", suggested: "[x]", decision: "approved", decidedBy: "alice", decidedAt: "2026-12-15T09:00:00.000Z" }];
        const look = ReportManager.reviewLookup();
        assert.deepStrictEqual(look({ original: "#a", resolved: "[x]" }, "t3"), { state: "approved", by: "alice", at: "2026-12-15T09:00:00.000Z" });
        assert.deepStrictEqual(look({ original: "#b", resolved: "[y]" }, "t3"), { state: "pending" });
        const r = ReportManager.buildReport({ tests: pass, healingEvents: [{ original: "#a", resolved: "[x]", tier: "LLM", trust: "pending" }], healingLookup: look, requireApprovedHeals: true, runId: "r", duration: "1s" });
        assert.deepStrictEqual([r.healing.healed[0].approvedBy, r.result], ["alice", "PASSED"]);
    } finally { HealingTrust.decisions = saved; }
});
process.stdout.write(`${n} passed\n`);

{
    const ev = [{ original: "#a", resolved: "[x]", tier: "LLM", trust: "pending" }];
    const now = Date.parse("2026-12-10T00:00:00.000Z");
    const waiting = summarizeHealing(ev, { now, lookup: () => ({ state: "pending", proposedAt: "2026-12-09T00:00:00.000Z" }) });
    assert.strictEqual(waiting.healed[0].waitingMs, 86400000);
    assert.strictEqual(waiting.healedUnapprovedOldestWaitingMs, 86400000);
    const report = ReportManager.buildReport({ tests: [], healingEvents: ev, runId: new Date(now).toISOString(), duration: 1, healingLookup: () => ({ state: "pending", proposedAt: "2026-12-09T00:00:00.000Z" }) });
    assert.strictEqual(report.summary.healedUnapprovedOldestWaitingMs, 86400000);
    const unknown = summarizeHealing(ev, { now, lookup: () => ({ state: "pending" }) });
    assert.deepStrictEqual([unknown.healed[0].proposedAt, unknown.healed[0].waitingMs, unknown.healedUnapprovedOldestWaitingMs], [null, null, null]);
}
{
    const RunRecord = require("../../src/core/history/RunRecord");
    const ev = [{ original: "#a", resolved: "[x]", tier: "LLM", trust: "pending" }];
    const lookup = () => ({ state: "pending", proposedAt: "2026-12-09T00:00:00.000Z" });
    const report = ReportManager.buildReport({ tests: [], healingEvents: ev, runId: "2026-12-10T00:00:00.000Z", duration: 1, healingLookup: lookup });
    assert.strictEqual(RunRecord.buildRunRecord({ report, healLog: ev }).healedUnapprovedOldestWaitingMs, 86400000);
    assert.ok(!("healedUnapprovedOldestWaitingMs" in RunRecord.buildRunRecord({ healLog: ev })));
    for (const state of ["rejected", "rolled_back"]) {
        const decided = summarizeHealing(ev, { now: Date.parse("2026-12-10T00:00:00.000Z"), lookup: () => ({ state, by: "a", proposedAt: "2026-12-09T00:00:00.000Z" }) });
        assert.ok(!("waitingMs" in decided.healed[0]), state);
        assert.strictEqual(decided.healedUnapprovedOldestWaitingMs, null, state);
    }
}
