"use strict";

const assert = require("assert");
// synthetic token shapes built at runtime so no secret-shaped literal exists in the file
const PLAIN_BODY = "A".repeat(24);
const HYPHEN_TOKEN = ["sk", "live", PLAIN_BODY].join("_");
const { clusterFailures, normalizeShape, classify, redactSecrets } = require("../../src/core/FailureClusters");

let failures = 0;

function check(label, fn) {
    try {
        fn();
        process.stdout.write(`ok - ${label}\n`);
    } catch (e) {
        failures++;
        process.stdout.write(`FAIL - ${label}: ${e.message}\n`);
    }
}

function outcome(id, opts = {}) {
    return { id, status: "FAILED", failure: opts };
}

// C1: stable versioned signature v1
check("C1: schema/version fields present", () => {
    const out = clusterFailures({ outcomes: [outcome("t1", { message: "x" })] });
    assert.strictEqual(out.schema, "falcon.failure-clusters");
    assert.strictEqual(out.version, 1);
    assert.match(out.clusters[0].signature, /^[0-9a-f]{64}$/);
});

// C2: class taxonomy incl unknown
check("C2: class taxonomy covers all 7 classes", () => {
    assert.strictEqual(classify("Locator 'foo' not found: waiting for selector"), "locator");
    assert.strictEqual(classify("ECONNREFUSED connecting to host"), "network");
    assert.strictEqual(classify("Browser has crashed unexpectedly"), "infrastructure");
    assert.strictEqual(classify("Timeout 30000ms exceeded"), "timeout");
    assert.strictEqual(classify("expect(received).toBe(expected)"), "assertion");
    assert.strictEqual(classify("business rule violated: invalid input"), "business");
    assert.strictEqual(classify("completely unrecognized gibberish"), "unknown");
});

// C3: same cause with variable timestamps/ids/paths -> one cluster
check("C3: variable text normalizes to same cluster", () => {
    const out = clusterFailures({
        outcomes: [
            outcome("a", { message: "Timeout 30000ms exceeded at 2024-01-01T00:00:00.000Z id=11111111-1111-1111-1111-111111111111 /app/src/foo.js:12" }),
            outcome("b", { message: "Timeout 30001ms exceeded at 2024-02-02T00:00:00.000Z id=22222222-2222-2222-2222-222222222222 /app/src/bar.js:99" }),
        ],
    });
    assert.strictEqual(out.clusters.length, 1);
    assert.strictEqual(out.clusters[0].count, 2);
});

// C4: similar text, different cause stays distinct
check("C4: different class with similar wording stays distinct", () => {
    const out = clusterFailures({
        outcomes: [
            outcome("a", { message: "Timeout 30000ms exceeded waiting for response" }),
            outcome("b", { message: "ECONNREFUSED waiting for response" }),
        ],
    });
    assert.strictEqual(out.clusters.length, 2);
});

check("C4b: same class, different journey stays distinct", () => {
    const out = clusterFailures({
        outcomes: [
            outcome("a", { message: "Timeout exceeded", journey: "checkout" }),
            outcome("b", { message: "Timeout exceeded", journey: "login" }),
        ],
    });
    assert.strictEqual(out.clusters.length, 2);
});

// C5: deterministic exemplar/counts/ordering + shuffle invariance
check("C5: exemplar is lowest id, ordering stable across shuffles", () => {
    const makeOutcomes = (order) => order.map((id) => outcome(id, { message: "Timeout exceeded" }));
    const seedA = clusterFailures({ outcomes: makeOutcomes(["c", "a", "b"]) });
    const seedB = clusterFailures({ outcomes: makeOutcomes(["b", "c", "a"]) });
    assert.strictEqual(seedA.clusters[0].exemplar, "a");
    assert.deepStrictEqual(seedA.clusters, seedB.clusters);
});

check("C5b: byte-identical JSON across several shuffle seeds", () => {
    const ids = ["m1", "m2", "m3", "m4", "m5"];
    const base = JSON.stringify(clusterFailures({ outcomes: ids.map((id) => outcome(id, { message: "assert expect toBe failure" })) }));
    for (const seed of [1, 2, 3, 4]) {
        const shuffled = [...ids];
        // deterministic pseudo-shuffle per seed
        shuffled.sort((a, b) => ((a.charCodeAt(1) * seed) % 7) - ((b.charCodeAt(1) * seed) % 7));
        const out = JSON.stringify(clusterFailures({ outcomes: shuffled.map((id) => outcome(id, { message: "assert expect toBe failure" })) }));
        assert.strictEqual(out, base, `seed ${seed} mismatch`);
    }
});

// C6: rule-based triage linked only to existing bounded evidence IDs
check("C6: triage references only evidence ids present in summary", () => {
    const out = clusterFailures({
        outcomes: [
            outcome("ev1", { message: "ok", status: "PASSED" }),
            outcome("t1", { message: "Timeout exceeded", evidenceId: "ev1" }),
            outcome("t2", { message: "Timeout exceeded", evidenceId: "not-present" }),
        ],
    });
    const cluster = out.clusters[0];
    assert.deepStrictEqual(cluster.evidenceIds, ["ev1"]);
    assert.ok(cluster.triage[0].includes("ev1"));
    assert.ok(!cluster.triage[0].includes("not-present"));
});

// C7: redaction of secrets/hostile strings
check("C7: secrets redacted from errorShape", () => {
    const shape = normalizeShape(
        "failed for user.name@example.com token=abcdEFGH12345678ZZZZZZZZ1234 -----BEGIN PRIVATE KEY----- https://user:pass@host.example/path?token=secret123"
    );
    assert.ok(!/user\.name@/.test(shape), "email local part must be redacted");
    assert.ok(!shape.includes("user:pass"));
    assert.ok(!shape.includes("private key") || shape.includes("<pem>"));
    assert.ok(!shape.includes("secret123"));
});

check("C7c: token redaction catches leading/trailing hyphen tokens, bounded", () => {
    const shape = normalizeShape(
        `auth -${HYPHEN_TOKEN}- and ${PLAIN_BODY}-tail end`
    );
    assert.ok(!shape.includes(HYPHEN_TOKEN), "leading-hyphen token must be redacted");
    assert.ok(!shape.includes(`${PLAIN_BODY}-tail`), "trailing-hyphen token must be redacted");
    assert.ok(shape.includes("<token>"));
    // Bounded/linear: a long run of the token alphabet must not hang.
    const start = Date.now();
    normalizeShape("-".repeat(50000) + "a".repeat(50000) + "-".repeat(50000));
    assert.ok(Date.now() - start < 1000, "redaction must stay linear/bounded");
});

check("C7b: ANSI/control chars stripped, no throw, bounded length", () => {
    const hostile = "\x1b[31mred\x1b[0m " + "A".repeat(2_000_000);
    const shape = normalizeShape(hostile);
    assert.ok(shape.length <= 200);
    assert.ok(!shape.includes("\x1b"));
});

// C8: size/cardinality bounds
check("C8: cluster count bounded with overflow reported", () => {
    const outcomes = [];
    for (let i = 0; i < 250; i++) {
        outcomes.push(outcome(`id${i}`, { message: `unique-cause-${i} something failed`, action: `a${i}` }));
    }
    const out = clusterFailures({ outcomes });
    assert.ok(out.clusters.length <= 200);
    assert.ok(out.overflow && out.overflow.clusters === 50);
});

check("C8b: ids per cluster bounded with truncation flag", () => {
    const outcomes = [];
    for (let i = 0; i < 80; i++) outcomes.push(outcome(`id${String(i).padStart(3, "0")}`, { message: "Timeout exceeded" }));
    const out = clusterFailures({ outcomes });
    assert.strictEqual(out.clusters[0].ids.length, 50);
    assert.strictEqual(out.clusters[0].idsTruncated, true);
    assert.strictEqual(out.clusters[0].count, 80);
});

// C9: missing evidence / malformed input flagged not merged
check("C9: outcome with no failure object is flagged unresolved, not merged", () => {
    const out = clusterFailures({ outcomes: [{ id: "t1", status: "FAILED" }, outcome("t2", { message: "Timeout exceeded" })] });
    assert.strictEqual(out.unresolved.length, 1);
    assert.strictEqual(out.unresolved[0].id, "t1");
    assert.strictEqual(out.clusters.length, 1);
    assert.strictEqual(out.clusters[0].count, 1);
});

check("C9b: malformed summary (non-object, missing outcomes) never throws", () => {
    assert.doesNotThrow(() => clusterFailures(null));
    assert.doesNotThrow(() => clusterFailures(undefined));
    assert.doesNotThrow(() => clusterFailures(42));
    assert.doesNotThrow(() => clusterFailures({}));
    assert.doesNotThrow(() => clusterFailures({ outcomes: "not-an-array" }));
    assert.deepStrictEqual(clusterFailures({}).clusters, []);
});

// C10: originals unchanged, no LLM/quarantine/repair
check("C10: input summary object is not mutated", () => {
    const summary = { outcomes: [outcome("t1", { message: "Timeout exceeded" })] };
    const before = JSON.stringify(summary);
    clusterFailures(summary);
    assert.strictEqual(JSON.stringify(summary), before);
});

// C11: naive-baseline negative controls (whole-string equality has low recall)
check("C11: whole-string-equality baseline fails to merge variable text (clustering beats naive baseline)", () => {
    const msgs = [
        "Timeout 30000ms exceeded at 2024-01-01T00:00:00.000Z /app/a.js:1",
        "Timeout 30001ms exceeded at 2024-01-02T00:00:00.000Z /app/b.js:2",
    ];
    const naiveClusters = new Set(msgs).size; // whole-string equality
    const out = clusterFailures({ outcomes: msgs.map((m, i) => outcome(`t${i}`, { message: m })) });
    assert.strictEqual(naiveClusters, 2, "naive baseline over-splits identical cause");
    assert.strictEqual(out.clusters.length, 1, "our clustering correctly merges same cause");
});

// C12: confidence = documented deterministic evidence level, not a probability
check("C12: confidence levels are documented categorical labels", () => {
    const withMsg = clusterFailures({ outcomes: [outcome("t1", { message: "Timeout exceeded" })] });
    assert.strictEqual(withMsg.clusters[0].confidence, "exact-signature");

    const noMsg = clusterFailures({ outcomes: [outcome("t2", { message: "" })] });
    assert.strictEqual(noMsg.clusters[0].class, "unknown");
    assert.strictEqual(noMsg.clusters[0].confidence, "unclassified");

    for (const c of [...withMsg.clusters, ...noMsg.clusters]) {
        assert.ok(["exact-signature", "class-only", "unclassified"].includes(c.confidence));
    }
});

// Prototype-pollution hostile input
check("Hostile: __proto__ id/field never pollutes Object.prototype", () => {
    const hostile = { outcomes: [{ id: "__proto__", status: "FAILED", failure: { message: "x", evidenceId: "__proto__" } }] };
    clusterFailures(hostile);
    assert.strictEqual({}.polluted, undefined);
    assert.strictEqual(Object.prototype.polluted, undefined);
});


// ---- secret-canary redaction (AWS ids, password assignments, bearer tokens); values built at runtime
(function redactionCanaries() {
    const AWS = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const PW = ["hunt", "er2pass"].join("");
    const BEARER = ["abc", "DEF", "123"].join("");
    const SLASH = ["wJalr", "XUtnFEMI/K7MDENG", "+bPxRfiCY"].join("");
    const mixed = `fail ${AWS} Bearer ${BEARER} password=${PW} secret: "${SLASH}" ok-text`;
    const out = require("../../src/core/FailureClusters").normalizeShape(mixed);
    for (const canary of [AWS, PW, BEARER, SLASH]) assert.ok(!out.includes(canary), "canary leaked: " + out);
    // negative control: ordinary words are not over-redacted
    const plain = require("../../src/core/FailureClusters").normalizeShape("ordinary failure message");
    assert.ok(/ordinary failure message/.test(plain), plain);
})();

// C13: URL query-parameter values are redacted regardless of key name.
// These call redactSecrets directly (not normalizeShape): normalizeShape
// also blanket-strips the whole query string further down its pipeline, so
// testing only through normalizeShape would still pass even if the
// query-param rule inside redactSecrets were reverted, masking a real
// regression. Testing redactSecrets in isolation makes that regression
// detectable.
check("C13: redactSecrets blanks query-param values (?token=, &api_key=, arbitrary key names)", () => {
    const CANARY_TOKEN = ["SECRET", "QP", "CANARY", "1234567890"].join("");
    const CANARY_KEY = ["ANOTHER", "QP", "CANARY", "ABCDEFGHIJ"].join("");
    const out = redactSecrets(`GET /api/users?token=${CANARY_TOKEN}&api_key=${CANARY_KEY} failed`);
    assert.ok(!out.includes(CANARY_TOKEN), "query token value leaked: " + out);
    assert.ok(!out.includes(CANARY_KEY), "query api_key value leaked: " + out);
    assert.ok(out.includes("?token=<redacted>"), "expected key name preserved with redacted value: " + out);
});

check("C13b: redactSecrets covers non-secret-named query keys too (e.g. ?session=, &sig=)", () => {
    const CANARY_SESSION = ["SESSION", "QP", "CANARY", "ZZ999888777"].join("");
    const CANARY_SIG = ["SIGQPCANARY", "666555444"].join("");
    const out = redactSecrets(`GET /x?session=${CANARY_SESSION}&sig=${CANARY_SIG} failed`);
    assert.ok(!out.includes(CANARY_SESSION), "session query value leaked: " + out);
    assert.ok(!out.includes(CANARY_SIG), "sig query value leaked: " + out);
});

check("C13c: negative control -- a bare '?' with no key=value is not over-redacted by redactSecrets", () => {
    const out = redactSecrets("benign text with a question mark? and more words after");
    assert.strictEqual(out, "benign text with a question mark? and more words after");
});

// Still prove the end-to-end errorShape also loses the canary (defense in
// depth: either redactSecrets or the later blanket query-strip must work).
check("C13d: errorShape (normalizeShape) also never contains the raw query-param canary", () => {
    const CANARY = ["SHAPE", "QP", "CANARY", "9988776655"].join("");
    const shape = normalizeShape(`GET /api/users?token=${CANARY} failed`);
    assert.ok(!shape.includes(CANARY), "query token value leaked into errorShape: " + shape);
});

// C14: mixed-case email addresses are redacted. Direct redactSecrets call
// for the same isolation reason as C13 above (normalizeShape lowercases
// the whole string afterward, which would hide a case-handling regression
// in the email regex itself).
check("C14: redactSecrets blanks mixed-case / all-caps / Title-Case email addresses", () => {
    const addrs = ["Jane.Doe@Example.COM", "JOHN@EXAMPLE.ORG", "miXed.Case+tag@Sub.Domain.Co"];
    for (const addr of addrs) {
        const out = redactSecrets(`contact ${addr} about it`);
        assert.ok(!out.includes(addr), `email leaked verbatim for ${addr}: ${out}`);
        assert.ok(out.includes("<email>"), `expected <email> placeholder for ${addr}: ${out}`);
    }
});

check("C14b: negative control -- plain text with '@' but no domain is not treated as an email by redactSecrets", () => {
    const out = redactSecrets("the user @mentioned something in chat");
    assert.strictEqual(out, "the user @mentioned something in chat");
});

// C15: fragment params, percent-encoded keys, &amp; separators, matrix
// params, percent-encoded/non-ASCII emails are also redacted.
check("C15: fragment param (#access_token=) value is redacted", () => {
    const CANARY = ["FRAG", "CANARY", "1122334455"].join("");
    const out = redactSecrets(`url#access_token=${CANARY}`);
    assert.ok(!out.includes(CANARY), out);
});

check("C15b: percent-encoded query key (?api%5Fkey=) value is redacted", () => {
    const CANARY = ["PCTKEY", "CANARY", "6677889900"].join("");
    const out = redactSecrets(`?api%5Fkey=${CANARY}`);
    assert.ok(!out.includes(CANARY), out);
});

check("C15c: &amp; separator does not stop the next param's value from being redacted", () => {
    const CANARY = ["AMPCHAIN", "CANARY", "1212121212"].join("");
    const out = redactSecrets(`?token=abc&amp;api_key=${CANARY}`);
    assert.ok(!out.includes(CANARY), out);
});

check("C15d: matrix param (;jsessionid=) value is redacted", () => {
    const CANARY = ["JSESS", "CANARY", "3434343434"].join("");
    const out = redactSecrets(`path;jsessionid=${CANARY};path=/`);
    assert.ok(!out.includes(CANARY), out);
});

check("C15e: percent-encoded email ('%40' instead of '@') is redacted", () => {
    const out = redactSecrets("contact jane.doe%40example.com now");
    assert.ok(!out.includes("jane.doe%40example.com"), out);
    assert.ok(out.includes("<email>"), out);
});

check("C15f: non-ASCII email local part is redacted", () => {
    const out = redactSecrets("contact jöhn.müller@example.com now");
    assert.ok(!out.includes("müller@example.com"), out);
    assert.ok(out.includes("<email>"), out);
});

check("C15g: negative control -- a bare ';' or '#' in ordinary prose (no key=value) is not over-redacted", () => {
    assert.strictEqual(redactSecrets("failed; retrying operation"), "failed; retrying operation");
    assert.strictEqual(redactSecrets("see section #intro for details"), "see section #intro for details");
});

check("C15h: non-ASCII email domain (IDN) is redacted", () => {
    const out = redactSecrets("contact user@例え.jp now");
    assert.ok(!out.includes("user@例え.jp"), out);
    assert.ok(out.includes("<email>"), out);
});

check("C15i: negative control -- '@' followed by non-dotted text (ASCII or not) is not treated as an email", () => {
    assert.strictEqual(redactSecrets("the user @mentioned something in chat"), "the user @mentioned something in chat");
    const out = redactSecrets("这是 @用户 的评论");
    assert.ok(!out.includes("<email>"), out);
});

if (failures > 0) {
    process.stdout.write(`\n${failures} check(s) failed\n`);
    process.exitCode = 1;
} else {
    process.stdout.write("\nall FailureClusters checks passed\n");
    process.exitCode = 0;
}
