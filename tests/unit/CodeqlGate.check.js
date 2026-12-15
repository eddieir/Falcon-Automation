"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { decide } = require("../../scripts/ci/codeql-dependabot-gate");
const { evaluateSarif } = require("../../scripts/ci/sarif-severity");

let passed = 0;
function test(name, fn) { fn(); passed++; process.stdout.write(`ok - ${name}\n`); }
const D = "dependabot[bot]";

test("human PR -> PASS but not applicable (no analysis claimed), even if matrix skipped", () => {
    const r = decide({ prAuthor: "alice", needsResults: ["skipped", "skipped"] });
    assert.deepStrictEqual([r.verdict, r.applicable], ["PASS", false]);
});
test("Dependabot all success -> PASS applicable", () => {
    const r = decide({ prAuthor: D, needsResults: ["success", "success"] });
    assert.deepStrictEqual([r.verdict, r.applicable], ["PASS", true]);
    assert.strictEqual(decide({ prAuthor: D, needsResults: "success" }).verdict, "PASS");
});
for (const bad of ["skipped", "failure", "cancelled"]) {
    test(`Dependabot with one ${bad} leg -> FAIL`, () => {
        assert.strictEqual(decide({ prAuthor: D, needsResults: ["success", bad] }).verdict, "FAIL");
        assert.strictEqual(decide({ prAuthor: D, needsResults: bad }).verdict, "FAIL");
    });
}
test("Dependabot with empty/missing results -> FAIL", () => {
    assert.strictEqual(decide({ prAuthor: D, needsResults: [] }).verdict, "FAIL");
    assert.strictEqual(decide({ prAuthor: D }).verdict, "FAIL");
});

const fx = (n) => fs.readFileSync(path.join(__dirname, "..", "fixtures", "sarif", `${n}.json`), "utf8");
test("fixture clean -> PASS", () => assert.strictEqual(evaluateSarif(fx("clean")).verdict, "PASS"));
test("fixture note-only -> FAIL (any unsuppressed finding blocks)", () => {
    const r = evaluateSarif(fx("note-only"));
    assert.deepStrictEqual([r.verdict, r.blocking, r.reported], ["FAIL", 1, 0]);
});
test("fixture warning (sev 5.0) -> FAIL", () => {
    const r = evaluateSarif(fx("warning"));
    assert.deepStrictEqual([r.verdict, r.blocking], ["FAIL", 1]);
});
test("fixture high (sev 8.1) -> FAIL, and a caller-supplied threshold cannot weaken it", () => {
    assert.strictEqual(evaluateSarif(fx("high")).verdict, "FAIL");
    assert.strictEqual(evaluateSarif(fx("high"), { minSecuritySeverity: 9 }).verdict, "FAIL");
    assert.strictEqual(evaluateSarif(fx("warning"), { minSecuritySeverity: 99 }).verdict, "FAIL");
});
test("fixture missing-level (no level, no severity) -> FAIL conservatively", () => {
    assert.strictEqual(evaluateSarif(fx("missing-level")).verdict, "FAIL");
});
test("fixture suppressed (accepted dismissal) -> PASS, counted suppressed", () => {
    const r = evaluateSarif(fx("suppressed"));
    assert.deepStrictEqual([r.verdict, r.suppressed, r.blocking], ["PASS", 1, 0]);
});
test("fixture malformed -> FAIL MALFORMED_SARIF", () => {
    assert.strictEqual(evaluateSarif(fx("malformed")).reason, "MALFORMED_SARIF");
});
test("missing/empty SARIF and no runs -> FAIL", () => {
    assert.strictEqual(evaluateSarif(undefined).reason, "MISSING_SARIF");
    assert.strictEqual(evaluateSarif("").verdict, "FAIL");
    assert.strictEqual(evaluateSarif('{"runs":[]}').reason, "NO_RUNS");
    assert.strictEqual(evaluateSarif("{}").verdict, "FAIL");
});
test("CLI exits 1 on a warning-only SARIF even with the old env override set", () => {
    const os = require("os");
    const { spawnSync } = require("child_process");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sarif-"));
    try {
        fs.writeFileSync(path.join(dir, "a.sarif"), fx("warning"));
        const env = { ...process.env, SARIF_MIN_SECURITY_SEVERITY: "9.9" };
        const r = spawnSync(process.execPath, [path.join(__dirname, "..", "..", "scripts", "ci", "sarif-severity.js"), dir], { env, encoding: "utf8" });
        assert.strictEqual(r.status, 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
process.stdout.write(`${passed} passed\n`);
