"use strict";

/**
 * ReleaseManifest.js — M3/C1 trusted journey manifest (WP-79/#79, #95).
 *
 * Pure module: no I/O, no clock. Defines the versioned, opt-in strict
 * evidence contract that `ReleaseDecision.js` evaluates. Never touches the
 * legacy `Verification.js` aggregation; a caller that never builds an
 * expectation never pays for any of this.
 *
 * `buildExpectation` captures what a release is SUPPOSED to prove: identity
 * (project/environment/commit/runId/attempt), the shard set, the journeys
 * and their mandatory/optional assertions (each journey bound to the shard
 * it ran on), and the forbidden effects that must be observed at zero. Its
 * `expectationDigest` is a sha256 of the canonical JSON of that structure,
 * so a later mismatch between what was approved and what is being judged is
 * detectable (see ReleaseDecision CHANGED_EXPECTATION).
 *
 * `buildRecord`/`validateRecord` define the untrusted evidence shape a test
 * run reports. `ingest` matches evidence against an expectation, rejecting
 * anything malformed, unknown, or identity-mismatched rather than silently
 * dropping it — the caller (ReleaseDecision) decides what an unresolved
 * rejection means (never a silent ALLOW).
 */

const { canonicalJson, sha256 } = require("../parallel/Schemas");

const SCHEMA = "falcon.release-manifest";
const VERSION = 1;

const MAX_RECORDS = 2000;
const MAX_RECORD_BYTES = 1024 * 1024; // 1 MiB
const MAX_RECORD_DEPTH = 4;

const TOKEN_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const STATUSES = Object.freeze(["pass", "fail", "observed"]);

const REJECT = Object.freeze({
    BAD_REPORT_IDENTITY: "BAD_REPORT_IDENTITY",
    UNKNOWN_EVIDENCE: "UNKNOWN_EVIDENCE",
    MALFORMED: "MALFORMED",
    UNSUPPORTED_VERSION: "UNSUPPORTED_VERSION",
    TOO_LARGE: "TOO_LARGE",
    TOO_MANY: "TOO_MANY",
});

function isPlainObject(v) {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isToken(v) {
    return typeof v === "string" && TOKEN_RE.test(v);
}

// Safe integer, never NaN/-0/float.
function isSafeInt(v) {
    return typeof v === "number" && Number.isInteger(v) && Number.isSafeInteger(v) && !Object.is(v, -0);
}

function isPositiveInt(v) {
    return isSafeInt(v) && v > 0;
}

/** Reject any payload carrying __proto__/constructor as an own or literal key, at any depth up to MAX_RECORD_DEPTH; beyond that depth is itself rejected by the caller via depth count. */
function hasForbiddenKey(v, depth = 0) {
    if (depth > MAX_RECORD_DEPTH) return true;
    if (Array.isArray(v)) return v.some((x) => hasForbiddenKey(x, depth + 1));
    if (isPlainObject(v)) {
        for (const k of Object.keys(v)) {
            if (k === "__proto__" || k === "constructor" || k === "prototype") return true;
            if (hasForbiddenKey(v[k], depth + 1)) return true;
        }
        return false;
    }
    return false;
}

function depthOf(v, depth = 0) {
    if (depth > MAX_RECORD_DEPTH + 1) return depth;
    if (Array.isArray(v)) return v.length ? Math.max(...v.map((x) => depthOf(x, depth + 1))) : depth;
    if (isPlainObject(v)) {
        const ks = Object.keys(v);
        return ks.length ? Math.max(...ks.map((k) => depthOf(v[k], depth + 1))) : depth;
    }
    return depth;
}

function byteSize(obj) {
    try {
        return Buffer.byteLength(JSON.stringify(obj), "utf8");
    } catch {
        return Infinity;
    }
}

function deepFreeze(v) {
    if (Array.isArray(v)) {
        v.forEach(deepFreeze);
        return Object.freeze(v);
    }
    if (isPlainObject(v)) {
        for (const k of Object.keys(v)) deepFreeze(v[k]);
        return Object.freeze(v);
    }
    return v;
}

/**
 * Build a frozen expectation from caller-supplied input. Returns
 * { ok: true, expectation } or { ok: false, code } — never throws.
 */
function buildExpectation(input) {
    try {
        if (!isPlainObject(input)) return { ok: false, code: "MALFORMED" };
        const { project, environment, commit, runId, attempt, shards, journeys, forbiddenEffects } = input;
        if (!isToken(project) || !isToken(environment) || !isToken(commit) || !isToken(runId)) {
            return { ok: false, code: "MALFORMED" };
        }
        if (!isPositiveInt(attempt)) return { ok: false, code: "MALFORMED" };
        if (!Array.isArray(shards) || shards.length === 0 || !shards.every(isPositiveInt)) {
            return { ok: false, code: "MALFORMED" };
        }
        const shardSet = new Set(shards);
        if (shardSet.size !== shards.length) return { ok: false, code: "MALFORMED" };

        if (!Array.isArray(journeys)) return { ok: false, code: "MALFORMED" };
        const normJourneys = [];
        const seenJourneyIds = new Set();
        for (const j of journeys) {
            if (!isPlainObject(j)) return { ok: false, code: "MALFORMED" };
            const { journeyId, role, contract, proposalRevision, shard, assertions } = j;
            if (!isToken(journeyId) || !isToken(role) || !isToken(contract)) return { ok: false, code: "MALFORMED" };
            if (seenJourneyIds.has(journeyId)) return { ok: false, code: "MALFORMED" };
            seenJourneyIds.add(journeyId);
            if (!isPositiveInt(proposalRevision)) return { ok: false, code: "MALFORMED" };
            if (!isPositiveInt(shard) || !shardSet.has(shard)) return { ok: false, code: "MALFORMED" };
            if (!Array.isArray(assertions) || assertions.length === 0) return { ok: false, code: "MALFORMED" };
            const normAssertions = [];
            const seenAssertionIds = new Set();
            for (const a of assertions) {
                if (!isPlainObject(a)) return { ok: false, code: "MALFORMED" };
                const { id, mandatory, expected } = a;
                if (!isToken(id)) return { ok: false, code: "MALFORMED" };
                if (seenAssertionIds.has(id)) return { ok: false, code: "MALFORMED" };
                seenAssertionIds.add(id);
                if (typeof mandatory !== "boolean") return { ok: false, code: "MALFORMED" };
                if (!(isSafeInt(expected) || isToken(expected))) return { ok: false, code: "MALFORMED" };
                normAssertions.push({ id, mandatory, expected });
            }
            normJourneys.push({ journeyId, role, contract, proposalRevision, shard, assertions: normAssertions });
        }

        const normEffects = [];
        const effectsInput = forbiddenEffects === undefined ? [] : forbiddenEffects;
        if (!Array.isArray(effectsInput)) return { ok: false, code: "MALFORMED" };
        const seenEffectIds = new Set();
        for (const e of effectsInput) {
            if (!isPlainObject(e) || !isToken(e.id)) return { ok: false, code: "MALFORMED" };
            if (seenEffectIds.has(e.id)) return { ok: false, code: "MALFORMED" };
            seenEffectIds.add(e.id);
            normEffects.push({ id: e.id });
        }

        const body = {
            schema: SCHEMA,
            version: VERSION,
            project,
            environment,
            commit,
            runId,
            attempt,
            shards: shards.slice().sort((a, b) => a - b),
            journeys: normJourneys,
            forbiddenEffects: normEffects,
        };
        const expectationDigest = "sha256:" + sha256(canonicalJson(body));
        const expectation = deepFreeze({ ...body, expectationDigest });
        return { ok: true, expectation };
    } catch {
        return { ok: false, code: "MALFORMED" };
    }
}

/**
 * Validate (never mutate) a candidate evidence record. Two kinds:
 *  - "assertion": identity + assertion + contract/proposalRevision + status pass|fail, optional `observed`.
 *  - "forbidden_effect": identity + effect id + `observed` (a non-negative safe integer count).
 * Returns { ok: true, record } or { ok: false, code }. Never throws.
 */
function validateRecord(record) {
    try {
        if (!isPlainObject(record)) return { ok: false, code: REJECT.MALFORMED };
        if (depthOf(record) > MAX_RECORD_DEPTH) return { ok: false, code: REJECT.MALFORMED };
        if (hasForbiddenKey(record)) return { ok: false, code: REJECT.MALFORMED };
        if (byteSize(record) > MAX_RECORD_BYTES) return { ok: false, code: REJECT.TOO_LARGE };

        const { kind } = record;
        if (kind !== "assertion" && kind !== "forbidden_effect") return { ok: false, code: REJECT.MALFORMED };
        if (record.v !== VERSION) return { ok: false, code: REJECT.UNSUPPORTED_VERSION };

        const identityKeys = ["project", "environment", "commit", "runId"];
        for (const k of identityKeys) {
            if (!isToken(record[k])) return { ok: false, code: REJECT.MALFORMED };
        }
        if (!isPositiveInt(record.attempt)) return { ok: false, code: REJECT.MALFORMED };
        if (!isPositiveInt(record.shard)) return { ok: false, code: REJECT.MALFORMED };

        if (kind === "assertion") {
            const allowed = ["v", "kind", "project", "environment", "commit", "runId", "attempt", "shard", "role", "journey", "assertion", "contract", "proposalRevision", "status", "observed"];
            for (const k of Object.keys(record)) if (!allowed.includes(k)) return { ok: false, code: REJECT.MALFORMED };
            if (!isToken(record.role) || !isToken(record.journey) || !isToken(record.assertion) || !isToken(record.contract)) {
                return { ok: false, code: REJECT.MALFORMED };
            }
            if (!isPositiveInt(record.proposalRevision)) return { ok: false, code: REJECT.MALFORMED };
            if (!STATUSES.includes(record.status) || record.status === "observed") return { ok: false, code: REJECT.UNKNOWN_EVIDENCE };
            if (Object.prototype.hasOwnProperty.call(record, "observed")) {
                const o = record.observed;
                if (!(isSafeInt(o) || isToken(o))) return { ok: false, code: REJECT.MALFORMED };
            }
            return { ok: true, record: { ...record } };
        }

        // forbidden_effect
        const allowed = ["v", "kind", "project", "environment", "commit", "runId", "attempt", "shard", "effect", "observed"];
        for (const k of Object.keys(record)) if (!allowed.includes(k)) return { ok: false, code: REJECT.MALFORMED };
        if (!isToken(record.effect)) return { ok: false, code: REJECT.MALFORMED };
        if (!isSafeInt(record.observed) || record.observed < 0) return { ok: false, code: REJECT.MALFORMED };
        return { ok: true, record: { ...record } };
    } catch {
        return { ok: false, code: REJECT.MALFORMED };
    }
}

function identityMatches(record, expectation) {
    return record.project === expectation.project
        && record.environment === expectation.environment
        && record.commit === expectation.commit
        && record.runId === expectation.runId
        && record.attempt === expectation.attempt;
}

function identityKeyOf(record) {
    if (record.kind === "assertion") {
        return ["assertion", record.project, record.environment, record.commit, record.runId, record.attempt, record.shard, record.role, record.journey, record.assertion].join("\u0001");
    }
    return ["forbidden_effect", record.project, record.environment, record.commit, record.runId, record.attempt, record.shard, record.effect].join("\u0001");
}

function buildRecord(input) {
    return validateRecord(input);
}

/**
 * Ingest candidate records against a trusted expectation. Never throws, never
 * silently drops a record: every input index ends up accepted, rejected, or
 * folded into a conflict. Identical duplicates (same identity key, same
 * content) are idempotent; same identity key with different content is a
 * conflict and neither copy is accepted.
 */
function ingest(expectation, records) {
    const accepted = [];
    const rejected = [];
    const conflicts = [];
    const byKey = new Map(); // key -> { record, index, acceptedPos }
    const conflictedKeys = new Set();

    let list;
    try {
        list = Array.isArray(records) ? records : [];
    } catch {
        list = [];
    }

    const expectationOk = isPlainObject(expectation)
        && expectation.schema === SCHEMA
        && expectation.version === VERSION
        && Array.isArray(expectation.shards)
        && Array.isArray(expectation.journeys)
        && Array.isArray(expectation.forbiddenEffects);

    const length = (() => {
        try { return list.length; } catch { return 0; }
    })();

    if (length > MAX_RECORDS) {
        const over = [];
        for (let i = 0; i < length; i++) over.push({ code: REJECT.TOO_MANY, index: i });
        return { accepted: [], rejected: over, conflicts: [] };
    }

    for (let index = 0; index < length; index++) {
        try {
            // A hole in a sparse array is never silently skipped: it is
            // rejected like any other malformed record.
            if (!(index in list)) {
                rejected.push({ code: REJECT.MALFORMED, index });
                continue;
            }
            const raw = list[index];
            const v = validateRecord(raw);
            if (!v.ok) {
                rejected.push({ code: v.code, index });
                continue;
            }
            const record = v.record;

            if (!expectationOk) {
                rejected.push({ code: REJECT.UNSUPPORTED_VERSION, index });
                continue;
            }
            if (!identityMatches(record, expectation)) {
                rejected.push({ code: REJECT.BAD_REPORT_IDENTITY, index });
                continue;
            }
            if (!expectation.shards.includes(record.shard)) {
                rejected.push({ code: REJECT.BAD_REPORT_IDENTITY, index });
                continue;
            }
            if (record.kind === "assertion") {
                const journey = expectation.journeys.find((j) => j && j.journeyId === record.journey);
                if (!journey || journey.shard !== record.shard || journey.role !== record.role || journey.contract !== record.contract || journey.proposalRevision !== record.proposalRevision) {
                    rejected.push({ code: REJECT.UNKNOWN_EVIDENCE, index });
                    continue;
                }
                const assertion = (journey.assertions || []).find((a) => a && a.id === record.assertion);
                if (!assertion) {
                    rejected.push({ code: REJECT.UNKNOWN_EVIDENCE, index });
                    continue;
                }
            } else {
                const known = expectation.forbiddenEffects.some((e) => e && e.id === record.effect);
                if (!known) {
                    rejected.push({ code: REJECT.UNKNOWN_EVIDENCE, index });
                    continue;
                }
            }

            const key = identityKeyOf(record);
            if (conflictedKeys.has(key)) {
                conflicts.push({ key, indices: [index] });
                continue;
            }
            const prior = byKey.get(key);
            if (!prior) {
                const pos = accepted.length;
                accepted.push(record);
                byKey.set(key, { record, index, pos });
                continue;
            }
            if (canonicalJson(prior.record) === canonicalJson(record)) {
                // Idempotent duplicate: already accepted, nothing more to do.
                continue;
            }
            // Content conflict for a previously-accepted identity: neither
            // copy is trusted — remove the earlier acceptance too, never
            // half-accept.
            accepted.splice(prior.pos, 1);
            for (const v2 of byKey.values()) if (v2.pos > prior.pos) v2.pos -= 1;
            byKey.delete(key);
            conflictedKeys.add(key);
            conflicts.push({ key, indices: [prior.index, index] });
        } catch {
            rejected.push({ code: REJECT.MALFORMED, index });
        }
    }

    return { accepted, rejected, conflicts };
}

module.exports = {
    SCHEMA,
    VERSION,
    MAX_RECORDS,
    MAX_RECORD_BYTES,
    MAX_RECORD_DEPTH,
    REJECT,
    buildExpectation,
    buildRecord,
    validateRecord,
    ingest,
};
