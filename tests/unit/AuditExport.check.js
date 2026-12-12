"use strict";

const assert = require("assert");
// synthetic token shapes built at runtime so no secret-shaped literal exists in the file
const PLAIN_BODY = "A".repeat(24);
const HYPHEN_TOKEN = ["sk", "live", PLAIN_BODY].join("_");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const AuditExport = require("../../src/core/history/AuditExport");
const { canonicalJson } = require("../../src/core/parallel/Planning");

let failures = 0;
function check(label, fn) {
    try {
        fn();
        process.stdout.write(`ok - ${label}\n`);
    } catch (e) {
        failures++;
        process.stdout.write(`FAIL - ${label}: ${e.stack}\n`);
    }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-audit-"));

function hmacKeyFile(name) {
    const file = path.join(tmpDir, name);
    fs.writeFileSync(file, crypto.randomBytes(32), { mode: 0o600 });
    return file;
}

function ed25519KeyFiles(prefix) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const privFile = path.join(tmpDir, `${prefix}-priv.pem`);
    const pubFile = path.join(tmpDir, `${prefix}-pub.pem`);
    fs.writeFileSync(privFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    fs.writeFileSync(pubFile, publicKey.export({ type: "spki", format: "pem" }), { mode: 0o600 });
    return { privFile, pubFile };
}

const sampleRecords = [
    { id: "r1", timestamp: "2024-01-01T00:00:00.000Z", project: "demo", commit: "abc123", result: "PASSED", summary: { total: 1, passed: 1 } },
    { id: "r2", timestamp: "2024-01-02T00:00:00.000Z", project: "demo", commit: "def456", result: "FAILED", summary: { total: 1, failed: 1 } },
];

// D7: versioned canonical export + manifest digest
check("D7: export has schema/version/manifest with files + manifestDigest", () => {
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo" });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.export.schema, "falcon.audit-export");
    assert.strictEqual(out.export.version, 1);
    assert.ok(Array.isArray(out.export.manifest.files) && out.export.manifest.files.length === 1);
    assert.match(out.export.manifest.manifestDigest, /^[0-9a-f]{64}$/);
});

check("D7: export is canonical/deterministic for the same input regardless of record order", () => {
    const now = 1700000000000;
    const a = AuditExport.createExport({ records: sampleRecords, project: "demo", now });
    const b = AuditExport.createExport({ records: [...sampleRecords].reverse(), project: "demo", now });
    assert.deepStrictEqual(a.export.records, b.export.records);
    assert.strictEqual(a.export.manifest.manifestDigest, b.export.manifest.manifestDigest);
});

// D8: Ed25519/HMAC signature with provisioned key, no keys in output
check("D8: HMAC-SHA256 signed export verifies with correct key", () => {
    const keyFile = hmacKeyFile("hmac1.key");
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile, alg: "hmac-sha256" });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.export.signature.alg, "hmac-sha256");
    const verified = AuditExport.verifyExport({ exportObj: out.export, keyFile });
    assert.strictEqual(verified.ok, true);
    assert.strictEqual(verified.status, "verified");
});

check("D8: Ed25519 signed export verifies with the public key", () => {
    const { privFile, pubFile } = ed25519KeyFiles("ed1");
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile: privFile, alg: "ed25519" });
    assert.strictEqual(out.ok, true);
    const verified = AuditExport.verifyExport({ exportObj: out.export, keyFile: pubFile });
    assert.strictEqual(verified.ok, true);
    assert.strictEqual(verified.status, "verified");
});

check("D8: key bytes never appear anywhere in the exported object", () => {
    const keyFile = hmacKeyFile("hmac2.key");
    const keyBytes = fs.readFileSync(keyFile);
    const keyHex = keyBytes.toString("hex");
    const keyBase64 = keyBytes.toString("base64");
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile });
    const serialized = JSON.stringify(out.export);
    assert.ok(!serialized.includes(keyHex));
    assert.ok(!serialized.includes(keyBase64));
    assert.ok(!serialized.includes(keyBytes.toString("utf8")));
});

check("D8: key file mode is enforced at 0600 (looser mode rejected)", () => {
    const keyFile = path.join(tmpDir, "loose.key");
    fs.writeFileSync(keyFile, crypto.randomBytes(32), { mode: 0o644 });
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile });
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.reason, "KEY_MODE_INVALID");
});

// D9: reject tamper/truncation/wrong-or-missing-key/malformed/unknown version
check("D9: tampered records rejected (manifest digest/file hash mismatch)", () => {
    const keyFile = hmacKeyFile("hmac3.key");
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile });
    const tampered = JSON.parse(JSON.stringify(out.export));
    tampered.records[0].result = "PASSED_TAMPERED";
    const verified = AuditExport.verifyExport({ exportObj: tampered, keyFile });
    assert.strictEqual(verified.ok, false);
    assert.strictEqual(verified.reason, "TAMPERED");
});

check("D9: tampered manifest.project rejected", () => {
    const keyFile = hmacKeyFile("hmac4.key");
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile });
    const tampered = JSON.parse(JSON.stringify(out.export));
    tampered.manifest.project = "other";
    const verified = AuditExport.verifyExport({ exportObj: tampered, keyFile });
    assert.strictEqual(verified.ok, false);
    assert.strictEqual(verified.reason, "TAMPERED");
});

check("D9: truncated/partial export rejected as malformed", () => {
    const keyFile = hmacKeyFile("hmac5.key");
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile });
    const truncated = { schema: out.export.schema, version: out.export.version, manifest: out.export.manifest };
    const verified = AuditExport.verifyExport({ exportObj: truncated, keyFile });
    assert.strictEqual(verified.ok, false);
    assert.strictEqual(verified.reason, "MALFORMED");
});

check("D9: wrong key rejected", () => {
    const keyFile = hmacKeyFile("hmac6.key");
    const wrongKey = hmacKeyFile("hmac6-wrong.key");
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile });
    const verified = AuditExport.verifyExport({ exportObj: out.export, keyFile: wrongKey });
    assert.strictEqual(verified.ok, false);
    assert.strictEqual(verified.reason, "KEY_MISMATCH");
});

check("D9: missing key rejected when export is signed", () => {
    const keyFile = hmacKeyFile("hmac7.key");
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile });
    const verified = AuditExport.verifyExport({ exportObj: out.export });
    assert.strictEqual(verified.ok, false);
    assert.strictEqual(verified.reason, "KEY_MISSING");
});

check("D9: unknown schema version rejected", () => {
    const keyFile = hmacKeyFile("hmac8.key");
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile });
    const bumped = { ...out.export, version: 99 };
    const verified = AuditExport.verifyExport({ exportObj: bumped, keyFile });
    assert.strictEqual(verified.ok, false);
    assert.strictEqual(verified.reason, "UNKNOWN_VERSION");
});

check("D9: malformed export (null, non-object, missing manifest) never throws", () => {
    assert.strictEqual(AuditExport.verifyExport({ exportObj: null }).ok, false);
    assert.strictEqual(AuditExport.verifyExport({ exportObj: 42 }).ok, false);
    assert.strictEqual(AuditExport.verifyExport({ exportObj: {} }).ok, false);
    assert.strictEqual(AuditExport.verifyExport({}).ok, false);
});

// D10: legacy unsigned labelled unauthenticated-legacy; digest != signature
check("D10: export with no signature verifies as unauthenticated-legacy, not as verified", () => {
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo" }); // no keyFile
    assert.strictEqual(out.export.signature, null);
    const verified = AuditExport.verifyExport({ exportObj: out.export });
    assert.strictEqual(verified.ok, true);
    assert.strictEqual(verified.status, "unauthenticated-legacy");
});

check("D10: manifestDigest alone is never treated as a signature", () => {
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo" });
    assert.strictEqual(out.export.signature, null);
    assert.ok(typeof out.export.manifest.manifestDigest === "string");
    // A digest-only export must not pass a signature-required check (D9's
    // "missing key" path only applies when signature is present; here the
    // absence of `signature` is exactly what keeps it labelled legacy).
    assert.notStrictEqual(out.export.manifest.manifestDigest, out.export.signature);
});

// D11: allowlist/sanitization + canaries
check("D11: non-allowlisted fields (error, env, path, stack) are dropped", () => {
    const dirty = [
        {
            id: "r3",
            timestamp: "2024-01-03T00:00:00.000Z",
            project: "demo",
            error: "stack trace with /etc/passwd leak",
            env: { SECRET_KEY: "shhh" },
            arbitraryNested: { a: { b: { c: "deep" } } },
        },
    ];
    const out = AuditExport.createExport({ records: dirty, project: "demo" });
    const serialized = JSON.stringify(out.export);
    assert.ok(!serialized.includes("passwd"));
    assert.ok(!serialized.includes("SECRET_KEY"));
    assert.ok(!serialized.includes("arbitraryNested"));
});

check("D11: canaries (email, token, PEM header, URL-with-password) never appear in export", () => {
    const dirty = [
        {
            id: "r4",
            timestamp: "2024-01-04T00:00:00.000Z",
            project: "demo",
            commit: "user@example.com token=AAAAAAAAAAAAAAAAAAAAAAAAAAAA -----BEGIN PRIVATE KEY----- https://user:hunter2@host.example/x",
        },
    ];
    const out = AuditExport.createExport({ records: dirty, project: "demo" });
    const serialized = JSON.stringify(out.export);
    assert.ok(!serialized.includes("user@example.com"));
    assert.ok(!serialized.includes("AAAAAAAAAAAAAAAAAAAAAAAAAAAA"));
    assert.ok(!serialized.includes("BEGIN PRIVATE KEY"));
    assert.ok(!serialized.includes("hunter2"));
});

// D15: key rotation — disposable local test keys only, generated in tmpDir, never real keys.
check("D15: key rotation — old export verifies only with its old key and reports its old keyId", () => {
    const oldKeyFile = hmacKeyFile("rotate-old.key");
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile: oldKeyFile });
    assert.strictEqual(out.ok, true);
    const oldKeyId = out.export.signature.keyId;
    const verifiedWithOld = AuditExport.verifyExport({ exportObj: out.export, keyFile: oldKeyFile });
    assert.strictEqual(verifiedWithOld.ok, true);
    assert.strictEqual(verifiedWithOld.status, "verified");
    assert.strictEqual(out.export.signature.keyId, oldKeyId);
});

check("D15b: a new export signs with the new key and gets a different keyId than the retired key", () => {
    const oldKeyFile = hmacKeyFile("rotate-old2.key");
    const newKeyFile = hmacKeyFile("rotate-new2.key");
    const oldOut = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile: oldKeyFile });
    const newOut = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile: newKeyFile });
    assert.notStrictEqual(oldOut.export.signature.keyId, newOut.export.signature.keyId);
    assert.strictEqual(AuditExport.verifyExport({ exportObj: newOut.export, keyFile: newKeyFile }).ok, true);
});

check("D15c: a retired/wrong key is rejected when verifying an export signed with a different key", () => {
    const oldKeyFile = hmacKeyFile("rotate-old3.key");
    const retiredKeyFile = hmacKeyFile("rotate-retired3.key");
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile: oldKeyFile });
    const result = AuditExport.verifyExport({ exportObj: out.export, keyFile: retiredKeyFile });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.reason, "KEY_MISMATCH");
});

check("D15d: no key material ever appears in the export output across a rotation", () => {
    const oldKeyFile = hmacKeyFile("rotate-old4.key");
    const newKeyFile = hmacKeyFile("rotate-new4.key");
    const oldBytes = fs.readFileSync(oldKeyFile);
    const newBytes = fs.readFileSync(newKeyFile);
    const oldOut = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile: oldKeyFile });
    const newOut = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile: newKeyFile });
    const serializedOld = JSON.stringify(oldOut.export);
    const serializedNew = JSON.stringify(newOut.export);
    assert.ok(!serializedOld.includes(oldBytes.toString("base64")));
    assert.ok(!serializedOld.includes(oldBytes.toString("hex")));
    assert.ok(!serializedNew.includes(newBytes.toString("base64")));
    assert.ok(!serializedNew.includes(newBytes.toString("hex")));
});

check("D11b: token redaction catches tokens starting/ending with a hyphen", () => {
    const dirty = [
        {
            id: "r5",
            timestamp: "2024-01-05T00:00:00.000Z",
            project: "demo",
            commit: `lead -${HYPHEN_TOKEN}- trail ${PLAIN_BODY}-tail done`,
        },
    ];
    const out = AuditExport.createExport({ records: dirty, project: "demo" });
    const serialized = JSON.stringify(out.export);
    assert.ok(!serialized.includes(HYPHEN_TOKEN), "leading-hyphen token must be redacted");
    assert.ok(!serialized.includes(`${PLAIN_BODY}-tail`), "trailing-hyphen token must be redacted");
    assert.ok(serialized.includes("<token>"));
});

check("D11: cross-project record excluded from a single-project export (canary)", () => {
    const mixed = [
        { id: "own1", timestamp: "2024-01-05T00:00:00.000Z", project: "demo" },
        { id: "other1", timestamp: "2024-01-06T00:00:00.000Z", project: "other-project-canary" },
    ];
    const out = AuditExport.createExport({ records: mixed, project: "demo" });
    const ids = out.export.records.map((r) => r.id);
    assert.ok(ids.includes("own1"));
    assert.ok(!ids.includes("other1"));
    assert.strictEqual(out.excludedCrossProject, 1);
    assert.ok(!JSON.stringify(out.export).includes("other-project-canary"));
});

check("D11: malformed record (missing id/timestamp, __proto__ field) excluded, never throws", () => {
    const hostile = [{ __proto__: { polluted: true }, project: "demo" }, { id: "ok1", timestamp: "2024-01-07T00:00:00.000Z", project: "demo" }];
    const out = AuditExport.createExport({ records: hostile, project: "demo" });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.excludedInvalid, 1);
    assert.strictEqual({}.polluted, undefined);
});

// SECURITY REGRESSION (algorithm confusion forgery): a holder of only the
// Ed25519 PUBLIC key PEM must NOT be able to forge a verified export by
// claiming alg=hmac-sha256 and using the PEM bytes as an HMAC secret.
check("D8-SEC: algorithm-confusion forgery using Ed25519 public key as HMAC secret is rejected", () => {
    const { pubFile } = ed25519KeyFiles("confuse1");
    const pubPem = fs.readFileSync(pubFile);
    const manifestBase = {
        schema: "falcon.audit-export",
        version: 1,
        project: "demo",
        createdAt: new Date(0).toISOString(),
        files: [{ name: "records.json", sha256: crypto.createHash("sha256").update(canonicalJson([])).digest("hex"), bytes: Buffer.byteLength(canonicalJson([]), "utf8") }],
    };
    const manifestDigest = crypto.createHash("sha256").update(canonicalJson(manifestBase)).digest("hex");
    const manifest = { ...manifestBase, manifestDigest };
    const keyId = crypto.createHash("sha256").update(pubPem).digest("hex").slice(0, 16);
    const forgedValue = crypto.createHmac("sha256", pubPem).update(canonicalJson({ manifest, alg: "hmac-sha256", keyId })).digest("base64");
    const forgedExport = {
        schema: "falcon.audit-export",
        version: 1,
        manifest,
        records: [],
        signature: { alg: "hmac-sha256", keyId, value: forgedValue },
    };
    const verified = AuditExport.verifyExport({ exportObj: forgedExport, keyFile: pubFile });
    assert.strictEqual(verified.ok, false);
    assert.strictEqual(verified.reason, "ALG_MISMATCH");
});

check("D8-SEC: alg downgrade (export claims hmac-sha256 but key is an Ed25519 key) is rejected even with a legitimately-signed export", () => {
    const { privFile, pubFile } = ed25519KeyFiles("confuse2");
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile: privFile, alg: "ed25519" });
    assert.strictEqual(out.ok, true);
    const downgraded = JSON.parse(JSON.stringify(out.export));
    downgraded.signature.alg = "hmac-sha256";
    const verified = AuditExport.verifyExport({ exportObj: downgraded, keyFile: pubFile });
    assert.strictEqual(verified.ok, false);
    assert.strictEqual(verified.reason, "ALG_MISMATCH");
});

check("D8-SEC: createExport rejects a caller-requested alg that does not match the key material", () => {
    const { privFile } = ed25519KeyFiles("confuse3");
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile: privFile, alg: "hmac-sha256" });
    assert.strictEqual(out.ok, false);
    assert.strictEqual(out.reason, "ALG_KEY_MISMATCH");
});

check("D8-SEC: signature alg/keyId are bound into signed bytes (tampering either without re-signing is rejected)", () => {
    const keyFile = hmacKeyFile("hmac-bind.key");
    const out = AuditExport.createExport({ records: sampleRecords, project: "demo", keyFile, alg: "hmac-sha256" });
    const tamperedKeyId = JSON.parse(JSON.stringify(out.export));
    tamperedKeyId.signature.keyId = "0".repeat(16);
    const verifiedKeyId = AuditExport.verifyExport({ exportObj: tamperedKeyId, keyFile });
    assert.strictEqual(verifiedKeyId.ok, false);
    assert.strictEqual(verifiedKeyId.reason, "KEY_MISMATCH");
});


// ---- secret-canary redaction (AWS ids, password assignments, bearer tokens); values built at runtime
(function redactionCanaries() {
    const AWS = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const PW = ["hunt", "er2pass"].join("");
    const BEARER = ["abc", "DEF", "123"].join("");
    const SLASH = ["wJalr", "XUtnFEMI/K7MDENG", "+bPxRfiCY"].join("");
    const mixed = `fail ${AWS} Bearer ${BEARER} password=${PW} secret: "${SLASH}" ok-text`;
    const out = String(AuditExport.sanitizeRecord({ id: "r1", timestamp: "2026-01-01T00:00:00Z", result: mixed }).result);
    for (const canary of [AWS, PW, BEARER, SLASH]) assert.ok(!out.includes(canary), "canary leaked: " + out);
    // negative control: ordinary words are not over-redacted
    const plain = String(AuditExport.sanitizeRecord({ id: "r1", timestamp: "2026-01-01T00:00:00Z", result: "ordinary failure message" }).result);
    assert.ok(/ordinary failure message/.test(plain), plain);
})();

if (failures > 0) {
    process.stdout.write(`\n${failures} check(s) failed\n`);
    process.exitCode = 1;
} else {
    process.stdout.write("\nall AuditExport checks passed\n");
    process.exitCode = 0;
}
