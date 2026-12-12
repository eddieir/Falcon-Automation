"use strict";

/** Issue 165: help, unknown flags and a missing --url must never launch a browser or dashboard. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { root, temp } = require("./helpers.cjs");

function run(t, args) {
  const dir = temp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, "launched");
  const child = spawnSync(
    process.execPath,
    ["--require", path.join(root, "tests/fixtures/cli-preload.cjs"), path.join(root, "falcon.js"), ...args],
    { cwd: dir, env: { ...process.env, CI: "", FALCON_RUN_HISTORY: "off", FALCON_FIXTURE_MODE: "success", FALCON_LAUNCH_MARKER: marker }, encoding: "utf8", timeout: 8000 },
  );
  assert.equal(child.error, undefined);
  assert.equal(fs.existsSync(marker), false, "no browser may launch");
  assert.doesNotMatch(child.stdout, /localhost:3000|saucedemo/);
  return { status: child.status, out: child.stdout + child.stderr };
}

for (const args of [["--help"], ["-h"], ["--url=http://fixture.test/", "--help"]]) {
  test(`${args.join(" ")} prints usage and exits 0`, (t) => {
    const r = run(t, args);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /^Usage: node falcon\.js/);
  });
}

for (const [args, message] of [
  [["--url=http://fixture.test/", "--max-page=5"], /Unknown option "--max-page"/],
  [["http://fixture.test/"], /Unexpected argument/],
  [["--url", "http://fixture.test/"], /--url requires a value/],
  [["--url="], /--url requires a value/],
  [["--url=http://fixture.test/", "--single-page=true"], /takes no value/],
  [[], /--url=<url> is required/],
  [["--no-dashboard"], /--url=<url> is required/],
]) {
  test(`${args.join(" ") || "no arguments"} exits 2`, (t) => {
    const r = run(t, args);
    assert.equal(r.status, 2, r.out);
    assert.match(r.out, message);
  });
}

test("every flag named in the usage text is accepted", () => {
  const { USAGE, unknownArgError } = require("../../src/core/CliArgs");
  for (const [, flag, eq] of USAGE.split("Run  ")[1].matchAll(/(--[a-z][a-z-]*)(=?)/g)) {
    if (flag === "--name" || flag === "--help") continue;
    assert.equal(unknownArgError([eq ? `${flag}=x` : flag]), null, flag);
  }
});
