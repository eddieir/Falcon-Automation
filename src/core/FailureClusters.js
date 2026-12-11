"use strict";

/**
 * src/core/FailureClusters.js — deterministic failure clustering (#90).
 *
 * Pure, synchronous, no I/O, no LLM. Groups outcomes that failed for the
 * same underlying cause into a stable, versioned cluster id (`signature`),
 * independent of input order, and attaches rule-based triage notes that
 * only reference evidence ids already present in the input. Never mutates
 * the input, never throws on hostile input, and never pollutes
 * Object.prototype.
 *
 * clusterFailures(summary) -> { schema:"falcon.failure-clusters", version:1,
 *   clusters:[...], unresolved:[{id,reason}], overflow:{clusters,count} }
 */

const crypto = require("crypto");
const OutputSafe = require("./util/OutputSafe");
const { canonicalJson } = require("./parallel/Planning");

const SIGNATURE_VERSION = 1;
const MAX_MESSAGE_RAW = 4000; // bound before any regex work (hostile 1MB input)
const SHAPE_CUT = 200;
const MAX_IDS_PER_CLUSTER = 50;
const MAX_CLUSTERS = 200;

// Ordered deterministic classification rules. First match wins. "unknown" is
// never merged into another class.
const CLASS_RULES = [
    ["locator", /\b(locator|selector|element not found|no element|strict mode violation|waiting for selector)\b/],
    ["network", /\b(econnrefused|enotfound|etimedout|network ?error|fetch failed|getaddrinfo|dns|socket hang ?up|econnreset)\b/],
    ["infrastructure", /\b(enospc|out of memory|\boom\b|browser (has )?crashed|disconnected|target closed|process exited|segfault|worker exited)\b/],
    ["timeout", /\b(timeout|timed out|exceeded.{0,20}ms)\b/],
    ["assertion", /\b(expect|assert|tobe\b|tohave\b|toequal\b|assertion)\b/],
    ["business", /\b(business rule|validation failed|invalid input|domain error)\b/],
];

const TRIAGE_BY_CLASS = {
    locator: "Locator/selector did not resolve; check selector stability and render timing.",
    network: "Network call failed; check connectivity, DNS and mocked endpoints in CI.",
    infrastructure: "Browser or process instability; check resource limits and crash logs.",
    timeout: "Operation exceeded its configured timeout; check slow dependency or wait condition.",
    assertion: "Assertion mismatch; compare expected vs actual values in linked evidence.",
    business: "Business-rule or input validation failure; check domain input data.",
    unknown: "No deterministic rule matched this failure; manual triage required.",
};

function safeString(value) {
    if (typeof value === "string") return value;
    if (value === null || value === undefined) return "";
    try {
        return String(value);
    } catch {
        return "";
    }
}

/** Secret-shaped redaction, applied before structural normalization. */
function redactSecrets(text) {
    return text
        .replace(/\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[A-Z0-9]{16}\b/g, "<aws-key-id>")
        .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, "Bearer <token>")
        .replace(/\b(pass(?:word|wd)?|pwd|secret|api[_-]?key|access[_-]?key|token)(["']?\s*[:=]\s*)(["']?)[^\s"',;&]+/gi, "$1$2$3<redacted>")
        // Any URL query/fragment/matrix-parameter value -- after a literal
        // "?", "&", "#", ";", or the HTML entity "&amp;" (so a chain like
        // "token=...&amp;api_key=..." still has its second value caught,
        // not just truncated at the entity) -- regardless of key name, and
        // even when the key itself is percent-encoded (e.g. "?api%5Fkey=").
        // The value half is data-minimized unconditionally, key/delimiter
        // kept for readability. Bounded character classes only (no nested
        // quantifiers), so this stays linear-time on hostile input.
        .replace(/((?:[?&#;]|&amp;)[A-Za-z0-9_.%-]+=)[^\s"'&;<>]+/g, "$1<redacted>")
        .replace(/-----BEGIN [A-Z ]+-----/g, "<pem>")
        .replace(/:\/\/[^\s@/]+:[^\s@/]+@/g, "://<cred>@")
        // Email addresses: the local part may be any non-ASCII/unicode text
        // (excluding whitespace/quotes/brackets/"@"/"%"), and the "@" may
        // appear literally or percent-encoded ("%40"); \w is case-
        // insensitive already, but matched explicitly without a case flag
        // so an all-caps or Title-Case address is not accidentally skipped.
        // The domain may also be non-ASCII (e.g. an IDN like "例え.jp"); it
        // still requires at least one "label." segment before the final
        // label, so ordinary prose containing a lone "@" with no dotted
        // domain after it (ASCII or not) is not over-matched.
        .replace(/[^\s"'<>@%]+(?:@|%40)(?:[^\s"'<>@.]+\.)+[^\s"'<>@.]+/giu, "<email>")
        .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/g, "<token>");
}

/**
 * Normalize a raw error/stack message into a stable "errorShape": lowercase,
 * variable text (timestamps, uuids, hex, numbers, quoted values, url query,
 * paths) stripped, control chars/ANSI removed, bounded to SHAPE_CUT chars.
 */
function normalizeShape(rawMessage) {
    let text = safeString(rawMessage).slice(0, MAX_MESSAGE_RAW);
    text = OutputSafe.stripControlChars(text);
    text = redactSecrets(text);
    text = text.toLowerCase();
    text = text.replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(\.\d+)?z?/g, "<ts>");
    text = text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>");
    // Strip the whole url query string for shape purposes. Values were
    // already redacted above, so this may consume "<redacted>" placeholders
    // too (intentionally not excluding "<"/">" from the character class,
    // which previously caused the strip to stop right before a placeholder
    // and leave a trailing key/& fragment in the shape).
    text = text.replace(/\?[^\s"']*/g, "");
    text = text.replace(/(?:\/[\w.\-]+){2,}/g, "<path>");
    text = text.replace(/[a-z]:\\[\w.\-\\]+/g, "<path>");
    text = text.replace(/"[^"]{0,500}"/g, "<str>");
    text = text.replace(/'[^']{0,500}'/g, "<str>");
    text = text.replace(/\b[0-9a-f]{6,}\b/g, "<hex>");
    text = text.replace(/\d+/g, "<num>");
    text = text.replace(/\s+/g, " ").trim();
    return text.slice(0, SHAPE_CUT);
}

function classify(rawMessage) {
    const text = OutputSafe.stripControlChars(safeString(rawMessage).slice(0, MAX_MESSAGE_RAW)).toLowerCase();
    for (const [cls, re] of CLASS_RULES) {
        if (re.test(text)) return cls;
    }
    return "unknown";
}

function signatureOf(entry) {
    const payload = {
        v: SIGNATURE_VERSION,
        class: entry.class,
        errorShape: entry.errorShape,
        project: safeString(entry.project).slice(0, 200),
        journey: safeString(entry.journey).slice(0, 200),
        action: safeString(entry.action).slice(0, 200),
    };
    return crypto.createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

function confidenceFor(cls, errorShape) {
    if (cls === "unknown" && errorShape === "") return "unclassified";
    if (errorShape === "") return "class-only";
    return "exact-signature";
}

function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * @param {object} summary falcon.run-summary v1 shaped object (or any object
 *   with an `outcomes` array). Never mutated.
 */
function clusterFailures(summary) {
    const result = { schema: "falcon.failure-clusters", version: 1, clusters: [], unresolved: [] };
    const outcomes = isPlainObject(summary) && Array.isArray(summary.outcomes) ? summary.outcomes : [];

    const knownIds = new Set();
    for (const o of outcomes) {
        if (isPlainObject(o) && typeof o.id === "string" && o.id !== "__proto__") knownIds.add(o.id);
    }

    // Map keyed by signature (sha256 hex) — never attacker-controlled key shape.
    const groups = new Map();

    for (const outcome of outcomes) {
        if (!isPlainObject(outcome)) continue;
        const id = typeof outcome.id === "string" && outcome.id !== "__proto__" ? outcome.id : null;
        if (!id) continue;
        if (outcome.status !== "FAILED") continue;

        const failure = isPlainObject(outcome.failure) ? outcome.failure : null;
        if (!failure) {
            result.unresolved.push({ id, reason: "missing_failure" });
            continue;
        }

        const rawMessage = safeString(failure.message);
        const providedClass = typeof failure.class === "string" ? failure.class : null;
        const cls = providedClass && TRIAGE_BY_CLASS[providedClass] ? providedClass : classify(rawMessage);
        const errorShape = normalizeShape(rawMessage);
        const project = safeString(failure.project || summary.project);
        const journey = safeString(failure.journey);
        const action = safeString(failure.action);
        const signature = signatureOf({ class: cls, errorShape, project, journey, action });

        const evidenceId =
            typeof failure.evidenceId === "string" && knownIds.has(failure.evidenceId) ? failure.evidenceId : null;

        let group = groups.get(signature);
        if (!group) {
            group = { signature, class: cls, errorShape, ids: [], evidenceIds: new Set() };
            groups.set(signature, group);
        }
        group.ids.push(id);
        if (evidenceId) group.evidenceIds.add(evidenceId);
    }

    const built = [...groups.values()].map((g) => {
        const sortedIds = [...g.ids].sort();
        const truncated = sortedIds.length > MAX_IDS_PER_CLUSTER;
        const keptIds = sortedIds.slice(0, MAX_IDS_PER_CLUSTER);
        const evidenceIds = [...g.evidenceIds].sort().slice(0, MAX_IDS_PER_CLUSTER);
        const confidence = confidenceFor(g.class, g.errorShape);
        const triageNote = TRIAGE_BY_CLASS[g.class] || TRIAGE_BY_CLASS.unknown;
        const triage = [
            evidenceIds.length > 0 ? `${triageNote} (evidence: ${evidenceIds.join(",")})` : `${triageNote} (evidence: none)`,
        ];
        return {
            signature: g.signature,
            class: g.class,
            count: g.ids.length,
            ids: keptIds,
            idsTruncated: truncated,
            exemplar: sortedIds[0],
            confidence,
            triage,
            evidenceIds,
        };
    });

    built.sort((a, b) => {
        if (b.count !== a.count) return b.count - a.count;
        return a.signature < b.signature ? -1 : a.signature > b.signature ? 1 : 0;
    });

    result.clusters = built.slice(0, MAX_CLUSTERS);
    const overflowClusters = built.slice(MAX_CLUSTERS);
    if (overflowClusters.length > 0) {
        result.overflow = {
            clusters: overflowClusters.length,
            count: overflowClusters.reduce((sum, c) => sum + c.count, 0),
        };
    }
    return result;
}

module.exports = { clusterFailures, normalizeShape, classify, redactSecrets };
