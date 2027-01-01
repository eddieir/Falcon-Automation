"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const { root, temp } = require("./helpers.cjs");

const ReporterPath = path.join(root, "src/core/integration/Reporter.js");
const Reporter = require(ReporterPath);
const shimPath = path.join(root, "reporter.js");

function failedResult(overrides = {}) {
  return {
    status: "failed",
    retry: 0,
    errors: [{ message: "locator.click: Timeout 1500ms exceeded.\nlocator('#password')", stack: "Error\n  at a\n  at b" }],
    attachments: [],
    ...overrides,
  };
}
function fakeTest(overrides = {}) {
  return { id: "t1", title: "a test", parent: { project: () => ({ name: "demo" }) }, ...overrides };
}

test("reporter.js shim re-exports the integration Reporter", () => {
  assert.equal(require(shimPath), Reporter);
});

test("package.json files include reporter.js", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  assert.ok(pkg.files.includes("reporter.js"));
});

test("loading Reporter.js never requires AIHealer, Dashboard, openai or pg", () => {
  const seen = [];
  const Module_ = Module;
  const origResolve = Module_._resolveFilename;
  Module_._resolveFilename = function (request, ...rest) {
    seen.push(request);
    return origResolve.call(this, request, ...rest);
  };
  try {
    delete require.cache[ReporterPath];
    require(ReporterPath);
  } finally {
    Module_._resolveFilename = origResolve;
  }
  const forbidden = seen.filter((r) => /AIHealer|dashboard|[\\/]Dashboard|^openai$|^pg$/i.test(r));
  assert.deepEqual(forbidden, [], `Reporter.js top-level load pulled in forbidden modules: ${forbidden.join(", ")}`);
});

test("onEnd returns undefined and reporter does not print to stdio", async () => {
  const dir = temp();
  const reporter = new Reporter({ outputDir: path.join(dir, "out") });
  reporter.onTestEnd(fakeTest(), failedResult());
  const result = await reporter.onEnd();
  assert.equal(result, undefined);
  assert.equal(reporter.printsToStdio(), false);
});

test("writes a versioned envelope with bounded, redacted failure data", async () => {
  const dir = temp();
  const outputDir = path.join(dir, "out");
  const reporter = new Reporter({ outputDir });
  reporter.onTestEnd(fakeTest({ id: "ok1", outcome: () => "expected" }), { status: "passed", retry: 0 });
  reporter.onTestEnd(fakeTest({ id: "sk1", outcome: () => "skipped" }), { status: "skipped", retry: 0 });
  reporter.onTestEnd(fakeTest({ id: "f1", outcome: () => "unexpected" }), failedResult({
    errors: [{ message: "expected password=sekret1234 to be hidden\nBearer abc.def.ghijklmno\n?token=xyz123456789", stack: Array.from({ length: 20 }, (_, i) => `  at frame${i}`).join("\n") }],
  }));
  await reporter.onEnd();

  const file = fs.readdirSync(outputDir).find((f) => f.startsWith("run-"));
  assert.ok(file, "expected a run-<id>.json file to be written");
  const envelope = JSON.parse(fs.readFileSync(path.join(outputDir, file), "utf8"));

  assert.equal(envelope.schema, "falcon.observer/1");
  assert.ok(typeof envelope.falconVersion === "string");
  assert.ok(typeof envelope.playwrightVersion === "string");
  assert.ok(typeof envelope.generatedAt === "string");
  assert.deepEqual(envelope.summary, { passed: 1, failed: 1, skipped: 1, flaky: 0 });
  assert.equal(envelope.failures.length, 1);

  const f = envelope.failures[0];
  assert.equal(f.testId, "f1");
  assert.equal(f.domContext, "unavailable");
  assert.deepEqual(f.evidence, []);
  assert.equal(f.proposal.state, "none"); // Reporter never guesses an identity key
  assert.ok(Buffer.byteLength(f.message, "utf8") <= 2048);
  assert.ok(f.stack.split("\n").length <= 10);

  const whole = JSON.stringify(envelope);
  assert.ok(!/password=sekret1234/.test(whole), "sentinel password leaked unredacted");
  assert.ok(!/Bearer abc\.def\.ghijklmno/.test(whole), "sentinel bearer token leaked unredacted");
  assert.ok(!/token=xyz123456789/.test(whole), "sentinel query token leaked unredacted");
});

test("flaky counted when a passing retry follows an earlier attempt", async () => {
  const dir = temp();
  const reporter = new Reporter({ outputDir: path.join(dir, "out") });
  const t = fakeTest({ outcome: () => "flaky" });
  reporter.onTestEnd(t, failedResult());
  reporter.onTestEnd(t, { status: "passed", retry: 1 });
  await reporter.onEnd();
  assert.deepEqual(reporter._summary(), { passed: 0, failed: 0, skipped: 0, flaky: 1 });
  assert.equal(reporter._failures.length, 1);
});

test("an onTestEnd throw is swallowed; exit-code-relevant counts stay intact", () => {
  const reporter = new Reporter({ outputDir: temp() });
  const poison = { get status() { throw new Error("boom"); } };
  assert.doesNotThrow(() => reporter.onTestEnd(fakeTest(), poison));
  reporter.onTestEnd(fakeTest({ id: "t2", outcome: () => "expected" }), { status: "passed", retry: 0 });
  assert.equal(reporter._summary().passed, 1);
});

test("attachments are folded as metadata only — never bytes or a raw path", async () => {
  const dir = temp();
  const body = Buffer.from("some screenshot bytes");
  const reporter = new Reporter({ outputDir: path.join(dir, "out") });
  reporter.onTestEnd(fakeTest(), failedResult({
    attachments: [{ name: "screenshot", contentType: "image/png", body }],
  }));
  await reporter.onEnd();
  const meta = reporter._failures[0].attachments[0];
  assert.deepEqual(Object.keys(meta).sort(), ["contentType", "name", "sha256", "size"]);
  const whole = JSON.stringify(reporter._failures);
  assert.ok(!whole.includes(body.toString("utf8")), "raw attachment bytes leaked into stored failure data");
});

test("falcon-target-evidence attachment is folded into evidence[] only when the key set matches exactly and origin is allowed", async () => {
  const dir = temp();
  const reporter = new Reporter({ outputDir: path.join(dir, "out"), allowedOrigins: ["https://allowed.test"] });

  const good = { tag: "input", role: "textbox", accessibleNameHash: "a".repeat(64), attrNames: ["id"], origin: "https://allowed.test" };
  const extraKey = { ...good, extra: "nope" };
  const disallowedOrigin = { ...good, origin: "https://not-allowed.test" };

  reporter.onTestEnd(fakeTest({ id: "e1" }), failedResult({
    attachments: [{ name: "falcon-target-evidence", body: Buffer.from(JSON.stringify(good)) }],
  }));
  reporter.onTestEnd(fakeTest({ id: "e2" }), failedResult({
    attachments: [{ name: "falcon-target-evidence", body: Buffer.from(JSON.stringify(extraKey)) }],
  }));
  reporter.onTestEnd(fakeTest({ id: "e3" }), failedResult({
    attachments: [{ name: "falcon-target-evidence", body: Buffer.from(JSON.stringify(disallowedOrigin)) }],
  }));
  await reporter.onEnd();

  const byId = Object.fromEntries(reporter._failures.map((f) => [f.testId, f]));
  assert.deepEqual(byId.e1.evidence, [good]);
  assert.equal(byId.e1.domContext, "captured");
  assert.deepEqual(byId.e2.evidence, [], "extra key must not be folded");
  assert.equal(byId.e2.domContext, "unavailable");
  assert.deepEqual(byId.e3.evidence, [], "disallowed origin must not be folded");
});

test("a write failure to a read-only destination only logs a warning and never throws", async () => {
  const dir = temp();
  const outputDir = path.join(dir, "readonly-out");
  fs.mkdirSync(outputDir, { mode: 0o500 });
  const reporter = new Reporter({ outputDir });
  reporter.onTestEnd(fakeTest(), failedResult());
  await assert.doesNotReject(() => reporter.onEnd());
  fs.chmodSync(outputDir, 0o700);
});

test("a symlinked output directory is refused, not followed", async () => {
  const dir = temp();
  const real = path.join(dir, "real-out");
  const link = path.join(dir, "link-out");
  fs.mkdirSync(real);
  fs.symlinkSync(real, link);
  const reporter = new Reporter({ outputDir: link });
  reporter.onTestEnd(fakeTest(), failedResult());
  await reporter.onEnd();
  assert.deepEqual(fs.readdirSync(real), [], "reporter must not write through a symlinked output directory");
});

test("two reporter instances (two runs) never share an output file", async () => {
  const dir = temp();
  const outputDir = path.join(dir, "out");
  const a = new Reporter({ outputDir });
  const b = new Reporter({ outputDir });
  a.onTestEnd(fakeTest(), failedResult());
  b.onTestEnd(fakeTest(), failedResult());
  await Promise.all([a.onEnd(), b.onEnd()]);
  const files = fs.readdirSync(outputDir).filter((f) => f.startsWith("run-"));
  assert.equal(files.length, 2);
});

test("an endless, linked or oversized attachment path is never read", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-attach-"));
  fs.writeFileSync(path.join(dir, "small"), "x");
  fs.symlinkSync(path.join(dir, "small"), path.join(dir, "link"));
  const Reporter = require(path.join(root, "src/core/integration/Reporter.js"));
  const reporter = new Reporter({ outputDir: path.join(dir, "out") });
  reporter.onTestEnd({ id: "t", title: "t" }, { status: "failed", errors: [], attachments: [
    { name: "falcon-target-evidence", path: "/dev/zero" },
    { name: "linked", path: path.join(dir, "link") },
    { name: "plain", path: path.join(dir, "small") },
  ] });
  const [zero, link, plain] = reporter._failures[0].attachments;
  assert.deepEqual([zero.sha256, link.sha256], [null, null]);
  assert.match(plain.sha256, /^[0-9a-f]{64}$/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("database URLs, cookies, key prefixes and emails are redacted", () => {
  const Reporter = require(path.join(root, "src/core/integration/Reporter.js"));
  const reporter = new Reporter({});
  const secrets = ["p4ss@db", "sid=abc123def", "ghp_ABCDEFGHIJKLMNOP1234", "AKIAABCDEFGHIJKLMNOP", "sk-ant-abc12345", "jane@example.com"];
  reporter.onTestEnd({ id: "t", title: "as jane@example.com" }, { status: "failed", attachments: [],
    errors: [{ message: "postgres://u:p4ss@db/x\nCookie: sid=abc123def\nghp_ABCDEFGHIJKLMNOP1234 AKIAABCDEFGHIJKLMNOP sk-ant-abc12345" }] });
  const stored = JSON.stringify(reporter._failures);
  for (const secret of secrets) assert.ok(!stored.includes(secret), secret);
});

test("a huge error message cannot stall the run", () => {
  const Reporter = require(path.join(root, "src/core/integration/Reporter.js"));
  const reporter = new Reporter({});
  const started = Date.now();
  for (const unit of ["a", "a.", "a@", "cookie:"]) {
    reporter.onTestEnd({ id: "t", title: "t" }, { status: "failed", attachments: [], errors: [{ message: unit.repeat(200000) + "@", stack: unit.repeat(200000) }] });
  }
  assert.ok(Date.now() - started < 5000, `${Date.now() - started} ms`);
});

test("URL query redaction is unchanged and stays fast on repeated URLs", () => {
  const { redactText } = require("../../src/core/parallel/Schemas");
  assert.equal(redactText("see https://a.test/p?q=1#f and http://b.test/x"), "see https://a.test/p and http://b.test/x");
  const start = Date.now();
  for (let i = 0; i < 50; i++) redactText("http://".repeat(2340));
  assert.ok(Date.now() - start < 1000, `took ${Date.now() - start} ms`);
});

test("playwrightVersion comes from FullConfig.version passed to onBegin, not from Falcon's own resolved playwright", async () => {
  const dir = temp();
  const reporter = new Reporter({ outputDir: path.join(dir, "out") });
  reporter.onBegin({ version: "1.65.2" });
  reporter.onTestEnd(fakeTest(), failedResult());
  await reporter.onEnd();
  const file = fs.readdirSync(path.join(dir, "out")).find((f) => f.startsWith("run-"));
  const envelope = JSON.parse(fs.readFileSync(path.join(dir, "out", file), "utf8"));
  assert.equal(envelope.playwrightVersion, "1.65.2");
});

test("playwrightVersion defaults to unknown when onBegin is never called", async () => {
  const dir = temp();
  const reporter = new Reporter({ outputDir: path.join(dir, "out") });
  reporter.onTestEnd(fakeTest(), failedResult());
  await reporter.onEnd();
  const file = fs.readdirSync(path.join(dir, "out")).find((f) => f.startsWith("run-"));
  const envelope = JSON.parse(fs.readFileSync(path.join(dir, "out", file), "utf8"));
  assert.equal(envelope.playwrightVersion, "unknown");
});

test("onBegin rejects malformed, oversized, non-string or throwing-getter config.version", () => {
  const reporter = new Reporter({ outputDir: temp() });
  const bad = [
    { version: "not-a-version" },
    { version: "1.2" },
    { version: "1.2.3.".repeat(10) + "0" }, // over 32 chars
    { version: 165 },
    { version: null },
    { get version() { throw new Error("boom"); } },
    null,
    undefined,
  ];
  for (const config of bad) {
    reporter._playwrightVersion = "1.65.2"; // poison it so a no-op wouldn't accidentally pass
    assert.doesNotThrow(() => reporter.onBegin(config));
    assert.equal(reporter._playwrightVersion, "unknown");
  }
});

test("onBegin called twice (repeated input) always resets from the latest config", () => {
  const reporter = new Reporter({ outputDir: temp() });
  reporter.onBegin({ version: "1.65.2" });
  assert.equal(reporter._playwrightVersion, "1.65.2");
  reporter.onBegin({ version: "bogus" });
  assert.equal(reporter._playwrightVersion, "unknown");
  reporter.onBegin({ version: "1.66.1-beta" });
  assert.equal(reporter._playwrightVersion, "1.66.1-beta");
});

test("a proposal lookup that throws after an identity was found reads as unavailable, not none", () => {
  const Review = require("../../src/core/integration/ReviewCli");
  const saved = Review.loadProposalsReadOnly;
  Review.loadProposalsReadOnly = () => { throw new Error("boom"); };
  try {
    const reporter = new Reporter({ outputDir: temp() });
    reporter._identityKey = () => "key";
    assert.equal(reporter._propose({}).state, "unavailable");
  } finally {
    Review.loadProposalsReadOnly = saved;
  }
});
