"use strict";

/**
 * ObservedToken.js — shared representability rule for the opt-in observed
 * side channel (StrictRun/W5a). An observed value is only ever handed to a
 * caller's `onObserved` when it is a safe integer or a token matching
 * `^[A-Za-z0-9._:-]{1,128}$` (the same shape ReleaseManifest.js requires for
 * `expected`). A raw string that is not already token-shaped (e.g. free
 * page text) is hashed to a sha256 hex digest — which is itself a valid
 * token — via `hashText`, so a contract author who needs to pin free text
 * writes `expected` as the sha256 hex of that same normalized text. This is
 * the ONE place that hashing happens; any other code comparing text-shaped
 * observed/expected values must call this helper rather than inventing its
 * own normalization, or the two sides will never match.
 */

const crypto = require("crypto");

const TOKEN_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function isSafeInt(v) {
    return typeof v === "number" && Number.isInteger(v) && Number.isSafeInteger(v) && !Object.is(v, -0);
}

function isToken(v) {
    return typeof v === "string" && TOKEN_RE.test(v);
}

function hashText(text) {
    return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}

/**
 * Returns a representable observed value (number or token string), or
 * `undefined` when the raw value cannot be represented under the rule
 * above. Never throws.
 */
function toObservedValue(raw) {
    try {
        if (raw === null) return "null";
        if (isSafeInt(raw)) return raw;
        if (typeof raw === "boolean") return raw ? "true" : "false";
        if (isToken(raw)) return raw;
        if (typeof raw === "string") return hashText(raw);
        return undefined;
    } catch {
        return undefined;
    }
}

/** Heading text as `textEquals` compares it. */
function normalizeText(text) {
    if (typeof text !== "string") return "";
    return text.normalize("NFC").replace(/\s+/g, " ").trim();
}

const PERMISSION_CHECKS = ["visible", "enabled", "disabled", "absent"];

/** The token an approved `expected` must be matched against, per check type. */
function expectedToken(check, expected) {
    // Permission checks carry no `expected`: the claim is that the condition holds.
    if (PERMISSION_CHECKS.includes(check)) return "true";
    if (check === "moneyEquals" && expected) return `${expected.currency}:${expected.minor}`;
    if (check === "textEquals") return toObservedValue(normalizeText(expected));
    return toObservedValue(expected);
}

module.exports = { TOKEN_RE, isSafeInt, isToken, hashText, toObservedValue, expectedToken, normalizeText };
