"use strict";
// T3: FALCON_REQUIRE_APPROVED_HEALS is on by default. A run whose pass rests
// on an unapproved heal must report PARTIAL and exit 1 unless the env var is
// explicitly set to "0". See docs/healed-results-review.md and CHANGELOG.md.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Report = require("../../src/core/ReportManager");
const { temp } = require("./helpers.cjs");

const UNAPPROVED_HEAL = { original: "#a", resolved: "[x]", tier: "LLM", trust: "pending" };

function runReport(extraEnv) {
  const cwd = process.cwd();
  const dir = temp();
  const oldCode = process.exitCode;
  const log = console.log;
  const hadEnv = Object.hasOwn(process.env, "FALCON_REQUIRE_APPROVED_HEALS");
  const oldEnv = process.env.FALCON_REQUIRE_APPROVED_HEALS;
  process.chdir(dir);
  console.log = () => {};
  if (extraEnv === undefined) delete process.env.FALCON_REQUIRE_APPROVED_HEALS;
  else process.env.FALCON_REQUIRE_APPROVED_HEALS = extraEnv;
  try {
    const manager = new Report();
    manager.startRun();
    const report = manager.generateReport({
      tests: [{ name: "a", status: "passed" }],
      healingEvents: [UNAPPROVED_HEAL],
    });
    return { report, exitCode: process.exitCode };
  } finally {
    console.log = log;
    process.chdir(cwd);
    process.exitCode = oldCode;
    if (hadEnv) process.env.FALCON_REQUIRE_APPROVED_HEALS = oldEnv;
    else delete process.env.FALCON_REQUIRE_APPROVED_HEALS;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("AC-3.1: unset FALCON_REQUIRE_APPROVED_HEALS + unapproved heal reports PARTIAL and exits 1", () => {
  const { report, exitCode } = runReport(undefined);
  assert.equal(report.result, "PARTIAL");
  assert.equal(exitCode, 1);
  assert.equal(report.summary.healedUnapproved, 1);
});

test("AC-3.2: FALCON_REQUIRE_APPROVED_HEALS=0 opts out and reports PASSED with exit 0", () => {
  const { report, exitCode } = runReport("0");
  assert.equal(report.result, "PASSED");
  assert.equal(exitCode, 0);
  assert.equal(report.summary.healedUnapproved, 1);
});

test("AC-3.3: a run with no heals is unaffected by the default (PASSED, exit 0)", () => {
  const cwd = process.cwd();
  const dir = temp();
  const oldCode = process.exitCode;
  const log = console.log;
  const hadEnv = Object.hasOwn(process.env, "FALCON_REQUIRE_APPROVED_HEALS");
  const oldEnv = process.env.FALCON_REQUIRE_APPROVED_HEALS;
  delete process.env.FALCON_REQUIRE_APPROVED_HEALS;
  process.chdir(dir);
  console.log = () => {};
  try {
    const manager = new Report();
    manager.startRun();
    const report = manager.generateReport({ tests: [{ name: "a", status: "passed" }] });
    assert.equal(report.result, "PASSED");
    assert.equal(process.exitCode, 0);
    assert.equal(report.summary.healedUnapproved, undefined);
  } finally {
    console.log = log;
    process.chdir(cwd);
    process.exitCode = oldCode;
    if (hadEnv) process.env.FALCON_REQUIRE_APPROVED_HEALS = oldEnv;
    else delete process.env.FALCON_REQUIRE_APPROVED_HEALS;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
