"use strict";
// One decision, shown identically on every surface. The dashboard keeps its own
// copy of the formatting, so it is run here against the same blocks.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const Render = require("../../src/core/outcome/AllureDecision");

const html = fs.readFileSync(path.join(__dirname, "../../src/dashboard/index.html"), "utf8");
const source = html.slice(html.indexOf("  function decisionLines("), html.indexOf("  // ── Run panel (Phase 16)"));
const dashboardLines = vm.runInNewContext(`${source}; decisionLines`, { Number, Array });

const verification = (level, pass, fail) => ({ level, assertions: { required: pass + fail, pass, fail, inconclusive: 0, refused: 0, notTested: 0 } });
const decided = (decision, reasons) => ({ decision, reasons, expectationDigest: null, runId: "run-1" });

const GOLDEN = {
    ALLOW: Render.renderBlock(verification("BUSINESS_VERIFIED", 2, 0), decided("ALLOW", [])),
    HOLD: Render.renderBlock(verification("BUSINESS_VERIFIED", 1, 0), decided("HOLD", ["INCOMPLETE_EVIDENCE"])),
    BLOCK: Render.renderBlock(verification("FAILED", 1, 1), decided("BLOCK", ["ASSERTION_FAILED"])),
};

test("ALLOW, HOLD and BLOCK read the same in the terminal and on the dashboard", () => {
    for (const [decision, block] of Object.entries(GOLDEN)) {
        const shown = Array.from(dashboardLines(block));
        assert.deepStrictEqual(shown, Render.lines(block));
        assert.ok(shown[0].startsWith(`Release decision: ${decision}`));
    }
});

test("an absent or malformed block is unavailable everywhere, never ALLOW", () => {
    const bad = [undefined, null, {}, "ALLOW", { ...GOLDEN.ALLOW, decision: "PASS" }, { ...GOLDEN.ALLOW, level: "" },
        { ...GOLDEN.ALLOW, level: "FAILED" }, { ...GOLDEN.ALLOW, reasons: ["<b>x</b>"] }, { ...GOLDEN.ALLOW, counts: undefined }, { ...GOLDEN.ALLOW, counts: { required: -1 } }];
    for (const block of bad) {
        assert.deepStrictEqual(Render.lines(block), [Render.UNAVAILABLE]);
        assert.deepStrictEqual(Array.from(dashboardLines(block)), [Render.UNAVAILABLE]);
    }
});

test("the status region is announced to screen readers and reachable without a pointer", () => {
    assert.match(html, /id="release-decision" tabindex="0" role="status" aria-live="polite" aria-label="Release decision"/);
});

test("the Allure attachment carries the same lines", async () => {
    const got = [];
    await Render.attach({ attach: async (name, options) => got.push([name, options.body]) }, { strictDecision: GOLDEN.BLOCK });
    assert.deepStrictEqual(got, [["release-decision", Render.lines(GOLDEN.BLOCK).join("\n")]]);
});
