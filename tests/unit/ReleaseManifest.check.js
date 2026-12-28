"use strict";

/**
 * ReleaseManifest.check.js — M3/C1. Plain node + assert; exits non-zero on
 * failure (picked up by tests/unit/run-all.js).
 */

const assert = require("assert");
const RM = require("../../src/core/outcome/ReleaseManifest");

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

function baseInput() {
    return {
        project: "falcon-shop",
        environment: "staging",
        commit: "abc123",
        runId: "run-42",
        attempt: 1,
        shards: [1, 2],
        journeys: [
            {
                journeyId: "checkout-cart-qty",
                role: "buyer-A",
                contract: "sha256:" + "a".repeat(64),
                proposalRevision: 1,
                shard: 1,
                assertions: [{ id: "cart-qty", mandatory: true, expected: 2 }],
            },
            {
                journeyId: "checkout-total",
                role: "buyer-A",
                contract: "sha256:" + "b".repeat(64),
                proposalRevision: 1,
                shard: 2,
                assertions: [
                    { id: "total-cents", mandatory: true, expected: 4200 },
                    { id: "cosmetic-badge", mandatory: false, expected: "shown" },
                ],
            },
        ],
        forbiddenEffects: [{ id: "real-payment-charge" }],
    };
}

function assertionRecord(over = {}) {
    return {
        v: 1, kind: "assertion",
        project: "falcon-shop", environment: "staging", commit: "abc123", runId: "run-42", attempt: 1,
        shard: 1, role: "buyer-A", journey: "checkout-cart-qty", assertion: "cart-qty",
        contract: "sha256:" + "a".repeat(64), proposalRevision: 1, status: "pass", observed: 2,
        ...over,
    };
}

function effectRecord(over = {}) {
    return {
        v: 1, kind: "forbidden_effect",
        project: "falcon-shop", environment: "staging", commit: "abc123", runId: "run-42", attempt: 1,
        shard: 1, effect: "real-payment-charge", observed: 0,
        ...over,
    };
}

test("buildExpectation succeeds and freezes deeply", () => {
    const r = RM.buildExpectation(baseInput());
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.expectation.schema, "falcon.release-manifest");
    assert.strictEqual(r.expectation.version, 1);
    assert.ok(/^sha256:[0-9a-f]{64}$/.test(r.expectation.expectationDigest));
    assert.ok(Object.isFrozen(r.expectation));
    assert.ok(Object.isFrozen(r.expectation.journeys));
    assert.ok(Object.isFrozen(r.expectation.journeys[0]));
    assert.ok(Object.isFrozen(r.expectation.journeys[0].assertions));
    assert.throws(() => { r.expectation.project = "x"; }, TypeError);
});

test("buildExpectation is deterministic: same input => same digest", () => {
    const a = RM.buildExpectation(baseInput());
    const b = RM.buildExpectation(baseInput());
    assert.strictEqual(a.expectation.expectationDigest, b.expectation.expectationDigest);
});

test("buildExpectation rejects malformed input shapes", () => {
    const bad = [
        undefined, null, "x", 42, [],
        { ...baseInput(), project: "" },
        { ...baseInput(), attempt: 0 },
        { ...baseInput(), attempt: 1.5 },
        { ...baseInput(), shards: [] },
        { ...baseInput(), shards: [1, 1] },
        { ...baseInput(), journeys: "nope" },
        { ...baseInput(), journeys: [{ ...baseInput().journeys[0], shard: 99 }] }, // shard not declared
        { ...baseInput(), journeys: [{ ...baseInput().journeys[0], assertions: [] }] },
        { ...baseInput(), journeys: [{ ...baseInput().journeys[0], assertions: [{ id: "x", mandatory: "yes", expected: 1 }] }] },
        { ...baseInput(), forbiddenEffects: [{ id: "" }] },
    ];
    for (const b of bad) {
        const r = RM.buildExpectation(b);
        assert.strictEqual(r.ok, false, JSON.stringify(b));
    }
});

test("validateRecord accepts well-formed assertion and forbidden_effect records", () => {
    assert.strictEqual(RM.validateRecord(assertionRecord()).ok, true);
    assert.strictEqual(RM.validateRecord(effectRecord()).ok, true);
    assert.strictEqual(RM.validateRecord(assertionRecord({ observed: "token-ok" })).ok, true);
});

test("validateRecord rejects unknown fields, unknown status, __proto__/constructor, NaN/-0/floats", () => {
    assert.strictEqual(RM.validateRecord(assertionRecord({ extra: 1 })).ok, false);
    assert.strictEqual(RM.validateRecord(assertionRecord({ status: "ok" })).ok, false);
    assert.strictEqual(RM.validateRecord(assertionRecord({ attempt: NaN })).ok, false);
    assert.strictEqual(RM.validateRecord(assertionRecord({ attempt: -0 })).ok, false);
    assert.strictEqual(RM.validateRecord(assertionRecord({ attempt: 1.5 })).ok, false);
    assert.strictEqual(RM.validateRecord(effectRecord({ observed: -1 })).ok, false);
    assert.strictEqual(RM.validateRecord(effectRecord({ observed: 1.5 })).ok, false);
    const polluted = JSON.parse('{"kind":"assertion","project":"p","environment":"e","commit":"c","runId":"r","attempt":1,"shard":1,"role":"ro","journey":"j","assertion":"a","contract":"co","proposalRevision":1,"status":"pass","__proto__":{"x":1}}');
    assert.strictEqual(RM.validateRecord(polluted).ok, false);
});

test("validateRecord rejects oversized or over-deep payloads (never truncates)", () => {
    const big = assertionRecord({ observed: "x".repeat(2 * 1024 * 1024) });
    const r = RM.validateRecord(big);
    assert.strictEqual(r.ok, false);
});

test("ingest: accepts matching evidence, idempotent duplicate, conflicting content", () => {
    const { expectation } = RM.buildExpectation(baseInput());
    const rec = assertionRecord();
    const r1 = RM.ingest(expectation, [rec, rec]); // byte-identical duplicate
    assert.strictEqual(r1.accepted.length, 1);
    assert.strictEqual(r1.rejected.length, 0);
    assert.strictEqual(r1.conflicts.length, 0);

    const conflicting = assertionRecord({ status: "fail", observed: 1 });
    const r2 = RM.ingest(expectation, [rec, conflicting]);
    assert.strictEqual(r2.accepted.length, 0, "neither copy of a conflicting identity is silently accepted");
    assert.strictEqual(r2.conflicts.length, 1);
});

test("ingest: identity mismatch (previous attempt, other run/project) => BAD_REPORT_IDENTITY", () => {
    const { expectation } = RM.buildExpectation(baseInput());
    const cases = [
        assertionRecord({ attempt: expectation.attempt === 1 ? 2 : 1 }), // simulate "previous attempt" being rejected this attempt
        assertionRecord({ runId: "other-run" }),
        assertionRecord({ project: "other-project" }),
        assertionRecord({ shard: 99 }),
    ];
    for (const rec of cases) {
        const r = RM.ingest(expectation, [rec]);
        assert.strictEqual(r.accepted.length, 0);
        assert.strictEqual(r.rejected[0].code, "BAD_REPORT_IDENTITY", JSON.stringify(rec));
    }
});

test("ingest: unknown assertion id / unknown forbidden effect => UNKNOWN_EVIDENCE", () => {
    const { expectation } = RM.buildExpectation(baseInput());
    const unknownAssertion = assertionRecord({ assertion: "no-such-assertion" });
    const r1 = RM.ingest(expectation, [unknownAssertion]);
    assert.strictEqual(r1.rejected[0].code, "UNKNOWN_EVIDENCE");

    const unknownEffect = effectRecord({ effect: "no-such-effect" });
    const r2 = RM.ingest(expectation, [unknownEffect]);
    assert.strictEqual(r2.rejected[0].code, "UNKNOWN_EVIDENCE");
});

test("ingest: over limit (2000 records) is HOLD-shaped (all rejected, never truncated to a silent subset)", () => {
    const { expectation } = RM.buildExpectation(baseInput());
    const many = Array.from({ length: RM.MAX_RECORDS + 1 }, () => assertionRecord());
    const r = RM.ingest(expectation, many);
    assert.strictEqual(r.accepted.length, 0);
    assert.strictEqual(r.rejected.length, many.length, "every index is accounted for, none silently dropped");
    assert.ok(r.rejected.every((x) => x.code === "TOO_MANY"));
});

test("ingest: unsupported/mismatched expectation version is rejected, not silently accepted", () => {
    const { expectation } = RM.buildExpectation(baseInput());
    const forged = { ...expectation, version: 2 };
    const r = RM.ingest(forged, [assertionRecord()]);
    assert.strictEqual(r.accepted.length, 0);
    assert.strictEqual(r.rejected[0].code, "UNSUPPORTED_VERSION");
});

console.log(`\n${passed} passed, ${failures} failed`);
process.exit(failures > 0 ? 1 : 0);
