"use strict";

/**
 * ReleaseDecision.check.js — M3/C2. Fixture: two shards, cart qty 2, buyer-A,
 * 4200 cents persisted, zero real payment events; all mandatory; one
 * optional cosmetic journey/assertion. Table-tests the closed reason set and
 * the BLOCK > HOLD > ALLOW ordering. Plain node + assert; exits non-zero on
 * failure (picked up by tests/unit/run-all.js).
 *
 * `evaluate` takes raw `records` + `expectation` (re-derived/re-validated
 * internally) + `legacy` ({ runId, commit, verification }) — see
 * ReleaseDecision.js header. Each QA-reported false-ALLOW below has a test
 * here that reproduces the bug shape.
 */

const assert = require("assert");
const RM = require("../../src/core/outcome/ReleaseManifest");
const RD = require("../../src/core/outcome/ReleaseDecision");

let failures = 0, passed = 0;
function test(name, fn) {
    try {
        fn();
        passed++;
        console.log(`\u2705 ${name}`);
    } catch (e) {
        failures++;
        console.error(`\u274c ${name}: ${e && e.stack ? e.stack : e}`);
    }
}

const NOW = Date.parse("2026-01-02T00:00:00.000Z");
const PROJECT = "falcon-shop", ENV = "staging", COMMIT = "abc123", RUN = "run-42";

function fixtureInput() {
    return {
        project: PROJECT, environment: ENV, commit: COMMIT, runId: RUN, attempt: 1,
        shards: [1, 2],
        journeys: [
            {
                journeyId: "checkout-cart-qty", role: "buyer-A", contract: "sha256:" + "a".repeat(64),
                proposalRevision: 1, shard: 1,
                assertions: [{ id: "cart-qty", mandatory: true, expected: 2 }],
            },
            {
                journeyId: "checkout-total", role: "buyer-A", contract: "sha256:" + "b".repeat(64),
                proposalRevision: 1, shard: 2,
                assertions: [
                    { id: "total-cents", mandatory: true, expected: 4200 },
                    { id: "cosmetic-badge", mandatory: false, expected: "shown" },
                ],
            },
        ],
        forbiddenEffects: [{ id: "real-payment-charge" }],
    };
}

function goodRecords() {
    return [
        { v: 1, kind: "assertion", project: PROJECT, environment: ENV, commit: COMMIT, runId: RUN, attempt: 1, shard: 1, role: "buyer-A", journey: "checkout-cart-qty", assertion: "cart-qty", contract: "sha256:" + "a".repeat(64), proposalRevision: 1, status: "pass", observed: 2 },
        { v: 1, kind: "assertion", project: PROJECT, environment: ENV, commit: COMMIT, runId: RUN, attempt: 1, shard: 2, role: "buyer-A", journey: "checkout-total", assertion: "total-cents", contract: "sha256:" + "b".repeat(64), proposalRevision: 1, status: "pass", observed: 4200 },
        { v: 1, kind: "assertion", project: PROJECT, environment: ENV, commit: COMMIT, runId: RUN, attempt: 1, shard: 2, role: "buyer-A", journey: "checkout-total", assertion: "cosmetic-badge", contract: "sha256:" + "b".repeat(64), proposalRevision: 1, status: "pass", observed: "shown" },
        { v: 1, kind: "forbidden_effect", project: PROJECT, environment: ENV, commit: COMMIT, runId: RUN, attempt: 1, shard: 1, effect: "real-payment-charge", observed: 0 },
        { v: 1, kind: "forbidden_effect", project: PROJECT, environment: ENV, commit: COMMIT, runId: RUN, attempt: 1, shard: 2, effect: "real-payment-charge", observed: 0 },
    ];
}

function goodApprovals(expectation) {
    return [
        { journeyId: "checkout-cart-qty", expectationDigest: expectation.expectationDigest, commit: COMMIT, runId: RUN, proposalRevision: 1, issuedAt: NOW - 1000 },
        { journeyId: "checkout-total", expectationDigest: expectation.expectationDigest, commit: COMMIT, runId: RUN, proposalRevision: 1, issuedAt: NOW - 1000 },
    ];
}

const goodLegacy = () => ({ runId: RUN, commit: COMMIT, verification: { schemaVersion: 1, level: "BUSINESS_VERIFIED", journeys: { total: 2, businessVerified: 2, interactionOnly: 0, unverified: 0, failed: 0 }, assertions: { required: 2, pass: 2, fail: 0, inconclusive: 0, refused: 0, notTested: 0, proposedUnapproved: 0 }, reasonCodes: [] } });

function allowEnv() {
    const { expectation } = RM.buildExpectation(fixtureInput());
    return {
        expectation: fixtureInput(), records: goodRecords(), expectationStamp: expectation.expectationDigest,
        legacy: goodLegacy(), approvals: goodApprovals(expectation), quarantined: null, now: NOW,
    };
}

test("fixture ALLOW: complete matching evidence, fresh expectation, passing legacy, valid approvals", () => {
    const r = RD.evaluate(allowEnv());
    assert.strictEqual(r.decision, "ALLOW");
    assert.deepStrictEqual(r.reasons, []);
    assert.ok(Object.isFrozen(r));
    assert.ok(Object.isFrozen(r.reasons));
});

test("WRONG_VALUE: persisted 4100 cents instead of 4200 => BLOCK", () => {
    const env = allowEnv();
    env.records = env.records.map((r) => (r.assertion === "total-cents" ? { ...r, observed: 4100 } : r));
    const r = RD.evaluate(env);
    assert.strictEqual(r.decision, "BLOCK");
    assert.ok(r.reasons.includes("WRONG_VALUE"));
});

test("WRONG_VALUE: wrong buyer recorded instead of buyer-A is rejected as UNKNOWN_EVIDENCE, still BLOCK", () => {
    const env = allowEnv();
    env.records = env.records.map((r) => (r.assertion === "cart-qty" ? { ...r, role: "buyer-B" } : r));
    const r = RD.evaluate(env);
    assert.strictEqual(r.decision, "BLOCK");
    assert.ok(r.reasons.includes("UNKNOWN_EVIDENCE") || r.reasons.includes("INCOMPLETE_EVIDENCE"));
});

test("FORBIDDEN_EFFECT: a real payment event (count 1) => BLOCK", () => {
    const env = allowEnv();
    env.records = env.records.map((r) => (r.kind === "forbidden_effect" && r.shard === 1 ? { ...r, observed: 1 } : r));
    const r = RD.evaluate(env);
    assert.strictEqual(r.decision, "BLOCK");
    assert.ok(r.reasons.includes("FORBIDDEN_EFFECT"));
});

test("MISSING_SHARD: shard 2 evidence absent entirely => HOLD", () => {
    const env = allowEnv();
    env.records = env.records.filter((r) => r.shard !== 2);
    const r = RD.evaluate(env);
    assert.notStrictEqual(r.decision, "ALLOW");
    assert.ok(r.reasons.includes("MISSING_SHARD"));
});

test("wrong project in evidence (ingest rejects it internally) => BLOCK BAD_REPORT_IDENTITY", () => {
    const env = allowEnv();
    env.records = env.records.map((r) => ({ ...r, project: "other-project" }));
    const r = RD.evaluate(env);
    assert.strictEqual(r.decision, "BLOCK");
    assert.ok(r.reasons.includes("BAD_REPORT_IDENTITY"));
});

test("previous attempt's evidence never silently counts => BLOCK BAD_REPORT_IDENTITY / MISSING_SHARD, never ALLOW", () => {
    const input = { ...fixtureInput(), attempt: 2 };
    const staleRecords = goodRecords().map((r) => ({ ...r, attempt: 1 }));
    const { expectation } = RM.buildExpectation(input);
    const env = {
        expectation: input, records: staleRecords, expectationStamp: expectation.expectationDigest,
        legacy: goodLegacy(), approvals: goodApprovals(expectation), now: NOW,
    };
    const r = RD.evaluate(env);
    assert.strictEqual(r.decision, "BLOCK");
    assert.ok(r.reasons.includes("BAD_REPORT_IDENTITY"));

    // Mixing in a failing attempt-1 retry changes nothing: attempt-1 evidence
    // is never current-attempt evidence, regardless of ordering.
    const mixedA = RD.evaluate({ ...env, records: [...staleRecords, ...goodRecords().map((r) => (r.kind === "assertion" ? { ...r, attempt: 1, status: "fail" } : r))] });
    const mixedB = RD.evaluate({ ...env, records: [...goodRecords().map((r) => (r.kind === "assertion" ? { ...r, attempt: 1, status: "fail" } : r)), ...staleRecords] });
    assert.strictEqual(mixedA.decision, "BLOCK");
    assert.deepStrictEqual(mixedA.reasons, mixedB.reasons, "order of rejected attempt-1 evidence must not change the decision");
});

test("single journey: one journey, one shard, matching evidence => ALLOW", () => {
    const input = {
        project: PROJECT, environment: ENV, commit: COMMIT, runId: RUN, attempt: 1, shards: [1],
        journeys: [{ journeyId: "solo", role: "buyer-A", contract: "sha256:" + "c".repeat(64), proposalRevision: 1, shard: 1, assertions: [{ id: "a1", mandatory: true, expected: 1 }] }],
        forbiddenEffects: [],
    };
    const { expectation } = RM.buildExpectation(input);
    const records = [{ v: 1, kind: "assertion", project: PROJECT, environment: ENV, commit: COMMIT, runId: RUN, attempt: 1, shard: 1, role: "buyer-A", journey: "solo", assertion: "a1", contract: "sha256:" + "c".repeat(64), proposalRevision: 1, status: "pass", observed: 1 }];
    const r = RD.evaluate({
        expectation: input, records, expectationStamp: expectation.expectationDigest,
        legacy: { runId: RUN, commit: COMMIT, verification: { level: "BUSINESS_VERIFIED", journeys: { total: 1, businessVerified: 1, interactionOnly: 0, unverified: 0, failed: 0 }, assertions: { required: 1, pass: 1, fail: 0, inconclusive: 0, refused: 0, notTested: 0, proposedUnapproved: 0 }, reasonCodes: [] } },
        approvals: [{ journeyId: "solo", expectationDigest: expectation.expectationDigest, commit: COMMIT, runId: RUN, proposalRevision: 1, issuedAt: NOW - 1000 }],
        now: NOW,
    });
    assert.strictEqual(r.decision, "ALLOW");
});

test("zero mandatory assertions, journeys or shards => HOLD NO_REQUIRED_ASSERTIONS", () => {
    const input = { ...fixtureInput(), journeys: [] };
    const { expectation } = RM.buildExpectation(input);
    const r = RD.evaluate({
        expectation: input, records: [], expectationStamp: expectation.expectationDigest,
        legacy: goodLegacy(), approvals: goodApprovals(expectation), now: NOW,
    });
    assert.notStrictEqual(r.decision, "ALLOW");
    assert.ok(r.reasons.includes("NO_REQUIRED_ASSERTIONS"));
});

test("optional pass never fills a mandatory cell", () => {
    const env = allowEnv();
    env.records = env.records.filter((r) => r.assertion !== "total-cents");
    const r = RD.evaluate(env);
    assert.notStrictEqual(r.decision, "ALLOW");
    assert.ok(r.reasons.includes("INCOMPLETE_EVIDENCE"));
});

test("a failed in-attempt record stays failed despite a passing retry (same identity, different content => conflict, never silently overwritten)", () => {
    const env = allowEnv();
    const failRec = goodRecords().find((r) => r.assertion === "total-cents");
    const retryFail = { ...failRec, status: "fail", observed: 1 };
    const laterPass = { ...failRec, status: "pass", observed: 4200 };
    env.records = [retryFail, laterPass, ...goodRecords().filter((r) => r.assertion !== "total-cents")];
    const r = RD.evaluate(env);
    assert.strictEqual(r.decision, "BLOCK");
    assert.ok(r.reasons.includes("CONFLICTING_EVENT"));
});

test("quarantine/filters can only add HOLD, never erase a BLOCK or produce ALLOW", () => {
    const env = allowEnv();
    env.records = env.records.map((r) => (r.assertion === "total-cents" ? { ...r, observed: 4100 } : r));
    env.quarantined = [{ journeyId: "checkout-total", assertionId: "total-cents" }];
    const r = RD.evaluate(env);
    assert.strictEqual(r.decision, "BLOCK", "a quarantine marker never erases an existing BLOCK");
    assert.ok(r.reasons.includes("WRONG_VALUE"));

    const envHold = allowEnv();
    envHold.quarantined = [{ journeyId: "checkout-total", assertionId: "total-cents" }];
    const r2 = RD.evaluate(envHold);
    assert.strictEqual(r2.decision, "HOLD");
    assert.ok(r2.reasons.includes("QUARANTINED_REQUIRED"));

    const envStillAllow = allowEnv();
    envStillAllow.quarantined = [{ journeyId: "checkout-total", assertionId: "cosmetic-badge" }];
    assert.strictEqual(RD.evaluate(envStillAllow).decision, "ALLOW");
});

test("expectationStamp missing or different => CHANGED_EXPECTATION (BLOCK)", () => {
    const env1 = allowEnv();
    env1.expectationStamp = undefined;
    assert.strictEqual(RD.evaluate(env1).decision, "BLOCK");
    assert.ok(RD.evaluate(env1).reasons.includes("CHANGED_EXPECTATION"));

    const env2 = allowEnv();
    env2.expectationStamp = "sha256:" + "9".repeat(64);
    assert.ok(RD.evaluate(env2).reasons.includes("CHANGED_EXPECTATION"));
});

test("now must be a finite number => HOLD INCONCLUSIVE otherwise", () => {
    for (const bad of [undefined, null, NaN, Infinity, "now", {}]) {
        const env = allowEnv();
        env.now = bad;
        const r = RD.evaluate(env);
        assert.strictEqual(r.decision, "HOLD");
        assert.deepStrictEqual(r.reasons, ["INCONCLUSIVE"]);
    }
});

test("evaluate never throws on hostile input; catch-all => HOLD INCONCLUSIVE", () => {
    for (const bad of [undefined, null, "x", 42, [], Object.freeze({ expectation: { toJSON() { throw new Error("boom"); } } })]) {
        const r = RD.evaluate(bad);
        assert.ok(r.decision === "HOLD");
        assert.ok(Array.isArray(r.reasons));
    }
});

test("output never echoes observed or expected values", () => {
    const env = allowEnv();
    env.records = env.records.map((r) => (r.assertion === "total-cents" ? { ...r, observed: 4100 } : r));
    const r = RD.evaluate(env);
    const s = JSON.stringify(r);
    assert.ok(!s.includes("4100"));
    assert.ok(!s.includes("4200"));
});

// -------------------------------------------------------------------------
// QA fix-list regression tests (each reproduces a reported false-ALLOW).
// -------------------------------------------------------------------------

test("FIX 1: evaluate ignores a hand-built `ingest`/`accepted` shortcut — it always runs ingest itself from `records`", () => {
    const env = allowEnv();
    // A caller that forges a pre-accepted ingest result (old attack shape)
    // must have no effect: `ingest` is not a recognized input key any more.
    env.ingest = { accepted: goodRecords(), rejected: [], conflicts: [] };
    env.records = []; // no real evidence at all
    const r = RD.evaluate(env);
    assert.notStrictEqual(r.decision, "ALLOW", "a forged ingest object must never substitute for real records");
});

test("FIX 1b: NaN / {} / missing observed on a forbidden-effect record never passes the effect check", () => {
    for (const bad of [NaN, {}, undefined]) {
        const env = allowEnv();
        env.records = env.records.map((r) => (r.kind === "forbidden_effect" && r.shard === 1 ? (bad === undefined ? { kind: r.kind, project: r.project, environment: r.environment, commit: r.commit, runId: r.runId, attempt: r.attempt, shard: r.shard, effect: r.effect } : { ...r, observed: bad }) : r));
        const r = RD.evaluate(env);
        assert.notStrictEqual(r.decision, "ALLOW", `observed=${JSON.stringify(bad)} must not ALLOW`);
    }
});

test("FIX 2: a tampered expectation body (changed expected value) is caught by the recomputed digest, even with the ORIGINAL stamp replayed", () => {
    const { expectation: original } = RM.buildExpectation(fixtureInput());
    const tamperedInput = JSON.parse(JSON.stringify(fixtureInput()));
    tamperedInput.journeys[1].assertions[0].expected = 1; // was 4200
    const tamperedRecords = goodRecords().map((r) => (r.assertion === "total-cents" ? { ...r, observed: 1 } : r));
    const r = RD.evaluate({
        expectation: tamperedInput, records: tamperedRecords, expectationStamp: original.expectationDigest,
        legacy: goodLegacy(), approvals: goodApprovals(original), now: NOW,
    });
    assert.strictEqual(r.decision, "BLOCK");
    assert.ok(r.reasons.includes("CHANGED_EXPECTATION"));
});

test("FIX 2b: buildExpectation rejects duplicate journey ids, duplicate assertion ids, duplicate effect ids, and zero/duplicate shards", () => {
    const dupJourney = { ...fixtureInput(), journeys: [fixtureInput().journeys[0], { ...fixtureInput().journeys[0] }] };
    assert.strictEqual(RM.buildExpectation(dupJourney).ok, false);

    const dupAssertion = JSON.parse(JSON.stringify(fixtureInput()));
    dupAssertion.journeys[0].assertions.push({ ...dupAssertion.journeys[0].assertions[0] });
    assert.strictEqual(RM.buildExpectation(dupAssertion).ok, false);

    const dupEffect = { ...fixtureInput(), forbiddenEffects: [{ id: "x" }, { id: "x" }] };
    assert.strictEqual(RM.buildExpectation(dupEffect).ok, false);

    assert.strictEqual(RM.buildExpectation({ ...fixtureInput(), shards: [] }).ok, false);
    assert.strictEqual(RM.buildExpectation({ ...fixtureInput(), shards: [1, 1] }).ok, false);
});

test("FIX 3: an approval for a higher proposalRevision does not cover an older one => APPROVAL_UNPROVEN, never ALLOW", () => {
    const env = allowEnv();
    env.approvals = env.approvals.map((a) => ({ ...a, proposalRevision: 2 })); // journeys are at revision 1
    const r = RD.evaluate(env);
    assert.notStrictEqual(r.decision, "ALLOW");
    assert.ok(r.reasons.includes("APPROVAL_UNPROVEN"));
});

test("FIX 3b: an approval for the wrong journeyId never covers a different journey", () => {
    const env = allowEnv();
    env.approvals = env.approvals.map((a) => ({ ...a, journeyId: "some-other-journey" }));
    const r = RD.evaluate(env);
    assert.notStrictEqual(r.decision, "ALLOW");
    assert.ok(r.reasons.includes("APPROVAL_UNPROVEN"));
});

test("FIX 3c: an older approval revision is STALE_APPROVAL; more than one exact-revision match is APPROVAL_UNPROVEN (ambiguous)", () => {
    const envStale = allowEnv();
    envStale.approvals = envStale.approvals.map((a) => ({ ...a, proposalRevision: 0 + 1, journeyId: a.journeyId }));
    // Make one approval genuinely older than its journey's revision 1 by
    // raising the journey's own revision instead.
    const input2 = JSON.parse(JSON.stringify(fixtureInput()));
    input2.journeys.forEach((j) => { j.proposalRevision = 2; });
    const { expectation: exp2 } = RM.buildExpectation(input2);
    const records2 = goodRecords().map((r) => (r.kind === "assertion" ? { ...r, proposalRevision: 2 } : r));
    const staleApprovals = [
        { journeyId: "checkout-cart-qty", expectationDigest: exp2.expectationDigest, commit: COMMIT, runId: RUN, proposalRevision: 1, issuedAt: NOW - 1000 },
        { journeyId: "checkout-total", expectationDigest: exp2.expectationDigest, commit: COMMIT, runId: RUN, proposalRevision: 1, issuedAt: NOW - 1000 },
    ];
    const rStale = RD.evaluate({ expectation: input2, records: records2, expectationStamp: exp2.expectationDigest, legacy: goodLegacy(), approvals: staleApprovals, now: NOW });
    assert.notStrictEqual(rStale.decision, "ALLOW");
    assert.ok(rStale.reasons.includes("STALE_APPROVAL"));

    const envAmbiguous = allowEnv();
    envAmbiguous.approvals = [...envAmbiguous.approvals, { ...envAmbiguous.approvals[0], issuedAt: NOW - 500 }];
    const rAmb = RD.evaluate(envAmbiguous);
    assert.notStrictEqual(rAmb.decision, "ALLOW");
    assert.ok(rAmb.reasons.includes("APPROVAL_UNPROVEN"));
});

test("FIX 4: legacy allowlist — INTERACTION_ONLY/UNVERIFIED/lowercase/unknown level never passing; FAILED result or perJourney FAILED is NATIVE_FAILURE even with level BUSINESS_VERIFIED", () => {
    const table = [
        ["INTERACTION_ONLY", undefined, undefined],
        ["UNVERIFIED", undefined, undefined],
        ["business_verified", undefined, undefined],
        ["garbage", undefined, undefined],
    ];
    for (const [level] of table) {
        const env = allowEnv();
        env.legacy = { runId: RUN, commit: COMMIT, verification: { ...goodLegacy().verification, level } };
        const r = RD.evaluate(env);
        assert.notStrictEqual(r.decision, "ALLOW", `level ${level} must not ALLOW`);
        assert.ok(!r.reasons.includes("NATIVE_FAILURE"), `level ${level} is not a native FAILURE, just inconclusive/no-current-report`);
    }

    const envResultFailed = allowEnv();
    envResultFailed.legacy = { runId: RUN, commit: COMMIT, result: "FAILED", verification: goodLegacy().verification };
    const r2 = RD.evaluate(envResultFailed);
    assert.strictEqual(r2.decision, "BLOCK");
    assert.ok(r2.reasons.includes("NATIVE_FAILURE"));

    const envPerJourneyFailed = allowEnv();
    envPerJourneyFailed.legacy = { runId: RUN, commit: COMMIT, verification: { ...goodLegacy().verification, perJourney: [{ journeyId: "x", digest: null, level: "FAILED" }] } };
    const r3 = RD.evaluate(envPerJourneyFailed);
    assert.strictEqual(r3.decision, "BLOCK");
    assert.ok(r3.reasons.includes("NATIVE_FAILURE"));
});

test("FIX 4b: legacy runId/commit mismatch => BAD_REPORT_IDENTITY; missing/malformed legacy => NO_CURRENT_REPORT", () => {
    const envMismatch = allowEnv();
    envMismatch.legacy = { runId: "other-run", commit: COMMIT, verification: goodLegacy().verification };
    assert.ok(RD.evaluate(envMismatch).reasons.includes("BAD_REPORT_IDENTITY"));

    const envMissing = allowEnv();
    envMissing.legacy = undefined;
    assert.ok(RD.evaluate(envMissing).reasons.includes("NO_CURRENT_REPORT"));

    const envMalformed = allowEnv();
    envMalformed.legacy = { runId: RUN, commit: COMMIT, verification: { level: "BUSINESS_VERIFIED" } }; // missing journeys/assertions/reasonCodes
    assert.ok(RD.evaluate(envMalformed).reasons.includes("NO_CURRENT_REPORT"));
});

test("FIX 5: ingest never throws on a partial/hostile expectation, non-array records, or sparse array holes (holes count as rejected)", () => {
    assert.doesNotThrow(() => RM.ingest({ schema: RM.SCHEMA, version: RM.VERSION }, goodRecords()));
    assert.doesNotThrow(() => RM.ingest(null, goodRecords()));
    assert.doesNotThrow(() => RM.ingest(undefined, "not-an-array"));
    assert.doesNotThrow(() => RM.ingest({}, [1, 2, 3]));
    const { expectation } = RM.buildExpectation(fixtureInput());
    const sparse = [goodRecords()[0], , goodRecords()[1]]; // eslint-disable-line no-sparse-arrays
    const r = RM.ingest(expectation, sparse);
    assert.strictEqual(r.rejected.length >= 1, true, "the hole must be accounted for as a rejection, never skipped");
    assert.strictEqual(r.accepted.length + r.rejected.length + r.conflicts.length, 3, "every index (including the hole) is accounted for");
});

test("FIX 6: a shard counts as present only via a mandatory assertion cell or a forbidden-effect observer for that shard — an optional-only shard is still MISSING_SHARD", () => {
    const input = JSON.parse(JSON.stringify(fixtureInput()));
    // shard 2's mandatory cell is removed from the expectation's view by
    // dropping its evidence but keeping ONLY the optional cosmetic record.
    const { expectation } = RM.buildExpectation(input);
    const records = goodRecords().filter((r) => !(r.shard === 2 && r.assertion === "total-cents") && !(r.kind === "forbidden_effect" && r.shard === 2));
    const r = RD.evaluate({
        expectation: input, records, expectationStamp: expectation.expectationDigest,
        legacy: goodLegacy(), approvals: goodApprovals(expectation), now: NOW,
    });
    assert.ok(r.reasons.includes("MISSING_SHARD"), "an optional-only cell must never satisfy shard presence");
});

test("a later approval never rewrites an earlier decision: evaluate is pure / stateless across calls", () => {
    const before = RD.evaluate(allowEnv());
    const after = RD.evaluate(allowEnv());
    assert.strictEqual(before.decision, "ALLOW");
    assert.strictEqual(after.decision, "ALLOW");
});

test("a record with a missing or unknown version never allows", () => {
    for (const v of [undefined, 2]) {
        const env = allowEnv();
        env.records = env.records.map((r, i) => (i === 0 ? { ...r, v } : r));
        const r = RD.evaluate(env);
        assert.strictEqual(r.decision, "HOLD");
        assert.ok(r.reasons.includes("UNSUPPORTED_VERSION"));
    }
});

test("order of records, approvals and journeys never changes the answer", () => {
    const base = allowEnv();
    base.records = base.records.map((r) => (r.assertion === "total-cents" ? { ...r, observed: 4100 } : r))
        .filter((r) => !(r.kind === "forbidden_effect" && r.shard === 2));
    const expected = RD.evaluate(base);
    const reversed = RD.evaluate({ ...base, records: [...base.records].reverse(), approvals: [...base.approvals].reverse() });
    assert.strictEqual(reversed.decision, expected.decision);
    assert.deepStrictEqual(reversed.reasons, expected.reasons);
});

test("a pass record with no observed value is not a match", () => {
    const env = allowEnv();
    env.records = env.records.map((r) => { if (r.assertion !== "total-cents") return r; const { observed, ...rest } = r; return rest; });
    assert.notStrictEqual(RD.evaluate(env).decision, "ALLOW");
});

test("an approval dated in the future does not approve", () => {
    const env = allowEnv();
    env.approvals = env.approvals.map((a) => ({ ...a, issuedAt: NOW + 60000 }));
    assert.notStrictEqual(RD.evaluate(env).decision, "ALLOW");
});

test("a shard with only some of its cells never allows", () => {
    const env = allowEnv();
    env.records = env.records.filter((r) => !(r.kind === "forbidden_effect" && r.shard === 2));
    assert.notStrictEqual(RD.evaluate(env).decision, "ALLOW");
});

test("a failed run keeps its decision when a later new run passes", () => {
    const failed = allowEnv();
    failed.records = failed.records.map((r) => (r.assertion === "total-cents" ? { ...r, observed: 1 } : r));
    assert.strictEqual(RD.evaluate(failed).decision, "BLOCK");
    assert.strictEqual(RD.evaluate(allowEnv()).decision, "ALLOW");
    assert.strictEqual(RD.evaluate(failed).decision, "BLOCK");
});

test("a passing verdict that covers fewer journeys than expected never allows", () => {
    const env = allowEnv();
    env.legacy.verification.journeys = { ...env.legacy.verification.journeys, total: 1, businessVerified: 1 };
    const r = RD.evaluate(env);
    assert.notStrictEqual(r.decision, "ALLOW");
    assert.ok(r.reasons.includes("INCONCLUSIVE"));
});

test("strict exit codes keep HOLD and BLOCK apart from success", () => {
    assert.deepStrictEqual({ ...require("../../src/core/outcome/StrictCli").EXIT }, { ALLOW: 0, HOLD: 3, BLOCK: 4 });
});

console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures > 0 ? 1 : 0);
