"use strict";
// Edge paths the other suites never executed: preflight's refusals, the proposal printer with full
// and damaged stores, the evidence fixture's drop rules, unwritable or redirected output, ledger
// erasure racing appends, and hostile input to redaction.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..", "..");
const NODE = process.execPath;
const CLI = path.join(ROOT, "falcon.js");
const Preflight = require("../../src/core/integration/Preflight");
const ReviewCli = require("../../src/core/integration/ReviewCli");
const Reporter = require("../../src/core/integration/Reporter");
const { extend } = require("../../src/core/integration/TargetFixture");
const { redactText, stripUrlQueries } = require("../../src/core/parallel/Schemas");
const root = typeof process.getuid === "function" && process.getuid() === 0;

const tmp = (t, name) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `falcon-edge-${name}-`));
    t.after(() => { spawnSync("chmod", ["-R", "u+w", dir]); fs.rmSync(dir, { recursive: true, force: true }); });
    return dir;
};
const preflight = (dir, args = []) => spawnSync(NODE, [CLI, "preflight", ...args], { cwd: dir, encoding: "utf8", timeout: 60000 });
const fakePlaywright = (dir, pkg) => {
    const at = path.join(dir, "node_modules", "playwright");
    fs.mkdirSync(at, { recursive: true });
    fs.writeFileSync(path.join(at, "package.json"), JSON.stringify({ name: "playwright", ...pkg }));
    fs.writeFileSync(path.join(at, "index.js"), "module.exports = { chromium: { executablePath() { throw new Error('none'); } } };");
};

// ---------------------------------------------------------------- preflight
test("supported version range: bounds, operators and unreadable versions", () => {
    const v = Preflight.versionSatisfies;
    for (const [version, range, want] of [
        ["1.65.0", ">=1.65.0 <1.67.0", true], ["1.64.99", ">=1.65.0 <1.67.0", false], ["1.67.0", ">=1.65.0 <1.67.0", false],
        ["1.66.0-alpha-1", ">=1.65.0 <1.67.0", true], ["v2.0.0", "<=2.0.0", true], ["2.0.1", "<=2.0.0", false],
        ["2.0.0", ">2.0.0", false], ["2.0.0", "=2.0.0", true], ["", ">=1.0.0", false], ["latest", ">=1.0.0", false], [null, ">=1.0.0", false],
    ]) assert.strictEqual(v(version, range), want, `${version} ${range}`);
});

test("preflight refuses an unsupported peer and ignores one with no version", (t) => {
    const dir = tmp(t, "peer");
    fakePlaywright(dir, { version: "9.9.9" });
    const bad = preflight(dir);
    assert.strictEqual(bad.status, 2, bad.stdout);
    assert.match(bad.stdout, /unsupported version/);
    assert.match(bad.stdout, /browser installed: no/);
    fakePlaywright(dir, {});
    const none = preflight(dir);
    assert.strictEqual(none.status, 0, none.stdout);
    assert.match(none.stdout, /playwright peer: not installed/);
});

// An installed package keeps its data in the user's folder; a source checkout uses its own.
const installedCli = (dir) => {
    const at = path.join(dir, "node_modules", "falcon-automation");
    for (const f of ["falcon.js", "package.json", "src", "utils"]) fs.cpSync(path.join(ROOT, f), path.join(at, f), { recursive: true });
    return path.join(at, "falcon.js");
};

test("preflight fails when the private directory cannot be written", { skip: root }, (t) => {
    const asFile = tmp(t, "datafile");
    fs.writeFileSync(path.join(asFile, "data"), "not a directory");
    const readOnly = tmp(t, "datadir");
    fs.mkdirSync(path.join(readOnly, "data"), { mode: 0o500 });
    for (const dir of [asFile, readOnly]) {
        const r = spawnSync(NODE, [installedCli(dir), "preflight"], { cwd: dir, encoding: "utf8", env: { ...process.env, NODE_PATH: path.join(ROOT, "node_modules") } });
        assert.strictEqual(r.status, 1, r.stdout + r.stderr);
        assert.match(r.stdout, /private directory writable: no/);
    }
});

test("preflight --example reports failure when the temp directory is unusable", { skip: root }, async (t) => {
    const dir = tmp(t, "tmpdir");
    const blocked = path.join(dir, "blocked");
    fs.writeFileSync(blocked, "");
    const r = spawnSync(NODE, [CLI, "preflight", "--example"], { cwd: dir, encoding: "utf8", env: { ...process.env, TMPDIR: blocked } });
    assert.notStrictEqual(r.status, 0, r.stdout);
});

// ---------------------------------------------------------------- proposals
const hostile = "a\u001b[31m\u202e\nb";
const fullEntry = {
    identityKey: hostile, identity: { origin: "https://a.test", pathname: "/p", action: "click", originalSelector: hostile },
    occurrences: 3,
    signature: {
        tagName: "button", role: "button", attributes: { id: "h", [hostile]: "h" }, accessibleNameApprox: hostile, textApprox: hostile,
        landmark: "main", boundingBoxBucket: hostile,
    },
    pendingCandidate: {
        selector: hostile, firstSeen: "2020-01-01T00:00:00.000Z", runnerUp: { selector: hostile },
        confidence: 0.5, contributions: { rawTotal: 1 }, previouslyRejected: { count: 2, lastRejectedAt: "2026-01-01T00:00:00Z" },
    },
    revocationHistory: [{ note: hostile }, {}, null],
    decisionHistory: [{ note: hostile, proposal: { selector: hostile } }, {}, null],
};

test("a full or half-empty entry prints with no control characters", () => {
    for (const entry of [fullEntry, { pendingCandidate: { selector: "#a", firstSeen: "garbage" } }, {}, { signature: 5, contributions: null }]) {
        for (const text of [ReviewCli.printLocatorEntry(entry), ReviewCli.printLocatorList([entry])]) {
            assert.doesNotMatch(text, /[\u001b\u202e]/);
        }
    }
});

test("a pending repair's age is never invented from a missing or future date", () => {
    for (const seen of [undefined, "", "garbage", "1969-01-01", "2999-01-01"]) {
        const text = ReviewCli.printLocatorList([{ pendingCandidate: { selector: "#a", firstSeen: seen } }], { ttlDays: 30 });
        assert.match(text, /age unknown/, String(seen));
        assert.doesNotMatch(text, /NaN/);
    }
});

test("damaged proposal stores load as an error or skip the damaged rows, never throw", (t) => {
    const dir = tmp(t, "store");
    const file = (name, body) => { const f = path.join(dir, name); fs.writeFileSync(f, body); return f; };
    const load = ReviewCli.loadProposalsReadOnly;
    const version = require("../../src/core/locator/LocatorMemory").SCHEMA_VERSION;
    assert.strictEqual(load(path.join(dir, "missing")).entries.size, 0);
    assert.strictEqual(load(dir).ok, false);
    fs.symlinkSync(file("real", "{}"), path.join(dir, "link"));
    assert.strictEqual(load(path.join(dir, "link")).ok, false);
    for (const bad of ["", "{", "\u0000"]) assert.strictEqual(load(file("bad", bad)).ok, false, JSON.stringify(bad));
    for (const empty of ["null", "[]", "5", JSON.stringify({ schemaVersion: version }), JSON.stringify({ schemaVersion: version, entries: [] })]) {
        assert.strictEqual(load(file("empty", empty)).entries.size, 0, empty);
    }
    assert.strictEqual(load(file("old", JSON.stringify({ schemaVersion: version + 1, entries: {} }))).ok, false);
    const junk = load(file("junk", JSON.stringify({
        schemaVersion: version,
        entries: { a: null, b: 5, c: { pendingCandidate: { selector: "#c" } } },
        rejections: [null, 1, {}, { identityKey: "c" }, { identityKey: "c", candidateSelector: "#c" }, { identityKey: "c", candidateSelector: "#c", rejectedAt: "x" },
            { identityKey: "c", candidateSelector: "#c", rejectedAt: "2026-01-01T00:00:00Z" }],
    })));
    assert.deepStrictEqual([...junk.entries.keys()], ["c"]);
    assert.strictEqual(junk.entries.get("c").pendingCandidate.previouslyRejected.count, 1);
    const big = path.join(dir, "big");
    fs.writeFileSync(big, "{}");
    fs.truncateSync(big, 64 * 1024 * 1024);
    assert.strictEqual(load(big).ok, false);
});

// ---------------------------------------------------------------- evidence fixture
const capture = async (t, { page = "https://a.test/x", count = 1, data, evaluate, attach, options = { falconTargetEvidence: true, falconAllowedOrigins: ["https://a.test"] } } = {}) => {
    let fixtures;
    extend({ extend: (f) => { fixtures = f; } });
    const attached = [];
    const locator = { page: () => (page === null ? null : { url: () => page }), count: async () => count, evaluate: evaluate || (async () => data) };
    let result;
    t.mock.method(process.stderr, "write", () => true);
    await fixtures.targetEvidence(options, async (c) => { result = await c(locator, {}); },
        { attach: attach || (async (name, a) => { attached.push(JSON.parse(a.body.toString())); }) });
    t.mock.restoreAll();
    return { result, attached };
};
const good = { origin: "https://a.test", tag: "button", role: "button", accessibleName: "Pay now", attrNames: ["id", "data-secret-value", "id", 7] };

test("evidence keeps only the declared fields and allowed attribute names", async (t) => {
    const { result, attached } = await capture(t, { data: good });
    assert.strictEqual(result, true);
    assert.deepStrictEqual(Object.keys(attached[0]).sort(), ["accessibleNameHash", "attrNames", "origin", "role", "tag"]);
    assert.deepStrictEqual(attached[0].attrNames, ["id"]);
    assert.doesNotMatch(JSON.stringify(attached), /Pay now|data-secret-value/);
    const empty = await capture(t, { data: { origin: "https://a.test", tag: 1, role: "", accessibleName: "", attrNames: null } });
    assert.deepStrictEqual(empty.attached[0], { tag: "", role: null, accessibleNameHash: null, attrNames: [], origin: "https://a.test" });
});

test("evidence is dropped, quietly, whenever it cannot be trusted", async (t) => {
    for (const [name, args] of Object.entries({
        off: { data: good, options: { falconTargetEvidence: false, falconAllowedOrigins: ["https://a.test"] } },
        noOrigins: { data: good, options: { falconTargetEvidence: true, falconAllowedOrigins: "https://a.test" } },
        noPage: { data: good, page: null },
        badUrl: { data: good, page: "not a url" },
        otherOrigin: { data: good, page: "https://b.test/" },
        frameOrigin: { data: { ...good, origin: "https://evil.test" } },
        none: { data: good, count: 0 },
        several: { data: good, count: 2 },
        detached: { evaluate: async () => { throw new Error("detached"); } },
        attachFails: { data: good, attach: async () => { throw new Error("full"); } },
    })) {
        const { result, attached } = await capture(t, args);
        assert.strictEqual(result, false, name);
        assert.deepStrictEqual(attached, [], name);
    }
});

// ---------------------------------------------------------------- reporter output
const report = async (outputDir, cwd) => {
    const script = `const R = require(${JSON.stringify(path.join(ROOT, "src/core/integration/Reporter"))});
        const r = new R({ outputDir: ${JSON.stringify(outputDir)} });
        r.onTestEnd({ id: "a", title: "t", outcome: () => "unexpected" }, { status: "failed", errors: [{ message: "m" }] }); r.onEnd();`;
    return spawnSync(NODE, ["-e", script], { cwd, encoding: "utf8" });
};

test("an unwritable or redirected output folder never changes the exit code or writes elsewhere", { skip: root }, async (t) => {
    const dir = tmp(t, "out");
    fs.mkdirSync(path.join(dir, "ro"), { mode: 0o500 });
    fs.mkdirSync(path.join(dir, "elsewhere"));
    fs.symlinkSync("elsewhere", path.join(dir, "link"));
    for (const outputDir of ["ro/out", "link/out", "link"]) {
        const r = await report(outputDir, dir);
        assert.strictEqual(r.status, 0, r.stderr);
        assert.match(r.stderr, /onEnd failed/, outputDir);
    }
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, "elsewhere")), []);
});

test("reporters finishing at the same moment each keep their own file", async (t) => {
    const out = path.join(tmp(t, "many"), "out");
    await Promise.all(Array.from({ length: 25 }, () => new Reporter({ outputDir: out }).onEnd()));
    const files = fs.readdirSync(out);
    assert.strictEqual(files.length, 25);
    for (const f of files) JSON.parse(fs.readFileSync(path.join(out, f), "utf8"));
});

test("odd reporter input never throws", async (t) => {
    const r = new Reporter({ outputDir: path.join(tmp(t, "odd"), "out"), allowedOrigins: "x", memoryPath: 5 });
    const results = [undefined, null, {}, { status: "failed" }, { status: "failed", errors: [null] }, { status: "failed", errors: "x", attachments: "x" },
        { status: "interrupted", errors: [{ message: 5, stack: {} }], attachments: [null, {}, { name: "falcon-target-identity", body: Buffer.from("{") }] }];
    for (const test_ of [undefined, null, {}, { id: 5, title: {}, parent: { project: () => { throw new Error("x"); } }, outcome: () => { throw new Error("x"); } }]) {
        for (const result of results) r.onTestEnd(test_, result);
    }
    assert.strictEqual(await r.onEnd(), undefined);
});

// ---------------------------------------------------------------- ledger
test("erasing an actor while other processes append loses no row of anyone else", async (t) => {
    const dir = tmp(t, "race");
    const Ledger = path.join(ROOT, "src/core/locator/ReviewLedger");
    const writer = (actor) => new Promise((resolve) => {
        const script = `const L = require(${JSON.stringify(Ledger)});
            let failed = 0; for (let i = 0; i < 200; i++) if (L.append({ src: "t2", kind: "approve", actor: ${JSON.stringify(actor)}, at: new Date().toISOString() }, ${JSON.stringify(dir)}) === false) failed++;
            process.exit(failed ? 1 : 0);`;
        spawn(NODE, ["-e", script], { cwd: dir, stdio: "ignore" }).on("close", resolve);
    });
    const L = require(Ledger);
    await writer("erase-me");
    const running = Promise.all(["keep-1", "keep-2", "keep-3"].map(writer));
    while (!fs.readFileSync(L.ledgerPath(dir), "utf8").includes("keep-")) await new Promise((r) => setTimeout(r, 2));
    for (let i = 0; i < 40; i++) { L.eraseActor("erase-me", dir); await new Promise((r) => setTimeout(r, 3)); }
    assert.deepStrictEqual(await running, [0, 0, 0]);
    L.eraseActor("erase-me", dir);
    const text = fs.readFileSync(L.ledgerPath(dir), "utf8");
    assert.doesNotMatch(text, /"erase-me"/);
    for (const actor of ["keep-1", "keep-2", "keep-3"]) assert.strictEqual(text.split(`"${actor}"`).length - 1, 200, actor);
});

for (const [name, rewrite] of [["erase", (L, d) => L.eraseActor("old", d)], ["compaction", (L, d) => L.applyRetention(L.ledgerPath(d), { force: true })]]) {
    test(`a row appended while ${name} is mid-rewrite is not lost`, async (t) => {
        const L = require("../../src/core/locator/ReviewLedger");
        const dir = tmp(t, "gap");
        const row = (actor, at = new Date()) => L.append({ src: "t2", kind: "approve", actor, at: at.toISOString() }, dir);
        row("old", new Date(0));
        const real = fs.renameSync;
        let child;
        t.mock.method(fs, "renameSync", (a, b) => {
            fs.renameSync.mock.restore();
            child = spawn(NODE, ["-e", `require(${JSON.stringify(path.join(ROOT, "src/core/locator/ReviewLedger"))}).append({ src: "t2", kind: "approve", actor: "late", at: new Date().toISOString() }, ${JSON.stringify(dir)})`], { cwd: dir, stdio: "ignore" });
            spawnSync(NODE, ["-e", "setTimeout(() => {}, 500)"]); // give the writer time to reach the lock
            real(a, b);
        });
        rewrite(L, dir);
        await new Promise((resolve) => child.on("close", resolve));
        assert.match(fs.readFileSync(L.ledgerPath(dir), "utf8"), /"late"/);
        assert.ok(!fs.existsSync(`${L.ledgerPath(dir)}.lock`));
    });
}

test("a lock left by a crashed process is broken, a fresh one makes the append fail loudly", (t) => {
    const L = require("../../src/core/locator/ReviewLedger");
    const dir = tmp(t, "stale");
    const lock = `${L.ledgerPath(dir)}.lock`;
    fs.writeFileSync(lock, "");
    fs.utimesSync(lock, new Date(0), new Date(0));
    assert.strictEqual(L.append({ src: "t2", kind: "approve", actor: "a", at: new Date().toISOString() }, dir), true);
    fs.writeFileSync(lock, "");
    const future = new Date(Date.now() + 60000);
    fs.utimesSync(lock, future, future);
    t.mock.method(process.stdout, "write", () => true);
    assert.strictEqual(L.append({ src: "t2", kind: "approve", actor: "b", at: new Date().toISOString() }, dir), false);
    assert.throws(() => L.eraseActor("a", dir), /locked/);
});

// ---------------------------------------------------------------- redaction
test("random and hostile text: redaction never throws, stays quick ", () => {
    const parts = ["http://", "https://", "postgres://", "://", "@", ":", "/", "?", "#", "=", " ", "\n", "\"", "'", "\\", "[", "]", "password", "token", "Bearer ", "Basic ",
        "Authorization:", "a", "1", ".", "-", "_", "é", "\ud800", "\u202e", "\u0000", "a".repeat(40)];
    let seed = 7;
    const rand = (n) => { seed = (seed * 48271) % 2147483647; return seed % n; };
    const started = Date.now();
    for (let i = 0; i < 4000; i++) {
        const s = Array.from({ length: rand(60) }, () => parts[rand(parts.length)]).join("");
        assert.strictEqual(typeof redactText(s), "string");
        assert.strictEqual(typeof stripUrlQueries(s), "string");
    }
    for (const v of [undefined, null, 0, false, {}, []]) assert.strictEqual(typeof redactText(v), "string");
    assert.ok(Date.now() - started < 20000);
});

test("a planted secret never survives, wherever it is planted", async (t) => {
    const secret = ["Qz7", "canary", "Xy"].join("");
    const shapes = [`password=${secret}`, `token: ${secret}`, `API_KEY=${secret}`, `"secret": "${secret}"`, `Bearer ${secret}`, `Cookie: sid=${secret}`,
        `https://h.test/p?k=${secret}`, `https://h.test/p#${secret}`, ["https://u:", secret, "@h.test/"].join(""), ["amqp://", secret, "@h.test"].join("")];
    const around = ["", "x ", "\n", "(", "error: ", "é ", "{", "> "];
    const tail = ["", " y", "\n", ")", ",", "; z", "}"];
    const out = path.join(tmp(t, "plant"), "out");
    const r = new Reporter({ outputDir: out });
    let n = 0;
    for (const shape of shapes) for (const a of around) for (const b of tail) {
        r.onTestEnd({ id: String(n), title: a + shape + b, outcome: () => "unexpected" }, { status: "failed", errors: [{ message: a + shape + b, stack: a + shape + b }] });
        n++;
    }
    assert.ok(n >= 500);
    await r.onEnd();
    const raw = fs.readFileSync(path.join(out, fs.readdirSync(out)[0]), "utf8");
    const at = raw.indexOf(secret);
    assert.strictEqual(at, -1, raw.slice(Math.max(0, at - 80), at + 40));
});
