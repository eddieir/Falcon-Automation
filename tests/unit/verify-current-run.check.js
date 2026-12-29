"use strict";
const assert = require("node:assert");
const { judge } = require("../../scripts/ci/verify-current-run");

const at = Date.parse("2026-01-01T00:00:00.000Z");
const text = (decision, runId = "2026-01-01T00:00:01.000Z") => JSON.stringify({ runId, strictDecision: { decision, runId } });

for (const [name, input, expected] of [
    ["current ALLOW", { code: 0, reportText: text("ALLOW") }, 0],
    ["native failure survives", { code: 1, reportText: text("ALLOW") }, 1],
    ["HOLD exit survives", { code: 3, reportText: text("HOLD") }, 3],
    ["killed run", { code: null, reportText: text("ALLOW") }, 1],
    ["no report", { code: 0, reportText: "" }, 3],
    ["earlier report", { code: 0, reportText: text("ALLOW", "2025-12-31T23:59:59.000Z") }, 3],
    ["exit 0 without ALLOW", { code: 0, reportText: text("HOLD") }, 3],
    ["legacy report", { code: 0, reportText: JSON.stringify({ runId: "2026-01-01T00:00:01.000Z" }) }, 3],
]) {
    assert.strictEqual(judge({ ...input, startedAt: at }), expected, name);
}
console.log("✅ verify-current-run: only a current ALLOW passes");
