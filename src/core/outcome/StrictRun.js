"use strict";

/**
 * StrictRun.js — M3/C3 strict-run orchestration (W5a). Pure apart from
 * reading exactly what it is given: no I/O, no clock reads other than the
 * `now` a caller supplies to `decide`. Glues ExecutionBinding (the one
 * proven-approved contract for this process), ReleaseManifest/ReleaseDecision
 * (the evidence contract and verdict), and the opt-in observed side channel
 * (TestRunner's `onObserved`, see ObservedToken.js) into the three calls a
 * CLI caller needs: `parseExpectationFile`, `prepare`, `decide`.
 *
 * Security rules this module enforces:
 *  1. Approval is minted ONLY from an issued ExecutionBinding (never from
 *     caller-supplied approval data) — see `prepare`'s synthesized
 *     `approval` entry.
 *  2. `observed` is never copied from `expected`: `decide` only ever reads
 *     it from the caller-supplied `observations` side channel, keyed by
 *     assertion id, and only when representable (ObservedToken rules).
 *  7. No raw `error.message` ever reaches a strict reason; every failure
 *     path returns one of the fixed codes below, and the catch-all in
 *     `decide` always resolves to `{ decision: "HOLD", reasons:
 *     ["INCONCLUSIVE"], expectationDigest: null, runId: null }`.
 */

const ExecutionBinding = require("./ExecutionBinding");
const RM = require("./ReleaseManifest");
const RD = require("./ReleaseDecision");
const { isDeepStrictEqual } = require("node:util");
const { isSafeInt, isToken, expectedToken } = require("./ObservedToken");

const MAX_FILE_BYTES = 256 * 1024;

const PREPARE_CODES = Object.freeze({
    MALFORMED: "MALFORMED",
    TOO_LARGE: "TOO_LARGE",
    INVALID_JSON: "INVALID_JSON",
    UNISSUED_BINDING: "UNISSUED_BINDING",
    COMMIT_MISMATCH: "COMMIT_MISMATCH",
    JOURNEY_MISMATCH: "JOURNEY_MISMATCH",
    CONTRACT_MISMATCH: "CONTRACT_MISMATCH",
    ASSERTION_MISMATCH: "ASSERTION_MISMATCH",
    FORBIDDEN_EFFECT_UNBOUND: "FORBIDDEN_EFFECT_UNBOUND",
    INTERNAL: "INTERNAL",
});

function isPlainObject(v) {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Parses an operator-authored expectation file's text into the fields
 * `prepare` needs, WITHOUT `runId`/`attempt`/`shards` (prepare adds those
 * from the actual run, never from the file). Never throws, never echoes
 * file content: `JSON.parse` error messages can quote the source text, so
 * they are discarded in favour of a fixed code.
 *
 * @param {string} text
 * @returns {{ok:true, input:object}|{ok:false, code:string}}
 */
function parseExpectationFile(text) {
    try {
        if (typeof text !== "string") return { ok: false, code: PREPARE_CODES.MALFORMED };
        if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) return { ok: false, code: PREPARE_CODES.TOO_LARGE };

        let parsed;
        try {
            parsed = JSON.parse(text);
        } catch {
            return { ok: false, code: PREPARE_CODES.INVALID_JSON };
        }
        if (!isPlainObject(parsed)) return { ok: false, code: PREPARE_CODES.MALFORMED };

        const { project, environment, commit, journeys, forbiddenEffects } = parsed;
        if (typeof project !== "string" || typeof environment !== "string" || typeof commit !== "string") {
            return { ok: false, code: PREPARE_CODES.MALFORMED };
        }
        if (!Array.isArray(journeys) || journeys.length !== 1) return { ok: false, code: PREPARE_CODES.MALFORMED };
        const journey = journeys[0];
        if (!isPlainObject(journey)) return { ok: false, code: PREPARE_CODES.MALFORMED };
        if (typeof journey.journeyId !== "string" || typeof journey.role !== "string"
            || typeof journey.contract !== "string" || !Number.isInteger(journey.proposalRevision)) {
            return { ok: false, code: PREPARE_CODES.MALFORMED };
        }
        if (!Array.isArray(journey.assertions)) return { ok: false, code: PREPARE_CODES.MALFORMED };
        for (const a of journey.assertions) {
            if (!isPlainObject(a) || typeof a.id !== "string" || typeof a.mandatory !== "boolean") {
                return { ok: false, code: PREPARE_CODES.MALFORMED };
            }
        }
        if (forbiddenEffects !== undefined) {
            if (!Array.isArray(forbiddenEffects)) return { ok: false, code: PREPARE_CODES.MALFORMED };
            for (const e of forbiddenEffects) {
                if (!isPlainObject(e) || typeof e.id !== "string") return { ok: false, code: PREPARE_CODES.MALFORMED };
            }
        }

        return { ok: true, input: { project, environment, commit, journeys: [journey], forbiddenEffects: forbiddenEffects || [] } };
    } catch {
        return { ok: false, code: PREPARE_CODES.MALFORMED };
    }
}

/**
 * Builds the stamped, single-journey expectation for one strict run, and the
 * one approval entry that may back it — minted only from the issued
 * `binding`, never from `input`.
 *
 * @param {{input:object, fileText?:string, binding:object, commit:string, runId:string}} args
 *   `fileText` (optional) is the raw expectation-file text, captured here so
 *   `decide` can later detect a changed file via `fileTextAfter`.
 * @returns {{ok:true, prepared:object}|{ok:false, code:string}}
 */
function prepare({ input, fileText, binding, commit, runId } = {}) {
    try {
        if (!ExecutionBinding.isIssued(binding)) return { ok: false, code: PREPARE_CODES.UNISSUED_BINDING };
        if (!isPlainObject(input)) return { ok: false, code: PREPARE_CODES.MALFORMED };
        if (typeof commit !== "string" || commit.length === 0) return { ok: false, code: PREPARE_CODES.MALFORMED };
        if (typeof runId !== "string" || runId.length === 0) return { ok: false, code: PREPARE_CODES.MALFORMED };

        const { project, environment, commit: inputCommit, journeys, forbiddenEffects } = input;
        if (inputCommit !== commit) return { ok: false, code: PREPARE_CODES.COMMIT_MISMATCH };
        if (!Array.isArray(journeys) || journeys.length !== 1) return { ok: false, code: PREPARE_CODES.JOURNEY_MISMATCH };
        const journey = journeys[0];
        if (!isPlainObject(journey) || journey.journeyId !== binding.journeyId) {
            return { ok: false, code: PREPARE_CODES.JOURNEY_MISMATCH };
        }
        if (journey.contract !== binding.digest || journey.proposalRevision !== binding.contract.revision) {
            return { ok: false, code: PREPARE_CODES.CONTRACT_MISMATCH };
        }

        const bound = Array.isArray(binding.contract.assertions) ? binding.contract.assertions : [];
        const given = Array.isArray(journey.assertions) ? journey.assertions : null;
        if (!given || given.length !== bound.length) return { ok: false, code: PREPARE_CODES.ASSERTION_MISMATCH };
        const givenById = new Map(given.map((a) => [a && a.id, a]));
        for (const a of bound) {
            const g = givenById.get(a.id);
            if (!g || !isDeepStrictEqual(g.expected, a.expected) || g.mandatory !== a.required) {
                return { ok: false, code: PREPARE_CODES.ASSERTION_MISMATCH };
            }
        }

        // Forbidden effects are never independently defined: each one must
        // name a bound `countEquals` assertion id, so a declared forbidden
        // effect is always backed by a real, approved observer.
        const countAssertionIds = new Set(bound.filter((a) => a.check === "countEquals" || a.check === "backendCountEquals").map((a) => a.id));
        const effectsInput = Array.isArray(forbiddenEffects) ? forbiddenEffects : [];
        for (const e of effectsInput) {
            if (!isPlainObject(e) || typeof e.id !== "string" || !countAssertionIds.has(e.id)) {
                return { ok: false, code: PREPARE_CODES.FORBIDDEN_EFFECT_UNBOUND };
            }
        }

        const expectationInput = {
            project,
            environment,
            commit,
            runId,
            attempt: 1,
            shards: [1],
            journeys: [{
                journeyId: journey.journeyId,
                role: journey.role,
                contract: journey.contract,
                proposalRevision: journey.proposalRevision,
                shard: 1,
                // From the contract, checked equal to the file above: the token depends on the check type.
                assertions: bound.map((a) => ({ id: a.id, mandatory: a.required, expected: expectedToken(a.check, a.expected) })),
            }],
            forbiddenEffects: effectsInput.map((e) => ({ id: e.id })),
        };
        const built = RM.buildExpectation(expectationInput);
        if (!built.ok) return { ok: false, code: PREPARE_CODES.MALFORMED };

        // Rule 1: the ONLY approval this module ever trusts is one it mints
        // itself, from the issued binding's own digest/revision — never from
        // operator input. `issuedAt: 0` is a floor sentinel (always <= any
        // real `now`), since the binding already proved approval at bind
        // time; there is no separate approval timestamp to carry forward.
        const approval = Object.freeze({
            journeyId: journey.journeyId,
            expectationDigest: built.expectation.expectationDigest,
            commit,
            runId,
            proposalRevision: journey.proposalRevision,
            issuedAt: 0,
        });

        return {
            ok: true,
            prepared: Object.freeze({
                expectationInput: Object.freeze(expectationInput),
                stampDigest: built.expectation.expectationDigest,
                approval,
                journeyId: journey.journeyId,
                role: journey.role,
                contract: journey.contract,
                proposalRevision: journey.proposalRevision,
                commit,
                runId,
                project,
                environment,
                assertionIds: Object.freeze(bound.map((a) => a.id)),
                countAssertionIds: Object.freeze([...countAssertionIds]),
                fileText: typeof fileText === "string" ? fileText : null,
            }),
        };
    } catch {
        return { ok: false, code: PREPARE_CODES.INTERNAL };
    }
}

function findNativeStatus(rows, assertionId) {
    const list = Array.isArray(rows) ? rows : [];
    for (const row of list) {
        if (isPlainObject(row) && isPlainObject(row.assertion) && row.assertion.id === assertionId) {
            if (row.status === "passed") return "pass";
            if (row.status === "failed") return "fail";
            return null; // unavailable/skipped/quarantined/unknown: no usable native row
        }
    }
    return null;
}

function observedFor(observations, id) {
    let v;
    if (observations instanceof Map) v = observations.get(id);
    else if (isPlainObject(observations)) v = observations[id];
    else return undefined;
    if (isSafeInt(v) || isToken(v)) return v;
    return undefined;
}

function holdInconclusive() {
    return Object.freeze({ decision: "HOLD", reasons: Object.freeze(["INCONCLUSIVE"]), expectationDigest: null, runId: null });
}

/**
 * Builds in-memory records + legacy result from `prepared`, `observations`
 * (the opt-in side channel, keyed by assertion id) and `rows` (the run's own
 * result rows, used ONLY for each assertion's native pass/fail status and to
 * detect a healed step — never for `observed`), then returns
 * `ReleaseDecision.evaluate`'s verdict. Never throws.
 *
 * @param {object} args
 * @param {object} args.prepared - from `prepare`.
 * @param {Map<string,*>|object} [args.observations] - assertionId/effectId -> observed value.
 * @param {Array<object>} args.rows - the run's result rows (e.g. TestRunner.results).
 * @param {object} args.verification - the legacy verification aggregate for this run/commit.
 * @param {string} [args.fileTextAfter] - the expectation file's text, re-read at decide time.
 * @returns {{decision:"BLOCK"|"HOLD"|"ALLOW", reasons:string[], expectationDigest:string|null, runId:string|null}}
 */
function decide({ prepared, observations, rows, verification, result: nativeResult, treeChanged, fileTextAfter } = {}) {
    try {
        if (!isPlainObject(prepared) || !isPlainObject(prepared.expectationInput)) return holdInconclusive();
        const journey = prepared.expectationInput.journeys[0];
        const rowList = Array.isArray(rows) ? rows : [];

        const records = [];
        for (const a of journey.assertions) {
            const status = findNativeStatus(rowList, a.id);
            if (status === null) continue; // no usable native row
            // Rule 2: `observed` is read ONLY from the side channel, never
            // copied from `a.expected`. A strict record is built ONLY when an
            // observation actually exists: a native "passed" row with no
            // observation must never be treated as proof the value matched —
            // omitting the record instead leaves ReleaseDecision with no
            // record for this cell, which HOLDs (INCOMPLETE_EVIDENCE) rather
            // than silently trusting (or silently failing) the native row.
            const obs = observedFor(observations, a.id);
            if (obs === undefined) continue;
            records.push({
                v: 1,
                kind: "assertion",
                project: prepared.project,
                environment: prepared.environment,
                commit: prepared.commit,
                runId: prepared.runId,
                attempt: 1,
                shard: 1,
                role: prepared.role,
                journey: prepared.journeyId,
                assertion: a.id,
                contract: prepared.contract,
                proposalRevision: prepared.proposalRevision,
                status,
                observed: obs,
            });
        }

        // A forbidden-effect record is only ever built from an actually
        // observed count — no observation, no record (ReleaseDecision then
        // HOLDs with INCOMPLETE_EVIDENCE rather than assuming zero).
        for (const eff of prepared.expectationInput.forbiddenEffects) {
            const obs = observedFor(observations, eff.id);
            if (!isSafeInt(obs) || obs < 0) continue;
            records.push({
                v: 1,
                kind: "forbidden_effect",
                project: prepared.project,
                environment: prepared.environment,
                commit: prepared.commit,
                runId: prepared.runId,
                attempt: 1,
                shard: 1,
                effect: eff.id,
                observed: obs,
            });
        }

        // Steps that did not really pass must not ride along with proven assertions,
        // even when they are outside the contract and the run still reports PASSED.
        const downgrades = [];
        const has = (test) => rowList.some((r) => isPlainObject(r) && test(r));
        if (has((r) => r.healed === true)) downgrades.push("HEALED_STEP");
        if (has((r) => r.status === "quarantined")) downgrades.push("QUARANTINED_REQUIRED");
        // skipped, unavailable and the visual-only statuses prove nothing either.
        if (has((r) => !["passed", "failed", "quarantined", undefined].includes(r.status))) downgrades.push("INCONCLUSIVE");

        const fileChanged = typeof prepared.fileText === "string"
            && typeof fileTextAfter === "string"
            && fileTextAfter !== prepared.fileText;
        const expectationStamp = fileChanged ? null : prepared.stampDigest;

        const legacy = { runId: prepared.runId, commit: prepared.commit, verification, result: nativeResult };

        const result = RD.evaluate({
            expectation: prepared.expectationInput,
            records,
            expectationStamp,
            legacy,
            approvals: [prepared.approval],
            now: Date.now(),
        });

        if (treeChanged) downgrades.push("CHANGED_WORKING_TREE");

        if (downgrades.length === 0) return result;
        const reasons = new Set([...result.reasons, ...downgrades]);
        const decision = result.decision === "ALLOW" ? "HOLD" : result.decision;
        return Object.freeze({ ...result, decision, reasons: Object.freeze([...reasons].sort()) });
    } catch {
        return holdInconclusive();
    }
}

module.exports = { parseExpectationFile, prepare, decide, PREPARE_CODES };
