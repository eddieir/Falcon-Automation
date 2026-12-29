"use strict";

/**
 * StrictRun.check.js — M3/C3 (W5a) coverage for src/core/outcome/StrictRun.js.
 * Builds a real, issued ExecutionBinding (propose+approve+bind against a
 * tmpdir ContractStore) rather than a hand-built object literal, since
 * `prepare` requires `ExecutionBinding.isIssued(binding)` and that can only
 * ever be true for a binding minted by `bind()` itself.
 */

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const Binding = require("../../src/core/outcome/ExecutionBinding");
const Store = require("../../src/core/outcome/ContractStore");
const Contract = require("../../src/core/outcome/Contract");
const StrictRun = require("../../src/core/outcome/StrictRun");

let failures = 0, passed = 0;
async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`\u2705 ${name}`);
    } catch (e) {
        failures++;
        console.error(`\u274c ${name}: ${e && e.stack ? e.stack : e}`);
    }
}

const clock = () => new Date("2026-01-01T00:00:00.000Z");
const COMMIT = "commit123";
const RUN = "run-1";

function contractDoc() {
    return {
        schemaVersion: 1,
        journeyId: "checkout",
        requirementId: "CHECKOUT-001",
        revision: 1,
        assertions: [
            { id: "total-cents", required: true, check: "valueEquals", locator: "#total", expected: "4200", provenance: { source: "spec", ref: "x" } },
            { id: "payment-count", required: true, check: "countEquals", locator: "#orders", expected: 0, provenance: { source: "spec", ref: "x" } },
        ],
    };
}

async function issuedBinding(c) {
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "falcon-strictrun-"));
    const pr = await Store.propose(root, c, { clock });
    assert.strictEqual(pr.ok, true, JSON.stringify(pr));
    const digest = Contract.digestOf(c);
    const ar = await Store.approve(root, c.journeyId, digest, { clock });
    assert.strictEqual(ar.ok, true, JSON.stringify(ar));
    const file = path.join(root, "contract.json");
    await fs.promises.writeFile(file, JSON.stringify(c), "utf8");
    const r = await Binding.bind({ contractFile: file, journeyId: c.journeyId, storeRoot: root });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    return r;
}

function goodInput(binding) {
    return {
        project: "falcon-shop",
        environment: "staging",
        commit: COMMIT,
        journeys: [{
            journeyId: binding.journeyId,
            role: "buyer-A",
            contract: binding.digest,
            proposalRevision: binding.contract.revision,
            assertions: binding.contract.assertions.map((a) => ({ id: a.id, mandatory: a.required, expected: a.expected })),
        }],
        forbiddenEffects: [{ id: "payment-count" }],
    };
}

function rowFor(id, status) {
    return { name: `verify: ${id}`, status, assertion: { id } };
}

const goodLegacyVerification = () => ({
    schemaVersion: 1, level: "BUSINESS_VERIFIED",
    journeys: { total: 1, businessVerified: 1, interactionOnly: 0, unverified: 0, failed: 0 },
    assertions: { required: 2, pass: 2, fail: 0, inconclusive: 0, refused: 0, notTested: 0, proposedUnapproved: 0 },
    reasonCodes: [],
});

async function main() {
    const binding = await issuedBinding(contractDoc());

    // --- parseExpectationFile ---
    await test("parseExpectationFile: valid text parses, runId/attempt/shards absent", () => {
        const text = JSON.stringify(goodInput(binding));
        const r = StrictRun.parseExpectationFile(text);
        assert.strictEqual(r.ok, true);
        assert.strictEqual(r.input.runId, undefined);
        assert.strictEqual(r.input.attempt, undefined);
        assert.strictEqual(r.input.shards, undefined);
    });

    await test("parseExpectationFile: invalid JSON never echoes the source text", () => {
        const text = '{"project": "p", "broken';
        const r = StrictRun.parseExpectationFile(text);
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.code, "INVALID_JSON");
        assert.ok(!JSON.stringify(r).includes("broken"));
    });

    await test("parseExpectationFile: malformed shape => MALFORMED", () => {
        const r = StrictRun.parseExpectationFile(JSON.stringify({ project: 1 }));
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.code, "MALFORMED");
    });

    // --- prepare: rule 1, approval only from an issued binding ---
    await test("prepare: rejects a hand-built object literal masquerading as a binding", () => {
        const fake = { ok: true, journeyId: binding.journeyId, digest: binding.digest, contract: binding.contract };
        const r = StrictRun.prepare({ input: goodInput(binding), binding: fake, commit: COMMIT, runId: RUN });
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.code, "UNISSUED_BINDING");
    });

    await test("prepare: operator commit must equal the actual commit", () => {
        const input = goodInput(binding);
        input.commit = "other-commit";
        const r = StrictRun.prepare({ input, binding, commit: COMMIT, runId: RUN });
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.code, "COMMIT_MISMATCH");
    });

    await test("prepare: a mismatched contract digest/revision/assertion is never accepted", () => {
        const input = goodInput(binding);
        input.journeys[0].assertions[0].expected = "9999"; // tampered
        const r = StrictRun.prepare({ input, binding, commit: COMMIT, runId: RUN });
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.code, "ASSERTION_MISMATCH");
    });

    await test("prepare: a forbidden effect not backed by a bound countEquals assertion is rejected", () => {
        const input = goodInput(binding);
        input.forbiddenEffects = [{ id: "not-a-count-assertion" }];
        const r = StrictRun.prepare({ input, binding, commit: COMMIT, runId: RUN });
        assert.strictEqual(r.ok, false);
        assert.strictEqual(r.code, "FORBIDDEN_EFFECT_UNBOUND");
    });

    await test("prepare: good input => runId/attempt 1/shards [1] stamped, approval minted from the binding", () => {
        const r = StrictRun.prepare({ input: goodInput(binding), binding, commit: COMMIT, runId: RUN });
        assert.strictEqual(r.ok, true);
        const { prepared } = r;
        assert.strictEqual(prepared.expectationInput.runId, RUN);
        assert.strictEqual(prepared.expectationInput.attempt, 1);
        assert.deepStrictEqual(prepared.expectationInput.shards, [1]);
        assert.strictEqual(prepared.approval.journeyId, binding.journeyId);
        assert.strictEqual(prepared.approval.commit, COMMIT);
        assert.strictEqual(prepared.approval.proposalRevision, binding.contract.revision);
    });

    // --- decide ---
    function preparedGood() {
        return StrictRun.prepare({ input: goodInput(binding), binding, commit: COMMIT, runId: RUN }).prepared;
    }

    await test("decide: ALLOW when native rows pass and observations match expected", () => {
        const prepared = preparedGood();
        const rows = [rowFor("total-cents", "passed"), rowFor("payment-count", "passed")];
        const observations = { "total-cents": "4200", "payment-count": 0 };
        const r = StrictRun.decide({ prepared, observations, rows, verification: goodLegacyVerification() });
        assert.strictEqual(r.decision, "ALLOW", JSON.stringify(r));
    });

    await test("decide: UI-vs-storage mismatch (observed 4100, expected 4200) => BLOCK", () => {
        const prepared = preparedGood();
        const rows = [rowFor("total-cents", "passed"), rowFor("payment-count", "passed")];
        const observations = { "total-cents": "4100", "payment-count": 0 };
        const r = StrictRun.decide({ prepared, observations, rows, verification: goodLegacyVerification() });
        assert.strictEqual(r.decision, "BLOCK", JSON.stringify(r));
        assert.ok(r.reasons.includes("WRONG_VALUE"));
    });

    await test("decide: a missing observation never lets a native pass stand in for a match => HOLD", () => {
        const prepared = preparedGood();
        const rows = [rowFor("total-cents", "passed"), rowFor("payment-count", "passed")];
        const observations = { "payment-count": 0 }; // total-cents never observed
        const r = StrictRun.decide({ prepared, observations, rows, verification: goodLegacyVerification() });
        assert.strictEqual(r.decision, "HOLD", JSON.stringify(r));
        assert.ok(!r.reasons.includes("WRONG_VALUE"), "a missing observation must never surface as a value mismatch");
    });

    await test("decide: a healed step holds even when everything else would ALLOW", () => {
        const prepared = preparedGood();
        const rows = [rowFor("total-cents", "passed"), rowFor("payment-count", "passed"), { name: "click: #submit", status: "passed", healed: true }];
        const observations = { "total-cents": "4200", "payment-count": 0 };
        const r = StrictRun.decide({ prepared, observations, rows, verification: goodLegacyVerification() });
        assert.strictEqual(r.decision, "HOLD", JSON.stringify(r));
        assert.ok(r.reasons.includes("HEALED_STEP"));
    });

    await test("decide: a quarantined step outside the contract never ends in ALLOW", () => {
        const rows = [rowFor("total-cents", "passed"), rowFor("payment-count", "passed"), { name: "click: #ghost", status: "quarantined" }];
        const observations = { "total-cents": "4200", "payment-count": 0 };
        const r = StrictRun.decide({ prepared: preparedGood(), observations, rows, verification: goodLegacyVerification() });
        assert.strictEqual(r.decision, "HOLD", JSON.stringify(r));
        assert.ok(r.reasons.includes("QUARANTINED_REQUIRED"));
    });
    await test("decide: a skipped step outside the contract never ends in ALLOW", () => {
        const rows = [rowFor("total-cents", "passed"), rowFor("payment-count", "passed"), { name: "click: #ghost", status: "skipped" }];
        const observations = { "total-cents": "4200", "payment-count": 0 };
        const r = StrictRun.decide({ prepared: preparedGood(), observations, rows, verification: goodLegacyVerification() });
        assert.strictEqual(r.decision, "HOLD", JSON.stringify(r));
        assert.ok(r.reasons.includes("INCONCLUSIVE"));
    });
    await test("decide: any other non-passing row status never ends in ALLOW", () => {
        for (const status of ["unavailable", "deduped", "testing", "no-baseline"]) {
            const rows = [rowFor("total-cents", "passed"), rowFor("payment-count", "passed"), { name: "click: #ghost", status }];
            const observations = { "total-cents": "4200", "payment-count": 0 };
            const r = StrictRun.decide({ prepared: preparedGood(), observations, rows, verification: goodLegacyVerification() });
            assert.strictEqual(r.decision, "HOLD", `${status}: ${JSON.stringify(r)}`);
        }
    });
    await test("decide: a mismatched/invalid prepared input is never ALLOW", () => {
        const r = StrictRun.decide({ prepared: { expectationInput: { journeys: [{ assertions: [] }] } }, observations: {}, rows: [], verification: goodLegacyVerification() });
        assert.notStrictEqual(r.decision, "ALLOW", JSON.stringify(r));
    });

    await test("decide: never throws on garbage input; resolves to HOLD INCONCLUSIVE", () => {
        const r = StrictRun.decide(undefined);
        assert.strictEqual(r.decision, "HOLD");
        assert.deepStrictEqual(r.reasons, ["INCONCLUSIVE"]);
    });

    await test("decide: CHANGED_EXPECTATION fires when the file text changed between prepare and decide", () => {
        const prepared = StrictRun.prepare({ input: goodInput(binding), fileText: "original", binding, commit: COMMIT, runId: RUN }).prepared;
        const rows = [rowFor("total-cents", "passed"), rowFor("payment-count", "passed")];
        const observations = { "total-cents": "4200", "payment-count": 0 };
        const r = StrictRun.decide({ prepared, observations, rows, verification: goodLegacyVerification(), fileTextAfter: "tampered" });
        assert.strictEqual(r.decision, "BLOCK", JSON.stringify(r));
        assert.ok(r.reasons.includes("CHANGED_EXPECTATION"));
    });

    console.log(`\n${passed} passed, ${failures} failed`);
    process.exit(failures > 0 ? 1 : 0);
}

main();
