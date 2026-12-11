"use strict";

/**
 * src/core/history/AuditExport.js — versioned, signed audit export (#93, D7-D11).
 *
 * Export shape `falcon.audit-export` v1:
 *   { manifest:{schema,version,project,createdAt,files:[{name,sha256,bytes}],manifestDigest},
 *     records:[...allowlisted, sanitized...],
 *     signature:{alg,keyId,value} | null }
 *
 * Signing uses only Node's built-in `crypto` (Ed25519 or HMAC-SHA256) with an
 * explicitly provisioned key file. No key material is ever embedded in the
 * export, logged, or returned to a caller — only a one-way fingerprint
 * (`keyId`, a sha256 hash of the key bytes) travels alongside the signature.
 * A plain digest alone is never called a "signature"; `manifestDigest` is
 * documented and labelled as a digest, independent of the `signature` block
 * which alone carries an authentication claim.
 *
 * verifyExport() rejects: tampered records/manifest, truncated/malformed
 * export, unknown schema version, and a missing or wrong key. An export with
 * no `signature` block at all (legacy/pre-#93 history) is reported as
 * `unauthenticated-legacy`, never silently treated as verified.
 *
 * Key rotation: there is no stored "current key" state in this module — the
 * caller supplies whichever key file is appropriate for the operation.
 * Rotating a key means: generate a new key file, start passing it as
 * `keyFile` to `createExport` for new exports (which embeds the *new* key's
 * `keyId`, never the key bytes), and keep the old key file available for as
 * long as old exports must remain verifiable. `verifyExport` always derives
 * the algorithm from the key file it is given and compares the resulting
 * fingerprint against the export's stored `keyId` (`KEY_MISMATCH` on any
 * mismatch) — so an old export only ever verifies against its own old key,
 * a new export only verifies against its new key, and presenting a
 * retired/wrong key to either is rejected rather than silently accepted.
 * See tests/unit/AuditExport.check.js ("D15: key rotation") for the
 * behavior proven with disposable, generated-in-tmpdir test keys.
 */

const fs = require("fs");
const crypto = require("crypto");
const { canonicalJson } = require("../parallel/Planning");

const SCHEMA = "falcon.audit-export";
const VERSION = 1;
const ALLOWED_RECORD_FIELDS = ["id", "timestamp", "project", "commit", "runId", "result"];
const ALLOWED_SUMMARY_FIELDS = ["total", "passed", "failed", "skipped", "quarantined", "deduped", "unavailable"];
const SUPPORTED_ALGS = new Set(["hmac-sha256", "ed25519"]);
const MAX_RECORD_STRING = 300;

function isPlainObject(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
}

function sanitizeString(value) {
    if (typeof value !== "string") return undefined;
    let text = value.slice(0, MAX_RECORD_STRING);
    // Remove C0/C1 control chars and ANSI without pulling in a render-boundary
    // module here; audit fields are short identifiers/timestamps/results, not
    // free text, so a conservative character allowlist is both simpler and
    // stricter than the terminal-escape scanner used elsewhere.
    // eslint-disable-next-line no-control-regex
    text = text.replace(/[\x00-\x1f\x7f]/g, "");
    // Redact anything secret/PII-shaped that should never have been in these
    // fields in the first place (defence in depth for D11 canaries).
    text = text
        .replace(/\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[A-Z0-9]{16}\b/g, "<aws-key-id>")
        .replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, "Bearer <token>")
        .replace(/\b(pass(?:word|wd)?|pwd|secret|api[_-]?key|access[_-]?key|token)(["']?\s*[:=]\s*)(["']?)[^\s"',;&]+/gi, "$1$2$3<redacted>")
        .replace(/-----BEGIN [A-Z ]+-----/g, "<pem>")
        .replace(/:\/\/[^\s@/]+:[^\s@/]+@/g, "://<cred>@")
        .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/gi, "<email>")
        .replace(/\?[^\s"'<>]*/g, "")
        .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/g, "<token>");
    return text;
}

/** Keep only allowlisted, sanitized fields from one raw record. */
function sanitizeRecord(record) {
    if (!isPlainObject(record)) return null;
    const out = {};
    for (const key of ALLOWED_RECORD_FIELDS) {
        if (key === "__proto__") continue;
        const value = record[key];
        if (value === undefined) continue;
        const str = sanitizeString(value);
        if (str !== undefined) out[key] = str;
    }
    if (isPlainObject(record.summary)) {
        const summary = {};
        for (const key of ALLOWED_SUMMARY_FIELDS) {
            const v = record.summary[key];
            if (Number.isFinite(v)) summary[key] = v;
        }
        if (Object.keys(summary).length > 0) out.summary = summary;
    }
    if (typeof out.id !== "string" || typeof out.timestamp !== "string") return null;
    return out;
}

function sha256Hex(buf) {
    return crypto.createHash("sha256").update(buf).digest("hex");
}

function manifestDigestOf(manifestWithoutDigest) {
    return sha256Hex(canonicalJson(manifestWithoutDigest));
}

/** Load and validate a provisioned key file. Never logs or returns key bytes. */
function loadKey(keyFile) {
    if (typeof keyFile !== "string" || keyFile.length === 0) return { ok: false, reason: "KEY_PATH_INVALID" };
    let stat;
    try {
        stat = fs.lstatSync(keyFile);
    } catch {
        return { ok: false, reason: "KEY_MISSING" };
    }
    if (stat.isSymbolicLink()) return { ok: false, reason: "KEY_SYMLINK" };
    if (!stat.isFile()) return { ok: false, reason: "KEY_NOT_REGULAR" };
    if ((stat.mode & 0o777) !== 0o600) return { ok: false, reason: "KEY_MODE_INVALID" };
    let raw;
    try {
        raw = fs.readFileSync(keyFile);
    } catch {
        return { ok: false, reason: "KEY_UNREADABLE" };
    }
    if (!raw || raw.length === 0) return { ok: false, reason: "KEY_EMPTY" };
    return { ok: true, raw };
}

function keyFingerprint(raw) {
    return sha256Hex(raw).slice(0, 16);
}

/**
 * For ed25519, the fingerprint is taken over the DER-encoded public key so
 * it is identical whether derived from the private key (at sign time) or
 * from the standalone public key file (at verify time). For HMAC-SHA256 the
 * fingerprint is simply over the shared secret bytes.
 */
function fingerprintFor(alg, raw) {
    if (alg !== "ed25519") return keyFingerprint(raw);
    // crypto.createPublicKey() derives the public key whether `raw` is
    // itself a public key PEM or a private key PEM, so signing (private
    // key file) and verifying (public key file) land on the same fingerprint.
    const publicDer = crypto.createPublicKey(raw).export({ type: "spki", format: "der" });
    return keyFingerprint(publicDer);
}

/**
 * Derive the ONLY algorithm this key material is allowed to sign/verify
 * with. This is the sole source of truth for alg selection at verify time:
 * an export's self-declared `signature.alg` is never trusted on its own
 * (algorithm-confusion fix). PEM key material (public or private) that
 * parses via createPublicKey() must be ed25519; anything else is treated
 * as a raw symmetric secret (hmac-sha256). A PEM key of an unsupported
 * asymmetric type is rejected outright rather than falling back to HMAC.
 */
function deriveAlgFromKey(raw) {
    try {
        const pub = crypto.createPublicKey(raw);
        if (pub.asymmetricKeyType === "ed25519") return { ok: true, alg: "ed25519" };
        return { ok: false, reason: "KEY_ALG_UNSUPPORTED" };
    } catch {
        return { ok: true, alg: "hmac-sha256" };
    }
}

function signWith(alg, raw, canonicalManifest) {
    if (alg === "hmac-sha256") {
        return { ok: true, value: crypto.createHmac("sha256", raw).update(canonicalManifest).digest("base64") };
    }
    if (alg === "ed25519") {
        try {
            const privateKey = crypto.createPrivateKey(raw);
            const value = crypto.sign(null, Buffer.from(canonicalManifest), privateKey).toString("base64");
            return { ok: true, value };
        } catch {
            return { ok: false, reason: "KEY_INVALID" };
        }
    }
    return { ok: false, reason: "ALG_UNSUPPORTED" };
}

function verifyWith(alg, raw, canonicalManifest, signatureB64) {
    if (typeof signatureB64 !== "string" || signatureB64.length === 0) return false;
    try {
        if (alg === "hmac-sha256") {
            const expected = crypto.createHmac("sha256", raw).update(canonicalManifest).digest();
            const actual = Buffer.from(signatureB64, "base64");
            if (actual.length !== expected.length) return false;
            return crypto.timingSafeEqual(actual, expected);
        }
        if (alg === "ed25519") {
            const publicKey = crypto.createPublicKey(raw);
            return crypto.verify(null, Buffer.from(canonicalManifest), publicKey, Buffer.from(signatureB64, "base64"));
        }
    } catch {
        return false;
    }
    return false;
}

/**
 * @param {{records:object[], project:string, now?:number, keyFile?:string, alg?:string}} opts
 *   When keyFile is omitted, the export is produced unsigned (caller's
 *   explicit choice); verifyExport() will then report it as
 *   "unauthenticated-legacy", never as verified.
 */
function createExport({ records, project, now, keyFile, alg = "hmac-sha256" } = {}) {
    if (typeof project !== "string" || project.length === 0) return { ok: false, reason: "PROJECT_INVALID" };
    const input = Array.isArray(records) ? records : [];
    let excludedCrossProject = 0;
    let excludedInvalid = 0;
    const sanitized = [];
    for (const r of input) {
        const clean = sanitizeRecord(r);
        if (!clean) {
            excludedInvalid++;
            continue;
        }
        if (clean.project !== undefined && clean.project !== project) {
            excludedCrossProject++;
            continue;
        }
        sanitized.push(clean);
    }
    sanitized.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const recordsJson = canonicalJson(sanitized);
    const recordsBytes = Buffer.byteLength(recordsJson, "utf8");
    const manifestBase = {
        schema: SCHEMA,
        version: VERSION,
        project,
        createdAt: new Date(Number.isFinite(now) ? now : Date.now()).toISOString(),
        files: [{ name: "records.json", sha256: sha256Hex(recordsJson), bytes: recordsBytes }],
    };
    const manifestDigest = manifestDigestOf(manifestBase);
    const manifest = { ...manifestBase, manifestDigest };

    let signature = null;
    if (keyFile) {
        if (!SUPPORTED_ALGS.has(alg)) return { ok: false, reason: "ALG_UNSUPPORTED" };
        const key = loadKey(keyFile);
        if (!key.ok) return { ok: false, reason: key.reason };
        // The caller-requested alg must match what the key material itself
        // supports; a caller cannot force hmac-sha256 signing with an
        // Ed25519 key file (or vice versa).
        const derived = deriveAlgFromKey(key.raw);
        if (!derived.ok) return { ok: false, reason: derived.reason };
        if (derived.alg !== alg) return { ok: false, reason: "ALG_KEY_MISMATCH" };
        const keyId = fingerprintFor(alg, key.raw);
        // alg and keyId are bound into the signed bytes themselves so a
        // forged export cannot swap either without invalidating the signature.
        const signedPayload = canonicalJson({ manifest, alg, keyId });
        const signed = signWith(alg, key.raw, signedPayload);
        if (!signed.ok) return { ok: false, reason: signed.reason };
        signature = { alg, keyId, value: signed.value };
    }

    return {
        ok: true,
        export: { schema: SCHEMA, version: VERSION, manifest, records: sanitized, signature },
        excludedCrossProject,
        excludedInvalid,
    };
}

/**
 * @param {{exportObj:object, keyFile?:string}} opts keyFile is required to
 *   authenticate a signed export; omit it only to check a legacy/unsigned one.
 * @returns {{ok:boolean, status?:string, reason?:string}}
 *   status: "verified" | "unauthenticated-legacy"
 */
function verifyExport({ exportObj, keyFile } = {}) {
    if (!isPlainObject(exportObj)) return { ok: false, reason: "MALFORMED" };
    if (exportObj.schema !== SCHEMA) return { ok: false, reason: "MALFORMED" };
    if (exportObj.version !== VERSION) return { ok: false, reason: "UNKNOWN_VERSION" };
    const manifest = exportObj.manifest;
    if (!isPlainObject(manifest) || !Array.isArray(manifest.files) || manifest.files.length === 0) {
        return { ok: false, reason: "MALFORMED" };
    }
    if (!Array.isArray(exportObj.records)) return { ok: false, reason: "MALFORMED" };

    const { manifestDigest, ...manifestBase } = manifest;
    if (typeof manifestDigest !== "string" || manifestDigest !== manifestDigestOf(manifestBase)) {
        return { ok: false, reason: "TAMPERED" };
    }

    const recordsJson = canonicalJson(exportObj.records);
    const recordsFile = manifest.files.find((f) => f && f.name === "records.json");
    if (!recordsFile) return { ok: false, reason: "MALFORMED" };
    if (recordsFile.sha256 !== sha256Hex(recordsJson) || recordsFile.bytes !== Buffer.byteLength(recordsJson, "utf8")) {
        return { ok: false, reason: "TAMPERED" };
    }

    const signature = exportObj.signature;
    if (!signature) return { ok: true, status: "unauthenticated-legacy" };
    if (!isPlainObject(signature) || !SUPPORTED_ALGS.has(signature.alg) || typeof signature.value !== "string") {
        return { ok: false, reason: "MALFORMED" };
    }
    if (!keyFile) return { ok: false, reason: "KEY_MISSING" };
    const key = loadKey(keyFile);
    if (!key.ok) return { ok: false, reason: key.reason };
    // SECURITY: the algorithm used to verify is derived from the
    // provisioned key material, never from the export's self-declared
    // `signature.alg`. This closes the algorithm-confusion forgery where a
    // holder of only the Ed25519 PUBLIC key PEM sets alg=hmac-sha256 and
    // uses the PEM bytes as an HMAC secret.
    const derived = deriveAlgFromKey(key.raw);
    if (!derived.ok) return { ok: false, reason: derived.reason };
    if (derived.alg !== signature.alg) return { ok: false, reason: "ALG_MISMATCH" };
    const keyId = fingerprintFor(derived.alg, key.raw);
    if (keyId !== signature.keyId) return { ok: false, reason: "KEY_MISMATCH" };
    const signedPayload = canonicalJson({ manifest, alg: derived.alg, keyId });
    const okSig = verifyWith(derived.alg, key.raw, signedPayload, signature.value);
    return okSig ? { ok: true, status: "verified" } : { ok: false, reason: "BAD_SIGNATURE" };
}

module.exports = { createExport, verifyExport, sanitizeRecord, loadKey, keyFingerprint, SCHEMA, VERSION };
