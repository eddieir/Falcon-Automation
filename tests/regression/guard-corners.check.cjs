"use strict";
// One check per guard that a mutation run showed no test would miss if it broke.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const Preflight = require("../../src/core/integration/Preflight");
const ReviewCli = require("../../src/core/integration/ReviewCli");
const Reporter = require("../../src/core/integration/Reporter");
const Observation = require("../../src/core/integration/Observation");
const { extend, MAX_RECORD_BYTES } = require("../../src/core/integration/TargetFixture");
const Ledger = require("../../src/core/locator/ReviewLedger");
const { unknownArgError } = require("../../src/core/CliArgs");
const { stripUrlQueries } = require("../../src/core/parallel/Schemas");
const root = typeof process.getuid === "function" && process.getuid() === 0;

const tmp = (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-guard-"));
    t.after(() => { fs.chmodSync(dir, 0o700); fs.rmSync(dir, { recursive: true, force: true }); });
    return dir;
};
const quiet = (t) => { t.mock.method(process.stdout, "write", () => true); t.mock.method(process.stderr, "write", () => true); };

test("unknown options are refused outside the commands that check their own", () => {
    assert.ok(unknownArgError(["--bogus"]));
    for (const cmd of ["merge", "preflight", "proposals"]) assert.strictEqual(unknownArgError([cmd, "--bogus"]), null);
});

test("stripping URL queries from nothing gives an empty string", () => {
    assert.strictEqual(stripUrlQueries(undefined), "");
    assert.strictEqual(stripUrlQueries(null), "");
});

test("an identity the store does not hold is not available", () => {
    assert.strictEqual(Observation.project({ identityKey: "missing" }, { entries: new Map() }).key, "missing");
});

// ---------------------------------------------------------------- preflight
const line = (r, start) => r.lines.find((l) => l.trim().startsWith(start)).trim();
const inDir = async (t, dir, args = [], env = {}) => {
    t.mock.method(process, "cwd", () => dir);
    try { return await Preflight.run(args, env); } finally { t.mock.restoreAll(); }
};
const fakePlaywright = (t, pkg, index) => {
    const dir = tmp(t);
    const at = path.join(dir, "node_modules", "playwright");
    fs.mkdirSync(at, { recursive: true });
    fs.writeFileSync(path.join(at, "package.json"), JSON.stringify({ name: "playwright", ...pkg }));
    fs.writeFileSync(path.join(at, "index.js"), index);
    return dir;
};

test("a range clause with no comparator is ignored", () => {
    assert.strictEqual(Preflight.versionSatisfies("1.65.0", "^1.0.0"), true);
});

test("preflight reports the browser only when its binary exists", async (t) => {
    // The fake reads its path from a file, so no value is ever pasted into code.
    const exe = `const at = require("path").join(__dirname, "exe.txt");
        module.exports = { chromium: { executablePath: () => require("fs").readFileSync(at, "utf8") } };`;
    const withExe = (version, binary) => {
        const dir = fakePlaywright(t, { version }, exe);
        fs.writeFileSync(path.join(dir, "node_modules", "playwright", "exe.txt"), binary);
        return dir;
    };
    const there = await inDir(t, withExe("1.65.0", __filename));
    assert.strictEqual(line(there, "browser"), "browser installed: yes");
    assert.strictEqual(line(there, "playwright"), "playwright peer: ok");
    assert.ok(!there.lines.some((l) => l.includes("next step")));
    const gone = await inDir(t, withExe("1.65.0", "/no/such/binary"));
    assert.strictEqual(line(gone, "browser"), "browser installed: no");
    assert.match(line(gone, "next step"), /playwright install chromium/);
    const bare = await inDir(t, fakePlaywright(t, { version: 165 }, "module.exports = {};"));
    assert.strictEqual(line(bare, "browser"), "browser installed: no");
    assert.strictEqual(line(bare, "playwright"), "playwright peer: not installed");
    assert.match(line(bare, "next step"), /npm install playwright/);
    const old = await inDir(t, withExe("1.0.0", __filename));
    assert.match(line(old, "next step"), /npm install playwright/);
});

test("any one policy setting counts as customised, none does not", async (t) => {
    const dir = tmp(t);
    for (const [args, env, want] of [[[], {}, "no"], [[], { FALCON_INTERACTION: "x" }, "yes"], [[], { FALCON_ALLOW_ACTIONS: "x" }, "yes"]]) {
        assert.strictEqual(line(await inDir(t, dir, args, env), "target policy"), `target policy customized: ${want}`);
    }
});

test("preflight fails on an old Node and on an example it cannot create", async (t) => {
    const real = process.version;
    Object.defineProperty(process, "version", { value: "v20.0.0", configurable: true });
    t.after(() => Object.defineProperty(process, "version", { value: real, configurable: true }));
    const old = await Preflight.run([], {});
    assert.strictEqual(old.exitCode, 2);
    assert.strictEqual(old.lines.at(-1), "Unsupported Node version.");
    Object.defineProperty(process, "version", { value: real, configurable: true });
    t.mock.method(fs.promises, "writeFile", async () => { throw new Error("full"); });
    const full = await Preflight.run(["--example"], {});
    assert.strictEqual(full.exitCode, 1);
    assert.strictEqual(full.lines.at(-1), "Could not create the disposable example.");
});

// ---------------------------------------------------------------- reporter
const run = async (t, tests, options = {}) => {
    quiet(t);
    const out = path.join(tmp(t), "out");
    const r = new Reporter({ outputDir: out, allowedOrigins: ["https://a.test"], ...options });
    for (const [testCase, result] of tests) r.onTestEnd(testCase, result);
    await r.onEnd();
    t.mock.restoreAll();
    const file = fs.readdirSync(out).find((f) => f.endsWith(".json"));
    return JSON.parse(fs.readFileSync(path.join(out, file), "utf8"));
};
const failed = (attachments = []) => ({ status: "failed", errors: [{ message: "m" }], attachments });
const failures = (report) => report.failures || report.run.failures;
const record = { accessibleNameHash: null, attrNames: ["id"], origin: "https://a.test", role: null, tag: "button" };
const evidenceOf = (body) => ({ name: "falcon-target-evidence", contentType: "application/json", body: Buffer.from(JSON.stringify(body)) });

test("evidence with other keys or oversized fields is left out", async (t) => {
    const { tag, ...missing } = record;
    const bad = [{ ...record, extra: 1 }, { ...missing, name: tag }, missing, { ...record, tag: "x".repeat(129) }, { ...record, role: 7 }];
    const report = await run(t, bad.map((b, i) => [{ id: `t${i}`, title: "x" }, failed([evidenceOf(b)])]).concat([[{ id: "ok", title: "x" }, failed([evidenceOf(record)])]]));
    const got = failures(report).map((f) => f.evidence.length);
    assert.deepStrictEqual(got, [0, 0, 0, 0, 0, 1]);
});

test("a test without a text id is not counted", async (t) => {
    const report = await run(t, [[{ id: 7, title: "x", outcome: () => "unexpected" }, failed()], [{ id: "a", title: "y", outcome: () => "unexpected" }, failed()]]);
    assert.strictEqual((report.summary || report.run.summary).failed, 1);
});

test("odd ids, project names and attachments are tolerated", async (t) => {
    const report = await run(t, [
        [{ id: 7, title: "x", parent: { project: () => ({ name: 5 }) } }, failed([null, { body: Buffer.from("a") }, { name: "gone", path: "/no/such/file" }])],
        [{ id: "b", title: "y", parent: { project: () => null } }, failed()],
    ]);
    const [a, b] = failures(report);
    assert.deepStrictEqual([a.testId, a.project, b.project], ["", "", ""]);
    assert.deepStrictEqual(a.attachments.map((x) => [x.name, x.size]), [["gone", null]]);
});

test("every attachment file that is opened is closed", async (t) => {
    const file = path.join(tmp(t), "a.txt");
    fs.writeFileSync(file, "abc");
    let open = 0;
    const realOpen = fs.openSync, realClose = fs.closeSync;
    t.mock.method(fs, "openSync", (p, ...rest) => { const fd = realOpen(p, ...rest); if (p === file) open++; return fd; });
    t.mock.method(fs, "closeSync", (fd) => { open--; return realClose(fd); });
    const r = new Reporter({ outputDir: path.join(tmp(t), "out") });
    r.onTestEnd({ id: "a", title: "x" }, failed([{ name: "f", path: file }]));
    assert.strictEqual(open, 0);
});

// ---------------------------------------------------------------- evidence fixture
const capture = async (t, data, { options = { falconTargetEvidence: true, falconAllowedOrigins: ["https://a.test"] }, el, url = "https://a.test/x" } = {}) => {
    let fixtures;
    extend({ extend: (f) => { fixtures = f; } });
    const attached = [];
    const evaluate = el === undefined ? async () => data
        : async (fn) => fn({ ownerDocument: { defaultView: { location: { origin: "https://a.test" } } }, ...el });
    const locator = { page: () => ({ url: () => url }), count: async () => 1, evaluate };
    let result;
    quiet(t);
    await fixtures.targetEvidence(options, async (c) => { result = await c(locator, {}); },
        { attach: async (name, a) => { attached.push(JSON.parse(a.body.toString())); } });
    t.mock.restoreAll();
    return { result, record: attached.at(-1) };
};

test("evidence is off unless the suite opts in", async (t) => {
    const { result, record: got } = await capture(t, {}, { options: { falconTargetEvidence: false, falconAllowedOrigins: ["https://a.test"] } });
    assert.deepStrictEqual([result, got], [false, undefined]);
});

test("the in-page reader handles whole, bare and missing element properties", async (t) => {
    const attrs = [{ name: "id" }];
    const full = await capture(t, null, { el: { tagName: "BUTTON", getAttribute: (n) => (n === "role" ? "tab" : "Pay"), textContent: "ignored", attributes: attrs } });
    assert.deepStrictEqual([full.record.tag, full.record.role, full.record.attrNames], ["button", "tab", ["id"]]);
    assert.ok(full.record.accessibleNameHash);
    const unnamed = await capture(t, null, { el: { tagName: "A", getAttribute: () => null, textContent: "  ", attributes: attrs } });
    assert.strictEqual(unnamed.record.accessibleNameHash, null);
    const labelled = await capture(t, null, { el: { tagName: "A", getAttribute: (n) => (n === "aria-label" ? "Pay" : null), textContent: "", attributes: attrs } });
    assert.ok(labelled.record.accessibleNameHash);
    const bare = await capture(t, null, { el: {} });
    assert.deepStrictEqual([bare.result, bare.record.tag, bare.record.role, bare.record.attrNames], [true, "", null, []]);
});

test("a non-text name is not hashed and an oversized record is dropped", async (t) => {
    const data = { origin: "https://a.test", tag: "a", role: null, accessibleName: ["x"], attrNames: [] };
    assert.strictEqual((await capture(t, data)).record.accessibleNameHash, null);
    const origin = `https://${"a".repeat(MAX_RECORD_BYTES)}.test`;
    const big = await capture(t, { ...data, origin }, { url: `${origin}/x`, options: { falconTargetEvidence: true, falconAllowedOrigins: [origin] } });
    assert.deepStrictEqual([big.result, big.record], [false, undefined]);
});

// ---------------------------------------------------------------- proposal printer
test("contributions, signatures and identities print exactly what they hold", () => {
    assert.strictEqual(ReviewCli.describeContributions(null), "(no scoring recorded)");
    assert.strictEqual(ReviewCli.describeContributions("x"), "(no scoring recorded)");
    assert.strictEqual(ReviewCli.describeContributions({ text: 1, rawTotal: 2 }), "text=1 (rawTotal=2)");
    assert.strictEqual(ReviewCli.describeContributions({}), " (rawTotal=(unknown))");
    for (const none of [null, "x"]) {
        assert.deepStrictEqual(ReviewCli.describeSignature(none), ["    (no trusted signature recorded)"]);
        assert.strictEqual(ReviewCli.describeIdentity(none), "(no identity)");
    }
    assert.strictEqual(ReviewCli.describeSignature({}).length, 3);
    assert.match(ReviewCli.describeSignature({ attributes: "ab" })[2], /: \(none\)$/);
    const full = ReviewCli.describeSignature({ attributes: { id: "h" }, accessibleNameApprox: "n", textApprox: "t", structuralPath: ["a", "b"], boundingBoxBucket: "bb" });
    assert.deepStrictEqual(full.slice(2).map((l) => l.trim()), ["attributes matched (keys only, values are hashed): id", "accessibleNameApprox: n", "textApprox: t", "structuralPath: a > b", "boundingBoxBucket: bb"]);
});

test("evidence, alternatives and histories appear in the printout", () => {
    const entry = { key: "k", identity: {}, pendingCandidate: { evidence: { seen: 1 }, alternativesConsidered: ["alt"] } };
    const list = ReviewCli.printLocatorList([entry]);
    assert.match(list, /evidence: \{"seen":1\}/);
    assert.match(list, /alternatives: \["alt"\]/);
    const bare = ReviewCli.printLocatorEntry({ identity: {} });
    assert.doesNotMatch(bare, /revocation history/);
    assert.match(bare, /prior decisions: \(none\)/);
    const past = ReviewCli.printLocatorEntry({ identity: {}, revocationHistory: [{ actor: "r1" }], decisionHistory: [{ actor: "d1", kind: "approve" }] });
    assert.match(past, /revocation history:\n.*by r1/);
    assert.match(past, /prior decisions \(local.*\n.*approve by d1/);
});

test("the read-only store loader names why it refused", (t) => {
    const file = path.join(tmp(t), "memory.json");
    fs.writeFileSync(file, "{}");
    const load = () => ReviewCli.loadProposalsReadOnly(file);
    const failWith = (code) => t.mock.method(fs, "readSync", () => { throw Object.assign(new Error(`boom ${code}`), { code }); });
    failWith("EIO");
    assert.strictEqual(load().error, "boom EIO");
    t.mock.restoreAll();
    t.mock.method(fs, "fstatSync", () => ({ isFile: () => false, size: 0 }));
    assert.match(load().error, /not a regular file/);
    t.mock.restoreAll();
    t.mock.method(fs, "fstatSync", () => ({ isFile: () => true, size: 1e12 }));
    assert.strictEqual(load().error, "locator memory store exceeds the size bound");
    t.mock.restoreAll();
    const { SCHEMA_VERSION } = require("../../src/core/locator/LocatorMemory");
    fs.writeFileSync(file, JSON.stringify({ schemaVersion: SCHEMA_VERSION, rejections: [null, 3], entries: { k: { pendingCandidate: {} } } }));
    assert.strictEqual(load().ok, true);
});

// ---------------------------------------------------------------- ledger
const row = (actor, at = new Date()) => ({ src: "t2", kind: "approve", actor, at: at.toISOString() });
const lines = (dir) => fs.readFileSync(Ledger.ledgerPath(dir), "utf8").split("\n");

test("appends add no blank lines", (t) => {
    const dir = tmp(t);
    Ledger.append(row("a"), dir);
    Ledger.append(row("b"), dir);
    assert.strictEqual(lines(dir).length, 3);
});

test("a folder that cannot be written fails at once, not after the lock wait", { skip: root }, (t) => {
    const dir = tmp(t);
    Ledger.append(row("a"), dir);
    fs.chmodSync(dir, 0o500);
    quiet(t);
    const start = Date.now();
    assert.strictEqual(Ledger.append(row("b"), dir), false);
    assert.throws(() => Ledger.eraseActor("a", dir), { code: "EACCES" });
    assert.ok(Date.now() - start < 3000);
});

test("erasing with no ledger folder does nothing", (t) => {
    assert.strictEqual(Ledger.eraseActor("a", path.join(tmp(t), "none")), 0);
});

test("a ledger that is a pipe is neither appended to nor read", { skip: process.platform === "win32" }, (t) => {
    const dir = tmp(t);
    execFileSync("mkfifo", [Ledger.ledgerPath(dir)]);
    quiet(t);
    assert.strictEqual(Ledger.append(row("a"), dir), false);
});

test("a ledger swapped for a link or a non-file after the first look is not read", (t) => {
    const dir = tmp(t);
    Ledger.append(row("a"), dir);
    const file = Ledger.ledgerPath(dir);
    quiet(t);
    const plain = fs.lstatSync(file);
    const link = path.join(dir, "link.jsonl");
    fs.symlinkSync(file, link);
    t.mock.method(fs, "lstatSync", () => plain);
    assert.deepStrictEqual(Ledger.readRows(link).rows, []);
    t.mock.restoreAll();
    quiet(t);
    t.mock.method(fs, "fstatSync", () => ({ isFile: () => false, size: plain.size }));
    assert.deepStrictEqual(Ledger.readRows(file).rows, []);
});

test("compaction leaves a ledger with nothing to drop alone, and backs off from a foreign writer", (t) => {
    const dir = tmp(t);
    const file = Ledger.ledgerPath(dir);
    Ledger.append(row("a"), dir);
    const before = fs.statSync(file).ino;
    assert.strictEqual(Ledger.applyRetention(file, { force: true }), false);
    assert.strictEqual(fs.statSync(file).ino, before);
    Ledger.append(row("old", new Date(0)), dir);
    const real = fs.writeFileSync;
    t.mock.method(fs, "writeFileSync", (p, ...rest) => { real(p, ...rest); if (String(p).includes(".tmp-")) fs.appendFileSync(file, "foreign\n"); });
    assert.strictEqual(Ledger.applyRetention(file, { force: true }), false);
    t.mock.restoreAll();
    assert.match(fs.readFileSync(file, "utf8"), /foreign/);
    assert.deepStrictEqual(fs.readdirSync(dir), [path.basename(file)]);
});

test("a rewrite that fails leaves no copy of the ledger behind", (t) => {
    const dir = tmp(t);
    const file = Ledger.ledgerPath(dir);
    Ledger.append(row("a"), dir);
    Ledger.append(row("old", new Date(0)), dir);
    quiet(t);
    t.mock.method(fs, "renameSync", () => { throw Object.assign(new Error("busy"), { code: "EPERM" }); });
    assert.strictEqual(Ledger.applyRetention(file, { force: true }), false);
    assert.throws(() => Ledger.eraseActor("a", dir), { code: "EPERM" });
    assert.deepStrictEqual(fs.readdirSync(dir), [path.basename(file)]);
});
