"use strict";
/**
 * Corner cases for the observation code (Reporter, Observation, ReviewCli,
 * Preflight, falcon.js preflight/proposals, TargetFixture load/consumers).
 * Browser cases live in observer-corners.spec.js. Failing tests here are
 * recorded defects, not flakes: do not weaken them.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, spawn, fork } = require("node:child_process");
const { root, temp } = require("./helpers.cjs");

const Reporter = require("../../src/core/integration/Reporter");
const Observation = require("../../src/core/integration/Observation");
const ReviewCli = require("../../src/core/integration/ReviewCli");
const { buildIdentity } = require("../../src/core/locator/LocatorIdentity");

const FALCON = path.join(root, "falcon.js");
const ORIGIN = "https://obs.test";
const rm = (t, dir) => t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

// ── in-process helpers ─────────────────────────────────────────────────────
function fakeTest({ id = "t1", title = "a test", outcome = "unexpected", expectedStatus = "passed", project = "chromium" } = {}) {
  return { id, title, expectedStatus, outcome: () => outcome, parent: { project: () => ({ name: project }) } };
}
const res = (o = {}) => ({ status: "failed", retry: 0, errors: [{ message: "boom", stack: "Error: boom\n    at x" }], attachments: [], ...o });
const keyFor = (pathname = "/p", selector = "#old", origin = ORIGIN) =>
  buildIdentity({ url: `${origin}${pathname}`, action: "click", originalSelector: selector, env: {} }).key;
const idAttach = (key) => ({ name: "falcon-target-identity", contentType: "application/json", body: Buffer.from(JSON.stringify({ key })) });

function storeEntry({ selector = "#old", trust = "unproven", approved = null, pending = true, firstSeen, lastSeen } = {}) {
  const now = new Date().toISOString();
  return {
    identity: { schemaVersion: 1, applicationId: ORIGIN, origin: ORIGIN, pathname: "/p", action: "click", originalSelector: selector },
    approvedAlternative: approved, decisionHistory: [], trust,
    signature: { schemaVersion: 1, capturedAt: now, tagName: "button", role: null, accessibleNameApprox: null, attributes: {}, structuralPath: ["body"], textApprox: null, boundingBoxBucket: null },
    pendingCandidate: pending ? { proposalId: "p1", selector: `${selector}-fixed`, contributions: { attribute: 1 }, margin: 0.2, runnerUp: null, evidence: {}, alternativesConsidered: [], occurrences: 1, firstSeen: firstSeen || now, lastSeen: lastSeen || now } : null,
    firstSeen: firstSeen || now, lastSeen: lastSeen || now, revocationHistory: [],
  };
}
function writeStore(dir, entries, extra = {}) {
  const file = path.join(dir, "locator_memory.json");
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, salt: "x", saltFingerprint: "y", saltSource: "file", entries, legacy: {}, rejections: [], ...extra }));
  return file;
}
async function observe(opts, runs) {
  const dir = opts.outputDir || temp();
  const r = new Reporter({ outputDir: dir, allowedOrigins: [ORIGIN], ...opts });
  r.onBegin();
  for (const [t, result] of runs) r.onTestEnd(t, result);
  const ret = await r.onEnd();
  const files = fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? fs.readdirSync(dir).filter((f) => f.startsWith("run-")) : [];
  const reports = files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")));
  return { dir, ret, files, report: reports[0], reports };
}
const proposalFor = async (store, key, extraOpts = {}) => {
  const { report } = await observe({ memoryPath: store, ...extraOpts }, [[fakeTest(), res({ attachments: [idAttach(key)] })]]);
  return report.failures[0].proposal;
};

// ── D1.1 summary and failure semantics (fake lifecycle) ────────────────────
test("retries: fail-then-pass is one flaky test, one failure row with retry 0", async (t) => {
  const tt = fakeTest({ outcome: "flaky" });
  const { dir, report } = await observe({}, [[tt, res({ retry: 0 })], [tt, res({ status: "passed", retry: 1, errors: [] })]]);
  rm(t, dir);
  assert.deepEqual(report.summary, { passed: 0, failed: 0, skipped: 0, flaky: 1 });
  assert.equal(report.failures.length, 1);
  assert.equal(report.failures[0].retry, 0);
});

test("retries: fail on every attempt is ONE failed test, a failure row per attempt", async (t) => {
  const tt = fakeTest({ outcome: "unexpected" });
  const { dir, report } = await observe({}, [[tt, res({ retry: 0 })], [tt, res({ retry: 1 })], [tt, res({ retry: 2 })]]);
  rm(t, dir);
  assert.equal(report.summary.failed, 1);
  assert.deepEqual(report.failures.map((f) => f.retry), [0, 1, 2]);
});

test("test.fail(): failing as expected is not reported; passing unexpectedly is a failed test", async (t) => {
  const ok = fakeTest({ id: "a", outcome: "expected", expectedStatus: "failed" });
  const bad = fakeTest({ id: "b", outcome: "unexpected", expectedStatus: "failed" });
  const { dir, report } = await observe({}, [[ok, res()], [bad, res({ status: "passed", errors: [] })]]);
  rm(t, dir);
  assert.deepEqual(report.failures.map((f) => f.testId), ["b"]);
  assert.deepEqual(report.summary, { passed: 1, failed: 1, skipped: 0, flaky: 0 });
});

test("skipped and passed attempts produce no failure rows and are counted", async (t) => {
  const { dir, report } = await observe({}, [
    [fakeTest({ id: "s", outcome: "skipped" }), res({ status: "skipped", errors: [] })],
    [fakeTest({ id: "p", outcome: "expected" }), res({ status: "passed", errors: [] })],
  ]);
  rm(t, dir);
  assert.deepEqual(report.summary, { passed: 1, failed: 0, skipped: 1, flaky: 0 });
  assert.equal(report.failures.length, 0);
});

test("interrupted attempts are recorded and the envelope is still written", async (t) => {
  const { dir, report } = await observe({}, [[fakeTest({ outcome: "unexpected" }), res({ status: "interrupted" })]]);
  rm(t, dir);
  assert.equal(report.failures[0].errorClass, "assertion");
  assert.equal(report.schema, "falcon.observer/1");
});

test("timedOut is classified timeout; an ASSERTION that merely mentions the word timeout is not", async (t) => {
  const { dir, report } = await observe({}, [
    [fakeTest({ id: "1" }), res({ status: "timedOut", errors: [{ message: "Test timeout of 30000ms exceeded." }] })],
    [fakeTest({ id: "2" }), res({ errors: [{ message: "expect(received).toHaveText(expected)\nExpected: 'Request timeout'\nReceived: 'OK'" }] })],
  ]);
  rm(t, dir);
  assert.equal(report.failures[0].errorClass, "timeout");
  // DEFECT (P3): /timeout/i on the raw message misclassifies an assertion about a label.
  assert.equal(report.failures[1].errorClass, "assertion");
});

test("empty / missing / odd errors, results and tests never throw and still write a valid envelope", async (t) => {
  const r = new Reporter({ outputDir: temp(), allowedOrigins: [] });
  const { dir } = { dir: r._outputDir };
  rm(t, dir);
  const cases = [
    [fakeTest(), res({ errors: [] })], [fakeTest(), { status: "failed" }], [fakeTest(), { status: "failed", errors: null, error: { message: 5 } }],
    [fakeTest(), res({ errors: [null] })], [undefined, res()], [null, null], [{}, { status: "timedOut" }], [fakeTest(), { status: "failed", errors: [{ message: { a: 1 }, stack: 7 }], retry: "x", attachments: "no" }],
  ];
  for (const [a, b] of cases) assert.doesNotThrow(() => r.onTestEnd(a, b));
  assert.equal(await r.onEnd(), undefined);
  const file = fs.readdirSync(dir).find((f) => f.startsWith("run-"));
  const report = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
  assert.ok(report.failures.length >= 5);
  for (const f of report.failures) { assert.equal(typeof f.message, "string"); assert.equal(f.retry >= 0, true); }
});

test("constructor tolerates null/odd options", () => {
  for (const o of [null, undefined, 5, "x", [], { outputDir: 5, allowedOrigins: "x", memoryPath: {} }]) assert.doesNotThrow(() => new Reporter(o));
  assert.equal(new Reporter().printsToStdio(), false);
});

test("reporter hooks never write to stdout or stderr on the happy path (separate process)", (t) => {
  const dir = temp(); rm(t, dir);
  const body = `const R=require(${JSON.stringify(path.join(root, "reporter.js"))});const r=new R({outputDir:${JSON.stringify(dir)}});
    r.onBegin();r.onTestEnd({id:"a",title:"t",outcome:()=>"unexpected",expectedStatus:"passed"},{status:"failed",errors:[{message:"password=hunter2"}]});r.onEnd();`;
  const out = spawnSync(process.execPath, ["-e", body], { encoding: "utf8", cwd: dir });
  assert.deepEqual([out.status, out.stdout, out.stderr], [0, "", ""]);
});

test("a failed write warning stays out of stdout (printsToStdio is false; CI consoles must stay clean)", (t) => {
  const dir = temp(); rm(t, dir);
  fs.writeFileSync(path.join(dir, "blocker"), "x");
  const body = `const R=require(${JSON.stringify(path.join(root, "reporter.js"))});const r=new R({outputDir:${JSON.stringify(path.join(dir, "blocker", "o"))}});
    r.onTestEnd({id:"a",title:"t",outcome:()=>"unexpected",expectedStatus:"passed"},{status:"failed",errors:[{message:"x"}]});r.onEnd();`;
  const out = spawnSync(process.execPath, ["-e", body], { encoding: "utf8", cwd: dir });
  assert.equal(out.status, 0);
  // Recorded observation (P3): Logger.warning prints to the console; message is redacted but not silent.
  assert.equal(out.stdout, "", "reporter warning leaked to stdout: " + out.stdout.slice(0, 120));
});

// ── D1.2 huge / unicode / secrets / caps ───────────────────────────────────
test("huge message: secrets before the cut are redacted, bytes after the cut never stored, size bounded", async (t) => {
  const msg = `ghp_${"a".repeat(30)} user@example.com Cookie: sid=abc\n${"x".repeat(20000)} ghp_${"b".repeat(30)}`;
  const { dir, report } = await observe({}, [[fakeTest(), res({ errors: [{ message: msg, stack: msg }] })]]);
  rm(t, dir);
  const raw = JSON.stringify(report);
  assert.doesNotMatch(raw, /ghp_[ab]{10}/);
  assert.doesNotMatch(raw, /user@example\.com|sid=abc/);
  assert.ok(report.failures[0].message.length <= 2048);
  assert.ok(report.failures[0].stack.split("\n").length <= 10);
});

test("secret straddling the 16384-char input cut is not stored in clear", async (t) => {
  const msg = `${"x".repeat(16384 - 20)}ghp_${"c".repeat(40)}`;
  const { dir, report } = await observe({}, [[fakeTest(), res({ errors: [{ message: msg, stack: msg }] })]]);
  rm(t, dir);
  assert.doesNotMatch(JSON.stringify(report), /ghp_c{5}/);
});

test("unicode: truncation never leaves a lone surrogate in message, title or locatorText", async (t) => {
  const emoji = "a" + "😀".repeat(1500);
  const title = "b" + "😀".repeat(300);
  const loc = `locator('${"a" + "😀".repeat(300)}') failed`;
  const { dir, report } = await observe({}, [[fakeTest({ title }), res({ errors: [{ message: emoji + loc, stack: emoji }] })]]);
  rm(t, dir);
  const f = report.failures[0];
  // DEFECT (P3): slice() on UTF-16 units splits a surrogate pair.
  for (const k of ["message", "title", "stack", "locatorText"]) assert.equal(String(f[k]).isWellFormed(), true, `${k} has a lone surrogate`);
});

test("500-failure cap: bounded rows, truncated flag, fast", async (t) => {
  const runs = Array.from({ length: 650 }, (_, i) => [fakeTest({ id: `t${i}` }), res({ errors: [{ message: `locator('#a${i}') ${"y".repeat(500)}` }] })]);
  const started = Date.now();
  const { dir, report } = await observe({}, runs);
  rm(t, dir);
  assert.equal(report.failures.length, 500);
  assert.equal(report.truncated, true);
  assert.equal(report.summary.failed, 650);
  assert.ok(Date.now() - started < 8000);
});

test("LOCATOR_PATTERN: unterminated locator( repeated to the cap is not quadratic", async (t) => {
  const msg = "locator('".repeat(2500) + "a".repeat(100);
  const started = Date.now();
  const { dir, report } = await observe({}, [[fakeTest(), res({ errors: [{ message: msg }] })]]);
  rm(t, dir);
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started}ms`);
  assert.equal(report.failures[0].locatorText, null);
});

test("locator text is redacted and capped at 300 chars", async (t) => {
  const { dir, report } = await observe({}, [[fakeTest(), res({ errors: [{ message: `locator('[data-x="ghp_${"d".repeat(30)}"] ${"z".repeat(500)}') not found` }] })]]);
  rm(t, dir);
  assert.ok(report.failures[0].locatorText.length <= 300);
  assert.doesNotMatch(report.failures[0].locatorText, /ghp_d/);
});

test("project name is carried; a throwing project() leaves it blank", async (t) => {
  const bad = fakeTest({ id: "x" }); bad.parent.project = () => { throw new Error("no"); };
  const { dir, report } = await observe({}, [[fakeTest({ id: "a", project: "firefox" }), res()], [bad, res()]]);
  rm(t, dir);
  assert.deepEqual(report.failures.map((f) => f.project), ["firefox", ""]);
});

test("same test id in two projects keeps two distinct tests only when ids differ; same id collapses (documented by Playwright id scheme)", async (t) => {
  const { dir, report } = await observe({}, [[fakeTest({ id: "a", project: "p1" }), res()], [fakeTest({ id: "b", project: "p2" }), res()]]);
  rm(t, dir);
  assert.equal(report.summary.failed, 2);
  assert.deepEqual(report.failures.map((f) => f.project), ["p1", "p2"]);
});

// ── attachments ────────────────────────────────────────────────────────────
test("attachment metadata: symlink, directory, oversize, FIFO, missing, caps, redacted names", async (t) => {
  const dir = temp(); rm(t, dir);
  const secret = path.join(dir, "secret.txt"); fs.writeFileSync(secret, "TOPSECRET-BYTES");
  const link = path.join(dir, "link.txt"); fs.symlinkSync(secret, link);
  const big = path.join(dir, "big.bin"); fs.writeFileSync(big, Buffer.alloc(5000, 1));
  const fifo = path.join(dir, "fifo");
  const mk = spawnSync("mkfifo", [fifo]);
  const atts = [
    { name: "link", path: link, contentType: "text/plain" }, { name: "dir", path: dir, contentType: "x" },
    { name: "big", path: big, contentType: "x" }, { name: "missing", path: path.join(dir, "nope"), contentType: "x" },
    { name: `tok ghp_${"e".repeat(30)}`, body: Buffer.from("hi"), contentType: "text/plain" },
    ...(mk.status === 0 ? [{ name: "fifo", path: fifo, contentType: "x" }] : []),
    ...Array.from({ length: 30 }, (_, i) => ({ name: `n${i}`, body: Buffer.from("x"), contentType: "x" })),
    null, { name: 5 },
  ];
  const started = Date.now();
  const out = await observe({}, [[fakeTest(), res({ attachments: atts })]]);
  rm(t, out.dir);
  assert.ok(Date.now() - started < 5000, "FIFO must not block");
  const a = out.report.failures[0].attachments;
  assert.equal(a.length, 20);
  assert.equal(a.find((x) => x.name === "link").sha256, null, "symlink must not be read");
  assert.equal(a.find((x) => x.name === "dir").sha256, null);
  assert.equal(a.find((x) => x.name === "big").sha256, null);
  assert.equal(a.find((x) => x.name === "big").size, 5000);
  assert.doesNotMatch(JSON.stringify(out.report), /TOPSECRET|ghp_e|\/var\/|\/tmp\//);
});

test("evidence: only the exact key set, allowed origin, allowlisted attrs, <=5 entries", async (t) => {
  const good = { tag: "button", role: null, accessibleNameHash: "abc", attrNames: ["id"], origin: ORIGIN };
  const mk = (rec, body) => ({ name: "falcon-target-evidence", contentType: "application/json", body: body ?? Buffer.from(JSON.stringify(rec)) });
  const atts = [
    mk(good), mk({ ...good, extra: 1 }), mk({ ...good, origin: "https://evil.test" }), mk({ ...good, attrNames: ["onclick-secret"] }),
    mk({ ...good, role: "r".repeat(129) }), mk(null, Buffer.from("not json")), mk(null, Buffer.from("[1,2]")), mk(null, Buffer.from("null")),
    mk(null, Buffer.alloc(5000, 32)), mk({ tag: "a" }), mk({ ...good, attrNames: "id" }), mk({ ...good, tag: 5 }),
    ...Array.from({ length: 9 }, () => mk(good)),
  ];
  const { dir, report } = await observe({}, [[fakeTest(), res({ attachments: atts })]]);
  rm(t, dir);
  const f = report.failures[0];
  assert.equal(f.evidence.length, 5);
  assert.ok(f.evidence.every((e) => e.origin === ORIGIN && e.tag === "button"));
  assert.equal(f.domContext, "captured");
});

test("evidence with no allowed origins configured is never folded", async (t) => {
  const rec = { tag: "b", role: null, accessibleNameHash: null, attrNames: [], origin: ORIGIN };
  const { dir, report } = await observe({ allowedOrigins: undefined }, [[fakeTest(), res({ attachments: [{ name: "falcon-target-evidence", body: Buffer.from(JSON.stringify(rec)) }] })]]);
  rm(t, dir);
  assert.deepEqual(report.failures[0].evidence, []);
  assert.equal(report.failures[0].domContext, "unavailable");
});

// ── proposals through the reporter ─────────────────────────────────────────
test("proposal states: pending, approved, stale, refused, none", async (t) => {
  const dir = temp(); rm(t, dir);
  const old = new Date(Date.now() - 90 * 86400000).toISOString();
  const k = (p) => keyFor(p);
  const store = writeStore(dir, {
    [k("/pending")]: storeEntry(),
    [k("/approved")]: storeEntry({ trust: "trusted", approved: { selector: "#appr" } }),
    [k("/stale")]: storeEntry({ firstSeen: old, lastSeen: new Date().toISOString() }),
    [k("/refused")]: storeEntry({ trust: "revoked", approved: { selector: "#appr" } }),
    [k("/none")]: storeEntry({ pending: false }),
    [k("/unproven-approved")]: storeEntry({ trust: "unproven", approved: { selector: "#appr" }, pending: false }),
    [k("/both")]: storeEntry({ trust: "trusted", approved: { selector: "#appr" } }),
  });
  const get = async (p) => proposalFor(store, k(p));
  assert.equal((await get("/pending")).state, "pending");
  assert.equal((await get("/pending")).proposedSelector, "#old-fixed");
  assert.equal((await get("/approved")).state, "approved");
  assert.equal((await get("/approved")).proposedSelector, "#appr");
  assert.equal((await get("/stale")).state, "stale");
  assert.equal((await get("/refused")).state, "refused");
  assert.equal((await get("/none")).state, "none");
  assert.equal((await get("/unproven-approved")).state, "none", "unproven approvedAlternative is not evidence");
  assert.equal((await get("/both")).state, "approved", "approved wins over pending");
  assert.equal((await get("/not-in-store")).state, "none");
});

test("proposal store states: missing=none, corrupt/symlink/dir/schema/oversize=unavailable", async (t) => {
  const dir = temp(); rm(t, dir);
  const key = keyFor();
  assert.equal((await proposalFor(path.join(dir, "absent.json"), key)).state, "none");
  const bad = path.join(dir, "bad.json"); fs.writeFileSync(bad, "{not json");
  assert.equal((await proposalFor(bad, key)).state, "unavailable");
  const real = writeStore(dir, { [key]: storeEntry() });
  const link = path.join(dir, "link.json"); fs.symlinkSync(real, link);
  assert.equal((await proposalFor(link, key)).state, "unavailable");
  assert.equal((await proposalFor(dir, key)).state, "unavailable");
  const v2 = path.join(dir, "v2.json"); fs.writeFileSync(v2, JSON.stringify({ schemaVersion: 99, entries: {} }));
  assert.equal((await proposalFor(v2, key)).state, "unavailable");
  const huge = path.join(dir, "huge.json"); fs.writeFileSync(huge, `{"schemaVersion":1,"entries":{},"pad":"${"x".repeat(12 * 1024 * 1024)}"}`);
  assert.equal((await proposalFor(huge, key)).state, "unavailable");
  for (const body of ["null", "[]", "5", '{"schemaVersion":1,"entries":[]}', '{"schemaVersion":1}']) {
    const f = path.join(dir, "odd.json"); fs.writeFileSync(f, body);
    assert.ok(["none", "unavailable"].includes((await proposalFor(f, key)).state), body);
  }
});

test("deeply nested JSON in an entry never crashes the reporter or the loader", async (t) => {
  const dir = temp(); rm(t, dir);
  const n = 60000;
  const f = path.join(dir, "deep.json");
  fs.writeFileSync(f, `{"schemaVersion":1,"entries":{${JSON.stringify(keyFor())}:{"x":${"[".repeat(n)}${"]".repeat(n)}}}}`);
  let read;
  assert.doesNotThrow(() => { read = ReviewCli.loadProposalsReadOnly(f); }, "loader must return ok:false, not throw RangeError");
  assert.doesNotThrow(() => ReviewCli.loadProposalsReadOnly(f));
  const p = await proposalFor(f, keyFor());
  assert.ok(["none", "unavailable"].includes(p.state));
  void read;
});

test("a forged identity attachment: foreign origin, non-string, malformed, oversized are ignored (state none)", async (t) => {
  const dir = temp(); rm(t, dir);
  const store = writeStore(dir, { [keyFor("/p", "#old", "https://evil.test")]: storeEntry() });
  const att = (b) => [{ name: "falcon-target-identity", body: Buffer.from(b) }];
  const run = async (attachments) => (await observe({ memoryPath: store }, [[fakeTest(), res({ attachments })]])).report.failures[0].proposal.state;
  assert.equal(await run(att(JSON.stringify({ key: keyFor("/p", "#old", "https://evil.test") }))), "none");
  for (const body of ['{"key":5}', '{"key":null}', '{"key":"[1,2"}', "nope", '{"key":"[1,2,3]"}', '{"key":"{\\"2\\":\\"x\\"}"}', JSON.stringify({ key: "x".repeat(5000) })]) assert.equal(await run(att(body)), "none", body);
  assert.equal(await run([{ name: "falcon-target-identity", path: path.join(dir, "locator_memory.json") }]), "none", "path attachments are not trusted");
});

test("identity key with a token in the URL path is redacted in the report", async (t) => {
  const dir = temp(); rm(t, dir);
  const token = `ghp_${"k".repeat(30)}`;
  const key = keyFor(`/reset/${token}`);
  const store = writeStore(dir, { [key]: storeEntry() });
  const p = await proposalFor(store, key);
  assert.equal(p.state, "pending");
  assert.doesNotMatch(JSON.stringify(p), /ghp_k/);
});

test("warm and cold store: every failure in one run shares one snapshot (documented once-per-run)", async (t) => {
  const dir = temp(); rm(t, dir);
  const key = keyFor();
  const store = writeStore(dir, { [key]: storeEntry() });
  const r = new Reporter({ outputDir: path.join(dir, "out"), allowedOrigins: [ORIGIN], memoryPath: store });
  r.onTestEnd(fakeTest({ id: "1" }), res({ attachments: [idAttach(key)] }));
  fs.writeFileSync(store, JSON.stringify({ schemaVersion: 1, entries: {} }));
  r.onTestEnd(fakeTest({ id: "2" }), res({ attachments: [idAttach(key)] }));
  await r.onEnd();
  const rep = JSON.parse(fs.readFileSync(path.join(dir, "out", fs.readdirSync(path.join(dir, "out"))[0]), "utf8"));
  assert.deepEqual(rep.failures.map((f) => f.proposal.state), ["pending", "pending"]);
});

test("Observation.project: null/odd inputs, __proto__ key, throwing expiry", () => {
  assert.equal(Observation.project(null, null).state, "none");
  assert.equal(Observation.project({}, null).state, "none");
  assert.equal(Observation.project({ identityKey: "" }, null).state, "none");
  assert.equal(Observation.project({ identityKey: 5 }, { entries: new Map() }).state, "none");
  assert.equal(Observation.project({ identityKey: "k" }, { entries: {} }).state, "none");
  assert.equal(Observation.project({ identityKey: "k" }, { entries: new Map([["k", 5]]) }).state, "none");
  assert.equal(Observation.project({ identityKey: "__proto__" }, { entries: new Map([["__proto__", { trust: "revoked" }]]) }).state, "refused");
  const e = Observation.project({ identityKey: "k" }, { entries: new Map([["k", { trust: "trusted", approvedAlternative: { selector: "#a" }, revision: 5 }]]) });
  assert.deepEqual([e.state, e.revision], ["approved", null]);
  assert.throws(() => Observation.project({ identityKey: "k" }, { entries: new Map([["k", { pendingCandidate: { selector: "#a", firstSeen: "x" } }]]) }, () => { throw new Error("x"); }));
  assert.deepEqual(Observation.STATES, ["approved", "pending", "stale", "refused", "none", "unavailable"]);
});

test("buildIdentity with undefined action/selector is refused, not thrown", () => {
  assert.equal(buildIdentity({ url: `${ORIGIN}/p` }).status, "refused");
  assert.equal(buildIdentity().status, "refused");
  assert.equal(buildIdentity({ url: "about:blank", action: "click", originalSelector: "#a" }).status, "refused");
  assert.equal(buildIdentity({ url: "data:text/html,hi", action: "click", originalSelector: "#a" }).status, "refused");
});

// ── output directory ───────────────────────────────────────────────────────
test("output: file mode 0600, dir 0700, no temp leftovers, onEnd resolves undefined", async (t) => {
  const dir = path.join(temp(), "o", "p"); rm(t, path.dirname(path.dirname(dir)));
  const out = await observe({ outputDir: dir }, [[fakeTest(), res()]]);
  assert.equal(out.ret, undefined);
  assert.equal(out.files.length, 1);
  assert.equal(fs.statSync(path.join(dir, out.files[0])).mode & 0o777, 0o600);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => !f.startsWith("run-")), []);
});

test("output: outputDir that is a regular file, or under a file, does not throw out of onEnd", async (t) => {
  const d = temp(); rm(t, d);
  const f = path.join(d, "file"); fs.writeFileSync(f, "x");
  for (const outputDir of [f, path.join(f, "sub"), "/proc/definitely/not/writable"]) {
    const r = new Reporter({ outputDir }); r.onTestEnd(fakeTest(), res());
    assert.equal(await r.onEnd(), undefined);
  }
  assert.equal(fs.readFileSync(f, "utf8"), "x");
});

test("output: a symlinked FINAL directory is refused, nothing written through it", async (t) => {
  const d = temp(); rm(t, d);
  const real = path.join(d, "real"); fs.mkdirSync(real);
  fs.symlinkSync(real, path.join(d, "observer"));
  await observe({ outputDir: path.join(d, "observer") }, [[fakeTest(), res()]]);
  assert.deepEqual(fs.readdirSync(real), []);
});

test("output: a symlinked PARENT directory (.falcon -> elsewhere) is refused", async (t) => {
  const d = temp(); rm(t, d);
  const real = path.join(d, "elsewhere"); fs.mkdirSync(real);
  fs.symlinkSync(real, path.join(d, ".falcon"));
  await observe({ outputDir: path.join(d, ".falcon", "observer") }, [[fakeTest(), res()]]);
  // DEFECT (P3 hardening): only the leaf is lstat-checked, a symlinked parent redirects the write.
  assert.equal(fs.existsSync(path.join(real, "observer")), false);
});

test("output: 40 concurrent reporters in one directory yield 40 valid, distinct files", async (t) => {
  const d = temp(); rm(t, d);
  await Promise.all(Array.from({ length: 40 }, () => observe({ outputDir: d }, [[fakeTest(), res()]])));
  const files = fs.readdirSync(d);
  assert.equal(files.length, 40);
  assert.equal(new Set(files).size, 40);
  for (const f of files) assert.equal(JSON.parse(fs.readFileSync(path.join(d, f), "utf8")).schema, "falcon.observer/1");
});

test("output: a path with unicode and spaces works", async (t) => {
  const d = path.join(temp(), "ünï côde dir 日本"); rm(t, path.dirname(d));
  const out = await observe({ outputDir: d }, [[fakeTest(), res()]]);
  assert.equal(out.files.length, 1);
});

// ── lean load / consumers ──────────────────────────────────────────────────
test("reporter.js and fixture.js load and run with openai, pg, express, ws, @anthropic-ai blocked", () => {
  const hook = `const M=require("module");const o=M._load;M._load=function(r,...a){if(/^(openai|pg|express|ws|@anthropic-ai\\/|@google\\/)/.test(r))throw new Error("BLOCKED "+r);return o.call(this,r,...a)};`;
  const body = `${hook}
    const R=require(${JSON.stringify(path.join(root, "reporter.js"))});require(${JSON.stringify(path.join(root, "fixture.js"))});
    const r=new R({outputDir:${JSON.stringify(temp())}});r.onTestEnd({id:"a",title:"t",outcome:()=>"unexpected",expectedStatus:"passed"},{status:"failed",errors:[{message:"x"}]});
    r.onEnd().then(()=>{const l=Object.keys(require.cache).filter(k=>/node_modules[\\\\/](openai|pg|express|ws)[\\\\/]/.test(k));console.log(JSON.stringify(l))});`;
  const out = spawnSync(process.execPath, ["-e", body], { encoding: "utf8", cwd: temp() });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout.trim(), "[]");
});

function installedCopy(t) {
  const dir = temp(); rm(t, dir);
  const pkg = path.join(dir, "node_modules", "falcon-automation");
  fs.mkdirSync(pkg, { recursive: true });
  for (const n of ["falcon.js", "reporter.js", "fixture.js", "package.json", "src", "utils", "scripts"]) fs.cpSync(path.join(root, n), path.join(pkg, n), { recursive: true });
  fs.symlinkSync(path.join(root, "node_modules"), path.join(pkg, "node_modules"));
  return { dir, pkg };
}

function consumer(t, { esm = false, config, specs, extraEnv } = {}) {
  const dir = temp(); rm(t, dir);
  fs.mkdirSync(path.join(dir, "node_modules", "@playwright"), { recursive: true });
  for (const n of ["@playwright/test", "playwright", "playwright-core"]) fs.symlinkSync(path.join(root, "node_modules", n), path.join(dir, "node_modules", n));
  if (process.env.FALCON_OBSERVER_CONSUMER) {
    fs.rmSync(path.join(dir, "node_modules"), { recursive: true });
    fs.symlinkSync(path.join(process.env.FALCON_OBSERVER_CONSUMER, "node_modules"), path.join(dir, "node_modules"));
  } else fs.symlinkSync(root, path.join(dir, "node_modules", "falcon-automation"));
  if (esm) fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
  for (const [name, body] of Object.entries(specs)) { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), body); }
  fs.writeFileSync(path.join(dir, config.name), config.body);
  return dir;
}
function pw(dir, args = [], { env = {}, cwd = dir } = {}) {
  return spawnSync(process.execPath, [path.join(dir, "node_modules/playwright/cli.js"), "test", ...args], {
    cwd, encoding: "utf8", timeout: 120000, env: { ...process.env, ...env },
  });
}
const observerFiles = (d) => { const o = path.join(d, ".falcon", "observer"); return fs.existsSync(o) ? fs.readdirSync(o).filter((f) => f.startsWith("run-")).map((f) => JSON.parse(fs.readFileSync(path.join(o, f), "utf8"))) : []; };

// ── real Playwright runs ───────────────────────────────────────────────────
const MIXED = `const { test, expect } = require("@playwright/test");
test("pass", async () => {});
test("flaky", async ({}, ti) => { expect(ti.retry).toBeGreaterThan(0); });
test("always fails", async () => { expect(1).toBe(2); });
test("expected failure", async () => { test.fail(); expect(1).toBe(2); });
test("fail() that passes", async () => { test.fail(); });
test("skipped", async () => { test.skip(); });
test("fixme", async () => { test.fixme(); });
test("timeout", async () => { test.setTimeout(300); await new Promise((r) => setTimeout(r, 3000)); });
test("label timeout", async () => { throw new Error("label 'timeout' missing"); });
test("secrets", async () => { throw new Error("tok ghp_" + "a".repeat(30) + " password=hunter2 Cookie: sid=abc user@example.com"); });
test("huge", async () => { throw new Error("x".repeat(30000) + " ghp_" + "b".repeat(30)); });
test("unicode", async () => { throw new Error("a" + "\\u{1F600}".repeat(1500)); });
test("bad throw", async () => { throw undefined; });
`;
const cfg = (reporters, extra = "") => ({ name: "playwright.config.js", body: `module.exports = { testDir: ".", retries: 1, workers: 2, projects: [{ name: "alpha" }, { name: "beta" }], ${extra} reporter: ${JSON.stringify(reporters)} };\n` });
const nativeStats = (dir) => { const n = JSON.parse(fs.readFileSync(path.join(dir, "native.json"), "utf8")); const { expected, unexpected, flaky, skipped } = n.stats; return { passed: expected, failed: unexpected, flaky, skipped }; };

test("real run (2 projects, 2 workers, retries 1): envelope summary equals native stats, exit code unchanged, secrets absent", { timeout: 180000 }, (t) => {
  const on = consumer(t, { specs: { "mixed.spec.js": MIXED }, config: cfg([["json", { outputFile: "native.json" }], ["falcon-automation/reporter"]]) });
  const off = consumer(t, { specs: { "mixed.spec.js": MIXED }, config: cfg([["json", { outputFile: "native.json" }]]) });
  const a = pw(on), b = pw(off);
  assert.equal(a.status, b.status, "reporter must not change the exit code");
  assert.equal(a.status, 1);
  const reports = observerFiles(on);
  assert.equal(reports.length, 1, "multi-worker run writes exactly one envelope");
  const r = reports[0];
  assert.deepEqual(r.summary, nativeStats(on), "summary must match Playwright's own per-test stats");
  assert.deepEqual(new Set(r.failures.map((f) => f.project)), new Set(["alpha", "beta"]));
  assert.ok(r.failures.some((f) => f.retry === 1));
  assert.ok(!r.failures.some((f) => f.title === "expected failure"), "test.fail() that fails as expected is not a failure");
  assert.ok(r.failures.some((f) => f.title === "fail() that passes" || r.summary.failed > 0));
  const raw = JSON.stringify(r);
  assert.doesNotMatch(raw, /ghp_[ab]{5}|hunter2|sid=abc|user@example\.com/);
  assert.ok(Buffer.byteLength(raw) < 200000);
  assert.equal(r.failures.find((f) => f.title === "timeout").errorClass, "timeout");
  for (const f of r.failures) for (const k of ["message", "title", "stack"]) assert.equal(f[k].isWellFormed(), true, `${f.title}.${k}`);
  assert.equal(fs.existsSync(path.join(off, ".falcon")), false, "no reporter, no output");
});

test("real run: stdout/stderr of the host are byte-identical with and without the reporter (list reporter)", { timeout: 180000 }, (t) => {
  const spec = `const { test, expect } = require("@playwright/test");\ntest("ok", async () => {});\ntest("bad", async () => { expect(1).toBe(2); });\n`;
  const mk = (rep) => consumer(t, { specs: { "a.spec.js": spec }, config: { name: "playwright.config.js", body: `module.exports = { testDir: ".", retries: 0, workers: 1, reporter: ${JSON.stringify(rep)} };` } });
  const norm = (s) => s.replace(/\(\d+(\.\d+)?m?s\)/g, "(T)").replace(/[\w/.-]*falcon-[\w-]+/g, "<tmp>").replace(/\d+(\.\d+)?m?s/g, "T");
  const a = pw(mk([["line"], ["falcon-automation/reporter"]])), b = pw(mk([["line"]]));
  assert.equal(a.status, b.status);
  assert.equal(norm(a.stdout), norm(b.stdout));
  assert.equal(norm(a.stderr), norm(b.stderr));
});

test("real run: reporter as the ONLY reporter (no stdout printing) still exits with Playwright's code", { timeout: 120000 }, (t) => {
  const spec = `const { test, expect } = require("@playwright/test");\ntest("bad", async () => { expect(1).toBe(2); });\n`;
  const d = consumer(t, { specs: { "a.spec.js": spec }, config: { name: "playwright.config.js", body: `module.exports = { testDir: ".", reporter: [["falcon-automation/reporter"]] };` } });
  const r = pw(d);
  assert.equal(r.status, 1);
  // Playwright adds its own default reporter when none prints to stdio, so only the envelope is asserted.
  assert.equal(observerFiles(d)[0].summary.failed, 1);
});

test("real run: maxFailures interrupts, envelope is still written, exit code unchanged", { timeout: 120000 }, (t) => {
  const spec = `const { test, expect } = require("@playwright/test");\ntest("f1", async () => { expect(1).toBe(2); });\ntest("f2", async () => { expect(1).toBe(2); });\ntest("p", async () => {});\n`;
  const mk = (rep) => consumer(t, { specs: { "a.spec.js": spec }, config: { name: "playwright.config.js", body: `module.exports = { testDir: ".", workers: 1, retries: 0, maxFailures: 1, reporter: ${JSON.stringify(rep)} };` } });
  const on = mk([["falcon-automation/reporter"]]), off = mk([["null"]]);
  const a = pw(on), b = pw(off);
  assert.equal(a.status, b.status);
  assert.equal(observerFiles(on)[0].failures.length, 1);
});

test("real run: globalTimeout interruption keeps the exit code and writes a valid envelope", { timeout: 120000 }, (t) => {
  const spec = `const { test } = require("@playwright/test");\ntest("slow", async () => { test.setTimeout(0); await new Promise((r) => setTimeout(r, 20000)); });\n`;
  const mk = (rep) => consumer(t, { specs: { "a.spec.js": spec }, config: { name: "playwright.config.js", body: `module.exports = { testDir: ".", workers: 1, globalTimeout: 2000, reporter: ${JSON.stringify(rep)} };` } });
  const on = mk([["falcon-automation/reporter"]]), off = mk([["null"]]);
  const a = pw(on), b = pw(off);
  assert.equal(a.status, b.status);
  assert.notEqual(a.status, 0);
  const reps = observerFiles(on);
  assert.equal(reps.length, 1);
  assert.equal(reps[0].schema, "falcon.observer/1");
});

test("real run: --shard 1/2 and 2/2 into one directory give two valid envelopes that together cover all tests", { timeout: 180000 }, (t) => {
  const spec = `const { test, expect } = require("@playwright/test");\n${[1, 2, 3, 4].map((i) => `test("t${i}", async () => { expect(${i}).toBe(0); });`).join("\n")}\n`;
  const d = consumer(t, { specs: { "a.spec.js": spec }, config: { name: "playwright.config.js", body: `module.exports = { testDir: ".", workers: 1, fullyParallel: true, reporter: [["falcon-automation/reporter"]] };` } });
  pw(d, ["--shard=1/2"]); pw(d, ["--shard=2/2"]);
  const reps = observerFiles(d);
  assert.equal(reps.length, 2);
  assert.equal(reps.reduce((n, r) => n + r.summary.failed, 0), 4);
});

test("real run: outputDir option is honoured and relative paths resolve against the process cwd, not the config dir", { timeout: 120000 }, (t) => {
  const spec = `const { test, expect } = require("@playwright/test");\ntest("bad", async () => { expect(1).toBe(2); });\n`;
  const d = consumer(t, { specs: { "sub/a.spec.js": spec }, config: { name: "playwright.config.js", body: `module.exports = { testDir: "sub", reporter: [["falcon-automation/reporter", { outputDir: "custom-out" }]] };` } });
  const other = temp(); rm(t, other);
  const r = spawnSync(process.execPath, [path.join(d, "node_modules/playwright/cli.js"), "test", "-c", path.join(d, "playwright.config.js")], { cwd: other, encoding: "utf8", timeout: 100000 });
  assert.equal(r.status, 1);
  assert.equal(fs.readdirSync(path.join(other, "custom-out")).length, 1, "documented behaviour: relative to cwd");
});

test("real run: unwritable outputDir keeps the failing exit code and does not hide it", { timeout: 120000 }, (t) => {
  const spec = `const { test, expect } = require("@playwright/test");\ntest("bad", async () => { expect(1).toBe(2); });\n`;
  const d = consumer(t, { specs: { "a.spec.js": spec }, config: { name: "playwright.config.js", body: `module.exports = { testDir: ".", reporter: [["falcon-automation/reporter", { outputDir: "blocker/x" }]] };` } });
  fs.writeFileSync(path.join(d, "blocker"), "file");
  assert.equal(pw(d).status, 1);
});

test("real run: a passing suite stays exit 0 with the reporter, summary all passed", { timeout: 120000 }, (t) => {
  const spec = `const { test } = require("@playwright/test");\ntest("ok", async () => {});\ntest("sk", async () => { test.skip(); });\n`;
  const d = consumer(t, { specs: { "a.spec.js": spec }, config: { name: "playwright.config.js", body: `module.exports = { testDir: ".", reporter: [["falcon-automation/reporter"]] };` } });
  assert.equal(pw(d).status, 0);
  assert.deepEqual(observerFiles(d)[0].summary, { passed: 1, failed: 0, skipped: 1, flaky: 0 });
});

test("ESM consumer: type=module config.mjs + TS spec using the reporter by package name", { timeout: 120000 }, (t) => {
  const spec = `import { test, expect } from "@playwright/test";\ntest("bad", async () => { expect(1).toBe(2); });\n`;
  const d = consumer(t, { esm: true, specs: { "a.spec.ts": spec }, config: { name: "playwright.config.mjs", body: `export default { testDir: ".", reporter: [["falcon-automation/reporter", { allowedOrigins: ["https://a.test"] }]] };` } });
  const r = pw(d);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(observerFiles(d)[0].summary.failed, 1);
});

for (const [label, spec_] of [["falcon-automation/fixture.js", "falcon-automation/fixture.js"], ]) {
  test(`ESM/TS consumer imports the fixture as "${label}"`, { timeout: 120000 }, (t) => {
    // An ES module project needs the file extension (documented); CommonJS may omit it.
    const spec = `import { test as base, expect } from "@playwright/test";
import fx from "${spec_}";
const test = fx.extend(base);
test("fixture", async ({ targetEvidence }) => { expect(typeof targetEvidence).toBe("function"); expect(await targetEvidence(null)).toBe(false); });
`;
    const d = consumer(t, { esm: true, specs: { "a.spec.ts": spec }, config: { name: "playwright.config.mjs", body: `export default { testDir: ".", reporter: [["line"]] };` } });
    const r = pw(d);
    assert.equal(r.status, 0, (r.stdout + r.stderr).slice(0, 400));
  });
}

test("ESM consumer: deep import of TargetFixture with an explicit .js works from a native .mjs file", (t) => {
  const d = consumer(t, { esm: true, specs: {}, config: { name: "x.mjs", body: "" } });
  fs.writeFileSync(path.join(d, "x.mjs"), `import fx from "falcon-automation/src/core/integration/TargetFixture.js";\nimport rep from "falcon-automation/reporter.js";\nconsole.log(typeof fx.extend, typeof rep);`);
  const r = spawnSync(process.execPath, [path.join(d, "x.mjs")], { cwd: d, encoding: "utf8" });
  assert.equal(r.stdout.trim(), "function function", r.stderr);
});

// ── CLI: preflight and proposals ───────────────────────────────────────────
function falcon(args, { env = {}, cwd, script = FALCON } = {}) {
  const dir = cwd || temp();
  return spawnSync(process.execPath, [script, ...args], { cwd: dir, env: { ...process.env, NODE_ENV: "test", FALCON_TEST_MODE: "1", ...env }, encoding: "utf8", timeout: 30000 });
}
const cliStore = (t, entries, extra) => { const d = temp(); rm(t, d); return { d, store: writeStore(d, entries, extra) }; };
const withStore = (store) => ({ FALCON_TEST_LOCATOR_MEMORY_PATH: store });

test("proposals: extra args, bare command, wrong subcommand, flags all exit 2 with a usage message and no stack", (t) => {
  const { d, store } = cliStore(t, { k: storeEntry() });
  for (const args of [["proposals"], ["proposals", "list", "extra"], ["proposals", "show"], ["proposals", "show", "a", "b"], ["proposals", "delete"], ["proposals", "list", "--json"], ["proposals", ""]]) {
    const r = falcon(args, { cwd: d, env: withStore(store) });
    assert.equal(r.status, 2, args.join(" ") + r.stdout + r.stderr);
    assert.doesNotMatch(r.stderr, /\n\s+at /, "no stack trace");
  }
});

test("proposals show: unicode / control-character / ANSI keys are rendered safely and unknown key exits 1", (t) => {
  const key = "k-\u00e9\u65e5\u672c-\u001b[2J\u001b]8;;http://evil\u0007x";
  const { d, store } = cliStore(t, { [key]: storeEntry({ selector: "#\u001b[31mred" }) });
  const ok = falcon(["proposals", "show", key], { cwd: d, env: withStore(store) });
  assert.equal(ok.status, 0, ok.stderr);
  assert.doesNotMatch(ok.stdout + ok.stderr, /\u001b/);
  const list = falcon(["proposals", "list"], { cwd: d, env: withStore(store) });
  assert.doesNotMatch(list.stdout, /\u001b/);
  const bad = falcon(["proposals", "show", "\u001b[2Jnope"], { cwd: d, env: withStore(store) });
  assert.equal(bad.status, 1);
  assert.doesNotMatch(bad.stderr, /\u001b/);
});

test("proposals: corrupt, symlinked, directory, wrong-schema stores exit 2 without a stack", (t) => {
  const d = temp(); rm(t, d);
  const real = writeStore(d, { k: storeEntry() });
  const link = path.join(d, "l.json"); fs.symlinkSync(real, link);
  const corrupt = path.join(d, "c.json"); fs.writeFileSync(corrupt, "{{");
  const v9 = path.join(d, "v9.json"); fs.writeFileSync(v9, '{"schemaVersion":9,"entries":{}}');
  for (const p of [link, corrupt, v9, d]) {
    const r = falcon(["proposals", "list"], { cwd: d, env: withStore(p) });
    assert.equal(r.status, 2, p + r.stderr);
    assert.doesNotMatch(r.stderr, /\n\s+at /);
  }
});

test("proposals: an entry with 60000-deep JSON nesting exits cleanly (no RangeError crash)", (t) => {
  const d = temp(); rm(t, d);
  const n = 60000, f = path.join(d, "deep.json");
  fs.writeFileSync(f, `{"schemaVersion":1,"entries":{"k":{"pendingCandidate":{"selector":"#a","x":${"[".repeat(n)}${"]".repeat(n)}}}}}`);
  const r = falcon(["proposals", "list"], { cwd: d, env: withStore(f) });
  assert.ok([0, 2].includes(r.status), `exit ${r.status}: ${r.stderr.slice(0, 300)}`);
  assert.doesNotMatch(r.stderr, /RangeError|\n\s+at /);
});

test("proposals list: more than 5000 entries is not silently truncated", (t) => {
  const entries = {};
  for (let i = 0; i < 5100; i++) entries[`k${i}`] = { identity: { origin: "https://x.test", pathname: "/", action: "click", originalSelector: "#a", applicationId: "a" }, trust: "unproven", pendingCandidate: { proposalId: `p${i}`, selector: "#b", occurrences: 1, firstSeen: new Date().toISOString(), lastSeen: new Date().toISOString() }, firstSeen: "x", lastSeen: "x" };
  const { d, store } = cliStore(t, entries);
  const r = falcon(["proposals", "list"], { cwd: d, env: withStore(store) });
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /more than 5000 entries/);
});

test("proposals show: stale firstSeen with fresh lastSeen is labelled EXPIRED; ttl 0 never expires; bogus ttl falls back to 30", (t) => {
  const old = new Date(Date.now() - 90 * 86400000).toISOString();
  const { d, store } = cliStore(t, { k: storeEntry({ firstSeen: old, lastSeen: new Date().toISOString() }) });
  const run = (env) => falcon(["proposals", "show", "k"], { cwd: d, env: { ...withStore(store), ...env } });
  assert.match(run({}).stdout, /EXPIRED/);
  assert.doesNotMatch(run({ FALCON_LOCATOR_PROPOSAL_TTL_DAYS: "0" }).stdout, /EXPIRED/);
  assert.match(run({ FALCON_LOCATOR_PROPOSAL_TTL_DAYS: "banana" }).stdout, /approvable for 30d.*EXPIRED/);
  assert.match(run({ FALCON_LOCATOR_PROPOSAL_TTL_DAYS: "99999" }).stdout, /approvable for 30d/);
  assert.match(falcon(["proposals", "list"], { cwd: d, env: withStore(store) }).stdout, /EXPIRED/);
});

test("proposals: both a missing store and an empty entries map say 'No scoped locator candidates'; no store file is created", (t) => {
  const d = temp(); rm(t, d);
  const p = path.join(d, "missing.json");
  const r = falcon(["proposals", "list"], { cwd: d, env: withStore(p) });
  assert.equal(r.status, 0); assert.match(r.stdout, /No scoped locator candidates/);
  assert.equal(fs.existsSync(p), false);
  assert.deepEqual(fs.readdirSync(d), []);
});

test("proposals: the store is never modified by list/show, and 6 concurrent readers all succeed", async (t) => {
  const { d, store } = cliStore(t, { k: storeEntry() });
  const before = fs.readFileSync(store);
  const mt = fs.statSync(store).mtimeMs;
  const runs = Array.from({ length: 6 }, (_, i) => new Promise((resolve) => {
    const c = spawn(process.execPath, [FALCON, "proposals", i % 2 ? "list" : "show", ...(i % 2 ? [] : ["k"])], { cwd: d, env: { ...process.env, NODE_ENV: "test", FALCON_TEST_MODE: "1", ...withStore(store) } });
    c.on("close", resolve);
  }));
  assert.deepEqual(await Promise.all(runs), [0, 0, 0, 0, 0, 0]);
  assert.deepEqual(fs.readFileSync(store), before);
  assert.equal(fs.statSync(store).mtimeMs, mt);
  assert.deepEqual(fs.readdirSync(d), ["locator_memory.json"], "no reports/ or data/ side effects in cwd");
});

test("proposals: a store containing a __proto__ key and a store with a rejection history render safely", (t) => {
  const entries = {}; Object.defineProperty(entries, "__proto__", { value: storeEntry(), enumerable: true, configurable: true, writable: true });
  const rej = [{ identityKey: "__proto__", candidateSelector: "#old-fixed", rejectedAt: new Date().toISOString(), rejectedBy: "me" }];
  const { d, store } = cliStore(t, entries, { rejections: rej });
  const r = falcon(["proposals", "show", "__proto__"], { cwd: d, env: withStore(store) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /previously rejected 1 time/);
});

test("proposals: path-shaped, empty and very long keys are only looked up, never opened", (t) => {
  const { d, store } = cliStore(t, { k: storeEntry() });
  for (const key of ["../../etc/passwd", "/etc/passwd", "k/../k", "x".repeat(100000)]) {
    const r = falcon(["proposals", "show", key], { cwd: d, env: withStore(store) });
    assert.equal(r.status, 1, key.slice(0, 20));
    assert.doesNotMatch(r.stdout, /root:/);
  }
});

test("--help, -h and unknown-flag precedence for preflight/proposals", (t) => {
  const d = temp(); rm(t, d);
  const h = falcon(["--help"], { cwd: d });
  assert.equal(h.status, 0);
  assert.match(h.stdout, /preflight/); assert.match(h.stdout, /proposals list/);
  const ph = falcon(["preflight", "--help"], { cwd: d });
  assert.ok(ph.status === 0 || ph.status === 2, `status ${ph.status}`);
  assert.ok((ph.stdout + ph.stderr).length > 0);
  assert.equal(falcon(["preflight", "--bogus"], { cwd: d }).status, 2);
  assert.equal(falcon(["preflight", "--example", "x"], { cwd: d }).status, 2);
});

test("preflight: env with provider keys and policy stays silent about values; no logs created; no leftovers", (t) => {
  const d = temp(); rm(t, d);
  const dataBefore = fs.existsSync(path.join(root, "data")) ? fs.readdirSync(path.join(root, "data")).sort() : null;
  const env = { FALCON_OPENAI_API_KEY: "sk-SENTINELVALUE0123456789", OPENAI_API_KEY: "sk-SENTINEL2VALUE0123456789", FALCON_INTERACTION: "SENTINEL-POLICY", FALCON_ALLOW_ACTIONS: "SENTINEL-ACT", DATABASE_URL: "postgres://u:SENTINELPW@h/db" };
  const r = falcon(["preflight", "--example"], { cwd: d, env });
  assert.ok([0, 1].includes(r.status), r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /SENTINEL/);
  assert.match(r.stdout, /target policy customized: yes/);
  assert.deepEqual(fs.readdirSync(d), [], "preflight must not create reports/ in the cwd");
  const dataAfter = fs.existsSync(path.join(root, "data")) ? fs.readdirSync(path.join(root, "data")).sort() : null;
  assert.deepEqual(dataAfter, dataBefore, "no .preflight-* leftovers, data/ not created");
});

test("preflight: no FALCON_ env prints 'customized: no'; 4 concurrent runs all agree and leave nothing behind", async (t) => {
  const d = temp(); rm(t, d);
  const dataBefore = fs.existsSync(path.join(root, "data")) ? fs.readdirSync(path.join(root, "data")).sort() : null;
  const env = { ...process.env, NODE_ENV: "test", FALCON_TEST_MODE: "1", FALCON_INTERACTION: "", FALCON_ALLOW_ACTIONS: "" };
  const codes = await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve) => {
    let out = ""; const c = spawn(process.execPath, [FALCON, "preflight"], { cwd: d, env });
    c.stdout.on("data", (b) => (out += b)); c.on("close", (code) => resolve([code, /customized: no/.test(out)]));
  })));
  for (const [code, ok] of codes) { assert.ok([0, 1].includes(code)); assert.equal(ok, true); }
  assert.equal(new Set(codes.map((c) => c[0])).size, 1);
  const dataAfter = fs.existsSync(path.join(root, "data")) ? fs.readdirSync(path.join(root, "data")).sort() : null;
  assert.deepEqual(dataAfter, dataBefore);
});

// Reusable: N separate processes, each held at a start barrier until every
// one of them has loaded and signalled ready, then released together — a
// much tighter interleaving window than four independently-timed spawns,
// which is what the shared mkdir/rmdir of data/ needs to disagree under.
const BARRIER_CHILD_SCRIPT = `
"use strict";
process.on("message", async (msg) => {
  if (msg !== "go") return;
  const Preflight = require(process.env.FALCON_PREFLIGHT_MODULE);
  const result = await Preflight.run([], process.env);
  process.send({ exitCode: result.exitCode, writable: /private directory writable: yes/.test(result.lines.join("\\n")) });
  process.exit(0);
});
process.send("ready");
`;
/** Per-test scratch dir (not a fixed name in the shared os.tmpdir()) holding
 * the barrier child script, so concurrent test runs never collide on it. */
function raceBarrier(n, cwd, env = {}) {
  const scratch = temp();
  const barrierChild = path.join(scratch, "barrier-child.cjs");
  fs.writeFileSync(barrierChild, BARRIER_CHILD_SCRIPT);
  const preflightModule = path.join(root, "src/core/integration/Preflight.js");
  const children = Array.from({ length: n }, () =>
    fork(barrierChild, [], { cwd, env: { ...process.env, NODE_ENV: "test", FALCON_TEST_MODE: "1", FALCON_PREFLIGHT_MODULE: preflightModule, ...env } }));
  return new Promise((resolve, reject) => {
    // .fill(undefined) turns every slot into a real element: a bare `new
    // Array(n)` leaves holes, which Array#every/#map silently skip, so a
    // child that never reported would be mistaken for "all results in".
    const results = new Array(n).fill(undefined);
    let readyCount = 0;
    let exitedCount = 0;
    const cleanup = () => fs.rmSync(scratch, { recursive: true, force: true });
    children.forEach((c, i) => {
      c.on("message", (msg) => {
        if (msg === "ready") {
          readyCount++;
          if (readyCount === n) for (const child of children) child.send("go");
          return;
        }
        results[i] = msg;
      });
      // Use "close", not "exit": "exit" fires as soon as the process ends and
      // can be observed before a "message" sent just before process.exit()
      // finishes draining over the IPC pipe, which caused spurious rejects.
      // "close" only fires once all stdio (including the IPC channel) has
      // fully closed, so by then any message the child sent has already
      // been delivered — and it still always fires, so this never hangs
      // even if a child sends nothing at all.
      c.on("close", (code, signal) => {
        exitedCount++;
        if (results.every((r) => r !== undefined)) { cleanup(); resolve(results); return; }
        if (exitedCount === n) {
          // Every child has closed but at least one never sent a result —
          // fail the test instead of hanging forever waiting for it.
          cleanup();
          reject(new Error(`a barrier child exited (code=${code}, signal=${signal}) without sending a result: ${JSON.stringify(results)}`));
        }
      });
    });
  });
}

test("preflight: 4 processes released from a start barrier in one disposable cwd with no data/ yet all agree and leave nothing behind", async (t) => {
  const d = temp(); rm(t, d);
  const results = await raceBarrier(4, d);
  const codes = new Set(results.map((r) => r.exitCode));
  const writableFlags = new Set(results.map((r) => r.writable));
  assert.equal(codes.size, 1, `exit codes disagreed: ${JSON.stringify(results)}`);
  assert.equal(writableFlags.size, 1, `writable status disagreed: ${JSON.stringify(results)}`);
  assert.deepEqual(fs.readdirSync(d), [], "no leftover data/ or probe artifact");
});

test("preflight: 4 processes released from a start barrier against an already-healthy data/ all report writable, no false negative", async (t) => {
  const d = temp(); rm(t, d);
  fs.mkdirSync(path.join(d, "data"));
  fs.writeFileSync(path.join(d, "data", "sentinel.json"), "keep-me");
  const results = await raceBarrier(4, d);
  for (const r of results) assert.equal(r.writable, true, `a healthy dir must never report unwritable: ${JSON.stringify(results)}`);
  const codes = new Set(results.map((r) => r.exitCode));
  assert.equal(codes.size, 1);
  assert.deepEqual(fs.readdirSync(path.join(d, "data")), ["sentinel.json"], "existing content under data/ must be untouched, no probe leftovers");
});

test("preflight in an INSTALLED copy: data path that is a file, or a read-only cwd, reports 'not writable' with exit 1 and leaves nothing", (t) => {
  const { dir, pkg } = installedCopy(t);
  const script = path.join(pkg, "falcon.js");
  const ok = falcon(["preflight"], { cwd: dir, script });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(fs.existsSync(path.join(dir, "data")), false, "created-for-probe data/ must be removed");
  assert.equal(fs.existsSync(path.join(pkg, "data")), false, "must not write inside node_modules");
  fs.writeFileSync(path.join(dir, "data"), "i am a file");
  const file = falcon(["preflight"], { cwd: dir, script });
  assert.equal(file.status, 1, file.stdout);
  assert.match(file.stdout, /private directory writable: no/);
  assert.equal(fs.readFileSync(path.join(dir, "data"), "utf8"), "i am a file");
  fs.rmSync(path.join(dir, "data"));
  if (process.getuid && process.getuid() !== 0) {
    fs.chmodSync(dir, 0o500);
    try {
      const ro = falcon(["preflight"], { cwd: dir, script });
      assert.equal(ro.status, 1, ro.stdout);
      assert.doesNotMatch(ro.stderr, /\n\s+at /);
    } finally { fs.chmodSync(dir, 0o700); }
  }
});

test("preflight --example leaves nothing in cwd or temp named falcon-preflight-example-*", (t) => {
  const d = temp(); rm(t, d);
  const count = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("falcon-preflight-example-")).length;
  const before = count();
  const r = falcon(["preflight", "--example"], { cwd: d });
  assert.ok([0, 1].includes(r.status));
  assert.match(r.stdout, /example: created and removed/);
  assert.equal(count(), before);
});

test("installed copy: proposals list works with cwd as the project and a stored file under cwd/data", (t) => {
  const { dir, pkg } = installedCopy(t);
  fs.mkdirSync(path.join(dir, "data"));
  writeStore(path.join(dir, "data"), { k: storeEntry() });
  const r = spawnSync(process.execPath, [path.join(pkg, "falcon.js"), "proposals", "list"], { cwd: dir, encoding: "utf8", env: { ...process.env, NODE_ENV: "", FALCON_TEST_MODE: "", FALCON_TEST_LOCATOR_MEMORY_PATH: "" } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /#old-fixed/);
});

test("test-only store override is ignored outside test mode", () => {
  const e = { FALCON_TEST_LOCATOR_MEMORY_PATH: "/tmp/evil.json", NODE_ENV: "production" };
  assert.notEqual(ReviewCli.locatorMemoryPath(e), "/tmp/evil.json");
  assert.equal(ReviewCli.locatorMemoryPath({ ...e, FALCON_TEST_MODE: "1" }), "/tmp/evil.json");
});

// ── existing import paths / regression ─────────────────────────────────────
test("existing import paths still resolve and keep their exports", () => {
  const review = require("../../scripts/healing/review.js");
  for (const n of ["ageNote", "printList", "proposedAgo", "parseReportArgs"]) assert.equal(typeof review[n], "function", n);
  assert.equal(typeof ReviewCli.printLocatorList, "function");
  assert.equal(typeof require("../../src/core/locator/LocatorMemory"), "function");
  assert.equal(require("../../reporter.js"), Reporter);
  assert.equal(typeof require("../../fixture.js").extend, "function");
  const pkg = require("../../package.json");
  assert.ok(pkg.files.some((f) => /reporter\.js|fixture\.js/.test(f)));
  assert.equal(pkg.exports, undefined, "no exports map: deep paths stay importable");
});

test("printLocatorList: empty and multi-entry output has no trailing-newline surprises", () => {
  assert.equal(ReviewCli.printLocatorList([]), "No scoped locator candidates awaiting review.");
  const e = (k) => ({ key: k, identity: storeEntry().identity, trust: "unproven", revision: "r", pendingCandidate: storeEntry().pendingCandidate });
  const out = ReviewCli.printLocatorList([e("a"), e("b")]);
  assert.match(out, /^2 scoped locator candidate\(s\) awaiting review:\n\n  /);
  assert.equal(out.endsWith("\n"), true);
  assert.equal((out.match(/key: /g) || []).length, 2);
});

test("ReviewCli helpers: ttl, expiry and age strings at the edges", () => {
  assert.equal(ReviewCli.ttlDaysFromEnv({}), 30);
  assert.equal(ReviewCli.ttlDaysFromEnv({ FALCON_LOCATOR_PROPOSAL_TTL_DAYS: " 7 " }), 7);
  assert.equal(ReviewCli.ttlDaysFromEnv({ FALCON_LOCATOR_PROPOSAL_TTL_DAYS: "-1" }), 30);
  assert.equal(ReviewCli.ttlDaysFromEnv({ FALCON_LOCATOR_PROPOSAL_TTL_DAYS: "1.5" }), 30);
  assert.equal(ReviewCli.isProposalExpired("garbage", 30), true);
  assert.equal(ReviewCli.isProposalExpired("garbage", 0), false);
  assert.equal(ReviewCli.isProposalExpired(new Date(Date.now() + 10 * 86400000).toISOString(), 30), true, "far-future fails closed");
  assert.equal(ReviewCli.proposedAgo("nope"), "proposed age unknown");
  assert.match(ReviewCli.ageNote(undefined, 30, false), /age unknown/);
});
