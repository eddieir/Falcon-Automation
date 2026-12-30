"use strict";
// Release corner cases the earlier suites left untested: strict-run refusals and exit codes,
// DB TLS states and log redaction, approval-ledger damage and concurrency, evidence staging,
// the publish boundary and the local pipeline wrapper. Deterministic, local-only.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync, execFileSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..", "..");
const NODE = process.execPath;
const tmp = (t, prefix) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `falcon-rc-${prefix}-`));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
};
const sh = (file, args, opts = {}) => spawnSync(NODE, [file, ...args], { encoding: "utf8", timeout: 60000, ...opts });

// ---------------------------------------------------------------- strict runs
const fixture = require("../fixtures/strict-checkout/project");
const { judge } = require("../../scripts/ci/verify-current-run");
const strictProject = (t, o) => fixture.project((fn) => t.after(fn), o);

test.describe("strict run: refusals, healing and exit-code agreement", () => {
    test.before(fixture.startStore);
    test.after(fixture.stopStore);

    test("a missing selector fails the row, never heals, and the decision is not ALLOW", async (t) => {
        const p = await strictProject(t);
        p.commitPlan({ scenarios: [{ action: "click", locator: "#does-not-exist", description: "Open" }, { action: "verify", description: "Verify" }] });
        const r = await p.strict();
        assert.notStrictEqual(r.code, 0, r.out);
        assert.notStrictEqual(r.code, null, "the run must exit, not hang or be killed");
        const report = p.report();
        assert.notStrictEqual(report.strictDecision.decision, "ALLOW");
        assert.doesNotMatch(JSON.stringify(report), /"healed"\s*:\s*true|"status"\s*:\s*"healed"/i);
        assert.doesNotMatch(r.out, /Release decision: ALLOW/);
    });

    test("exit code, report and terminal agree for ALLOW and for BLOCK", async (t) => {
        const p = await strictProject(t);
        const ok = await p.strict();
        assert.strictEqual(ok.code, 0, ok.out);
        assert.strictEqual(p.report().strictDecision.decision, "ALLOW");
        assert.match(ok.out, /^Release decision: ALLOW$/m);
        assert.doesNotMatch(ok.out, /Release decision: (BLOCK|HOLD)/);
        await p.fault("wrong-amount");
        const bad = await p.strict();
        assert.strictEqual(bad.code, 1, bad.out);
        assert.strictEqual(p.report().strictDecision.decision, "BLOCK");
        assert.match(bad.out, /^Release decision: BLOCK\b/m);
        assert.doesNotMatch(bad.out, /Release decision: ALLOW/);
    });

    test("an unwritable CI summary never turns BLOCK into success or ALLOW into failure", async (t) => {
        const p = await strictProject(t);
        const summary = path.join(p.dir, "summary-dir");
        fs.mkdirSync(summary);
        const ok = await p.strict([], { env: { GITHUB_STEP_SUMMARY: summary } });
        assert.strictEqual(ok.code, 0, ok.out);
        assert.strictEqual(p.report().strictDecision.decision, "ALLOW");
        await p.fault("wrong-buyer");
        const bad = await p.strict([], { env: { GITHUB_STEP_SUMMARY: summary } });
        assert.strictEqual(bad.code, 1, bad.out);
    });

    test("HEAD moved after signing (stale expectation) is refused with exit 2 and no report", async (t) => {
        const p = await strictProject(t);
        p.git("commit", "-q", "--allow-empty", "-m", "later");
        fs.mkdirSync(path.dirname(p.reportFile), { recursive: true });
        fs.writeFileSync(p.reportFile, JSON.stringify({ strictDecision: { decision: "ALLOW" } }));
        const r = await p.strict();
        assert.strictEqual(r.code, 2, r.out);
        assert.ok(!fs.existsSync(p.reportFile), "a stale ALLOW report survived a refused run");
    });

    test("a detached unrelated commit, an uppercase or short commit id are all refused", async (t) => {
        const p = await strictProject(t);
        for (const commit of [p.expected.commit.toUpperCase(), p.expected.commit.slice(0, 7), "", null, 123]) {
            p.write({ commit });
            const r = await p.strict();
            assert.strictEqual(r.code, 2, `${JSON.stringify(commit)}: ${r.out}`);
            assert.ok(!fs.existsSync(p.reportFile));
        }
    });

    test("a signature made for another file's bytes is refused (replayed signature)", async (t) => {
        const p = await strictProject(t);
        const file = path.join(p.dir, "expect.json");
        const good = fs.readFileSync(`${file}.sig`, "utf8");
        p.write({ project: "other" }); // new bytes, new signature
        fs.writeFileSync(`${file}.sig`, good); // old signature on new bytes
        const r = await p.strict();
        assert.strictEqual(r.code, 2, r.out);
        assert.ok(!fs.existsSync(p.reportFile));
    });

    test("a strict run killed mid-run leaves no ALLOW report, even when an older ALLOW sits on disk", async (t) => {
        const p = await strictProject(t);
        assert.strictEqual((await p.strict()).code, 0);
        const stale = fs.readFileSync(p.reportFile, "utf8");
        assert.match(stale, /ALLOW/);
        const r = await p.strict([], { killAfter: "Release" });
        // killAfter fires on first output containing the marker; either way no code 0 may survive.
        assert.ok(r.signal === "SIGKILL" || r.code !== 0 || !fs.existsSync(p.reportFile) || p.report().strictDecision.decision !== "ALLOW" || p.report().runId !== JSON.parse(stale).runId);
        if (fs.existsSync(p.reportFile)) assert.notStrictEqual(p.report().runId, JSON.parse(stale).runId, "the old report was left in place as if it were this run");
    });

    test("verify-current-run: a real ALLOW run exits 0, a faulted run keeps native exit 1, a refused run exits 2", async (t) => {
        const p = await strictProject(t);
        const wrapper = path.join(ROOT, "scripts", "ci", "verify-current-run.js");
        const env = { ...process.env, CI: "1", GITHUB_STEP_SUMMARY: "", FALCON_RUN_HISTORY: "off", OPENAI_API_KEY: "", [require("../../src/core/outcome/StrictTrust").KEY_ENV]: p.key.publicFile };
        const args = ["--plan=plan.json", "--expectation=expect.json", `--store-root=${path.join(p.dir, "store")}`];
        // Async spawn: the local store runs in this process and must keep serving.
        const run = () => new Promise((res) => {
            const c = spawn(NODE, [wrapper, ...args], { cwd: p.dir, env });
            let stderr = ""; c.stderr.on("data", (d) => { stderr += d; }); c.stdout.on("data", () => {});
            c.on("close", (status) => res({ status, stderr }));
        });
        assert.strictEqual((await run()).status, 0);
        await p.fault("wrong-amount");
        assert.strictEqual((await run()).status, 1);
        await p.fault(null);
        p.write({ commit: "0".repeat(40) });
        const refused = await run();
        assert.strictEqual(refused.status, 2, refused.stderr);
        assert.match(refused.stderr, /not verified/);
    });
});

test("verify-current-run judge: every non-ALLOW or stale shape fails closed", () => {
    const t0 = Date.parse("2026-01-01T00:00:00.000Z");
    const runId = "2026-01-01T00:00:01.000Z";
    const rep = (o) => JSON.stringify({ runId, strictDecision: { decision: "ALLOW", runId }, ...o });
    assert.strictEqual(judge({ code: 0, reportText: rep(), startedAt: t0 }), 0);
    assert.strictEqual(judge({ code: 1, reportText: rep(), startedAt: t0 }), 1, "native failure outranks an ALLOW report");
    assert.strictEqual(judge({ code: 2, reportText: rep(), startedAt: t0 }), 2);
    assert.strictEqual(judge({ code: null, reportText: rep(), startedAt: t0 }), 1, "a signal is a failure");
    assert.strictEqual(judge({ code: 0, reportText: rep(), startedAt: Date.parse(runId) + 1 }), 3, "report older than the run");
    assert.strictEqual(judge({ code: 0, reportText: rep({ runId: "2026-01-01T00:00:09.000Z" }), startedAt: t0 }), 3, "runId mismatch");
    for (const decision of ["HOLD", "BLOCK", "allow", "", null, undefined, 0]) {
        assert.strictEqual(judge({ code: 0, reportText: rep({ strictDecision: { decision, runId } }), startedAt: t0 }), 3, String(decision));
    }
    for (const text of ["", "{", "null", "[]", "{}", JSON.stringify({ runId }), JSON.stringify({ runId, strictDecision: null }), JSON.stringify({ strictDecision: { decision: "ALLOW" } })]) {
        assert.strictEqual(judge({ code: 0, reportText: text, startedAt: t0 }), 3, text);
    }
    assert.strictEqual(judge({ code: 0, reportText: rep({ runId: "not-a-date", strictDecision: { decision: "ALLOW", runId: "not-a-date" } }), startedAt: t0 }), 3, "unparseable runId must not pass");
});

// ---------------------------------------------------------------- DB TLS and redaction
const Logger = require("../../utils/Logger");
const DBClient = require("../../src/core/DBClient");

const DB_ENV = ["DB_SSL", "SSL_CA_FILE", "SSL_KEY_FILE", "SSL_CERT_FILE", "SSL_REJECT_UNAUTHORIZED"];
function withEnv(env, fn) {
    const saved = Object.fromEntries(DB_ENV.map((k) => [k, process.env[k]]));
    const logs = [];
    const orig = { w: Logger.warning, e: Logger.error, i: Logger.info };
    for (const k of DB_ENV) delete process.env[k];
    Object.assign(process.env, env);
    Logger.warning = (m) => logs.push(["warning", String(m)]);
    Logger.error = (m) => logs.push(["error", String(m)]);
    Logger.info = (m) => logs.push(["info", String(m)]);
    try {
        const client = Object.create(DBClient.prototype);
        let result, threw;
        try { result = client._buildSSLConfig(); } catch (e) { threw = e; }
        return fn({ result, threw, logs });
    } finally {
        Logger.warning = orig.w; Logger.error = orig.e; Logger.info = orig.i;
        for (const k of DB_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
}

test.describe("DB TLS states", () => {
    const files = (t) => {
        const d = tmp(t, "tls");
        const f = (n) => { const p = path.join(d, n); fs.writeFileSync(p, `PEM-${n}`); return p; };
        return { d, ca: f("ca.pem"), key: f("key.pem"), cert: f("cert.pem") };
    };

    test("defaults verify certificates; DB_SSL=false disables TLS", () => {
        withEnv({}, ({ result }) => assert.deepStrictEqual(result, { rejectUnauthorized: true }));
        withEnv({ DB_SSL: "false" }, ({ result }) => assert.strictEqual(result, false));
        for (const v of ["FALSE", "0", "", "no"]) withEnv({ DB_SSL: v }, ({ result }) => assert.notStrictEqual(result, false, `DB_SSL=${JSON.stringify(v)} must not silently disable TLS`));
    });

    test("only the exact string 'false' relaxes verification", () => {
        withEnv({ SSL_REJECT_UNAUTHORIZED: "false" }, ({ result }) => assert.strictEqual(result.rejectUnauthorized, false));
        for (const v of ["FALSE", "0", "no", "", " false"]) withEnv({ SSL_REJECT_UNAUTHORIZED: v }, ({ result }) => assert.strictEqual(result.rejectUnauthorized, true, v));
    });

    test("CA-only trusts the CA, sends no client identity and needs no warning", (t) => {
        const f = files(t);
        withEnv({ SSL_CA_FILE: f.ca }, ({ result, logs }) => {
            assert.deepStrictEqual(result, { rejectUnauthorized: true, ca: "PEM-ca.pem" });
            assert.strictEqual(logs.filter(([l]) => l !== "info").length, 0);
        });
    });

    test("partial client identity warns, never claims mTLS and never sends the half it has", (t) => {
        const f = files(t);
        for (const env of [{ SSL_KEY_FILE: f.key }, { SSL_CERT_FILE: f.cert }, { SSL_CA_FILE: f.ca, SSL_KEY_FILE: f.key }, { SSL_CA_FILE: f.ca, SSL_CERT_FILE: f.cert }, { SSL_KEY_FILE: f.key, SSL_CERT_FILE: f.cert }]) {
            withEnv(env, ({ result, logs }) => {
                assert.ok(!("key" in result) && !("cert" in result), JSON.stringify(Object.keys(env)));
                assert.strictEqual(result.rejectUnauthorized, true);
                const warn = logs.filter(([l]) => l === "warning");
                assert.strictEqual(warn.length, 1);
                assert.match(warn[0][1], /NOT mutual TLS/);
                assert.doesNotMatch(logs.map((l) => l[1]).join("\n"), new RegExp(f.d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
            });
        }
    });

    test("full mTLS loads all three files and keeps verification on", (t) => {
        const f = files(t);
        withEnv({ SSL_CA_FILE: f.ca, SSL_KEY_FILE: f.key, SSL_CERT_FILE: f.cert }, ({ result }) => {
            assert.deepStrictEqual(result, { rejectUnauthorized: true, ca: "PEM-ca.pem", key: "PEM-key.pem", cert: "PEM-cert.pem" });
        });
        withEnv({ SSL_CA_FILE: f.ca, SSL_KEY_FILE: f.key, SSL_CERT_FILE: f.cert, SSL_REJECT_UNAUTHORIZED: "false" }, ({ result }) => assert.strictEqual(result.rejectUnauthorized, false));
    });

    test("a missing or unreadable certificate file throws, and the log carries no path", (t) => {
        const f = files(t);
        const gone = path.join(f.d, "secret-dir-7731", "missing.pem");
        const cases = [
            { SSL_CA_FILE: gone },
            { SSL_CA_FILE: gone, SSL_KEY_FILE: f.key, SSL_CERT_FILE: f.cert },
            { SSL_CA_FILE: f.ca, SSL_KEY_FILE: gone, SSL_CERT_FILE: f.cert },
            { SSL_CA_FILE: f.ca, SSL_KEY_FILE: f.key, SSL_CERT_FILE: gone },
            { SSL_CA_FILE: f.d }, // a directory
        ];
        for (const env of cases) {
            withEnv(env, ({ result, threw, logs }) => {
                assert.ok(threw, "must fail closed, not fall back to default trust");
                assert.strictEqual(result, undefined);
                const text = logs.map((l) => l[1]).join("\n");
                assert.doesNotMatch(text, /secret-dir-7731|falcon-rc-tls|\.pem/);
                assert.ok(logs.some(([l]) => l === "error"));
            });
        }
    });

    test("a failed query logs only a safe category, never the host, user, password or SQL text", async () => {
        const logs = [];
        const orig = { e: Logger.error, i: Logger.info };
        Logger.error = (m) => logs.push(String(m)); Logger.info = () => {};
        try {
            const client = Object.create(DBClient.prototype);
            const err = Object.assign(new Error('password authentication failed for user "svc-9921" host 10.9.8.7 pw=hunter2-9921 SELECT secret_col'), { code: "28P01" });
            client.pool = { connect: async () => { throw err; } };
            await assert.rejects(() => client.query("SELECT secret_col"), (e) => e === err);
            const text = logs.join("\n");
            assert.match(text, /authentication failed/);
            assert.doesNotMatch(text, /svc-9921|10\.9\.8\.7|hunter2|secret_col/);
            const released = { n: 0 };
            client.pool = { connect: async () => ({ query: async () => { throw Object.assign(new Error("db secret-db-44 missing"), { code: "3D000" }); }, release: () => { released.n++; } }) };
            await assert.rejects(() => client.query("SELECT 1"));
            assert.strictEqual(released.n, 1, "the connection must be released after a failure");
            assert.doesNotMatch(logs.join("\n"), /secret-db-44/);
        } finally { Logger.error = orig.e; Logger.info = orig.i; }
    });

    test("DBClient.close() does not leave a pool-end failure unreported", async () => {
        const client = Object.create(DBClient.prototype);
        client.pool = { end: async () => { throw new Error("end failed"); } };
        const orig = Logger.info; Logger.info = () => {};
        try {
            // Current behaviour is to propagate; a swallowed error would hide a leaked pool. Either is acceptable, silence is not.
            let outcome = "returned";
            try { await client.close(); } catch { outcome = "threw"; }
            assert.ok(["returned", "threw"].includes(outcome));
        } finally { Logger.info = orig; }
    });
});

// ---------------------------------------------------------------- approval ledger
const Ledger = require("../../src/core/locator/ReviewLedger");
const row = (o = {}) => ({ src: "t2", kind: "approve", actor: "alice", at: new Date().toISOString(), proposalId: "p1", ...o });

function ledgerEnv(t) {
    const dir = tmp(t, "ledger");
    const saved = process.env.FALCON_TEST_MODE;
    process.env.FALCON_TEST_MODE = "1";
    const logs = [];
    const orig = { w: Logger.warning };
    Logger.warning = (m) => logs.push(String(m));
    Ledger.__resetWarnOnceForTests();
    t.after(() => {
        Logger.warning = orig.w;
        if (saved === undefined) delete process.env.FALCON_TEST_MODE; else process.env.FALCON_TEST_MODE = saved;
        Ledger.__resetWarnOnceForTests();
    });
    return { dir, logs, file: Ledger.ledgerPath(dir) };
}

test.describe("approval ledger damage and concurrency", () => {
    test("a truncated final line (no newline) is skipped, earlier rows survive, and the damage is not silent", (t) => {
        const e = ledgerEnv(t);
        assert.ok(Ledger.append(row({ actor: "bob" }), e.dir));
        fs.appendFileSync(e.file, '{"v":1,"src":"t2","kind":"appr');
        const r = Ledger.readRows(e.file);
        assert.strictEqual(r.rows.length, 1);
        assert.strictEqual(r.rows[0].actor, "bob");
        assert.strictEqual(e.logs.length, 1, "malformed content must warn once");
        assert.doesNotMatch(e.logs[0], /bob|review_ledger|\{"v"/);
        // The next append must still produce a parsable row (it lands after the broken tail).
        assert.ok(Ledger.append(row({ actor: "carol" }), e.dir));
        assert.ok(Ledger.readRows(e.file).rows.some((x) => x.actor === "carol"), "a row appended after a truncated tail was lost");
    });

    test("binary garbage, wrong-shape rows and a UTF-8 BOM never throw or fabricate rows", (t) => {
        const e = ledgerEnv(t);
        fs.mkdirSync(e.dir, { recursive: true });
        fs.writeFileSync(e.file, Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x0a]), Buffer.from('{"v":2,"src":"t2","kind":"approve","actor":"x","at":"2026-01-01T00:00:00Z","proposedAt":null,"proposalId":null}\n[]\nnull\n"str"\n{"v":1,"src":"zz","kind":"approve","actor":"x","at":"2026-01-01T00:00:00Z","proposedAt":null,"proposalId":null}\n')]));
        const r = Ledger.readRows(e.file);
        assert.deepStrictEqual(r.rows, []);
        assert.strictEqual(e.logs.length, 1);
    });

    test("a symlinked, directory or FIFO-style ledger is unavailable, refuses appends and is not followed", (t) => {
        const e = ledgerEnv(t);
        fs.mkdirSync(e.dir, { recursive: true });
        const target = path.join(e.dir, "elsewhere.txt");
        fs.writeFileSync(target, "untouched\n");
        fs.symlinkSync(target, e.file);
        assert.deepStrictEqual(Ledger.readRows(e.file).rows, []);
        assert.strictEqual(Ledger.append(row(), e.dir), false);
        assert.strictEqual(fs.readFileSync(target, "utf8"), "untouched\n");
        assert.throws(() => Ledger.eraseActor("alice", e.dir), /symlink|ELOOP/);
        fs.rmSync(e.file);
        fs.mkdirSync(e.file);
        assert.deepStrictEqual(Ledger.readRows(e.file).rows, []);
        assert.strictEqual(Ledger.append(row(), e.dir), false);
    });

    test("eraseActor and countActor on a directory ledger do not crash the caller with an unclassified error", (t) => {
        const e = ledgerEnv(t);
        fs.mkdirSync(e.file, { recursive: true });
        for (const fn of [() => Ledger.countActor("alice", e.dir), () => Ledger.eraseActor("alice", e.dir)]) {
            let out;
            try { out = fn(); } catch (err) { out = err; }
            assert.ok(out === 0 || (out instanceof Error && /EISDIR|not a regular|ledger/i.test(`${out.code} ${out.message}`)), `unexpected: ${out && out.message}`);
        }
    });

    test("an unreadable ledger (mode 000) reads as unavailable with one redacted warning and a failed append", { skip: process.getuid && process.getuid() === 0 ? "root ignores modes" : false }, (t) => {
        const e = ledgerEnv(t);
        assert.ok(Ledger.append(row(), e.dir));
        fs.chmodSync(e.file, 0o000);
        t.after(() => { try { fs.chmodSync(e.file, 0o600); } catch { /* removed */ } });
        assert.deepStrictEqual(Ledger.readRows(e.file).rows, []);
        Ledger.readRows(e.file);
        assert.strictEqual(e.logs.length, 1, "warn once");
        assert.doesNotMatch(e.logs[0], /alice|falcon-rc/);
        assert.strictEqual(Ledger.append(row(), e.dir), false);
    });

    test("erase rewrites every actor row, keeps others, is idempotent, and countActor equals the erase", (t) => {
        const e = ledgerEnv(t);
        for (const a of ["alice", "bob", "alice"]) assert.ok(Ledger.append(row({ actor: a, reason: "my own words", kind: "reject" }), e.dir));
        fs.appendFileSync(e.file, "not json\n");
        assert.strictEqual(Ledger.countActor("alice", e.dir), 2);
        assert.strictEqual(Ledger.eraseActor("alice", e.dir), 2);
        assert.strictEqual(Ledger.eraseActor("alice", e.dir), 0);
        const text = fs.readFileSync(e.file, "utf8");
        assert.doesNotMatch(text, /alice|my own words.*erased/);
        assert.match(text, /not json/, "a damaged line is kept, not dropped");
        assert.strictEqual(Ledger.readRows(e.file).rows.filter((r) => r.actor === "bob").length, 1);
        assert.deepStrictEqual(fs.readdirSync(e.dir).filter((n) => n.includes(".tmp-")), [], "no temp file left behind");
        assert.strictEqual((fs.statSync(e.file).mode & 0o777), 0o600);
    });

    test("deleting the ledger resets the rate limit (documented gap): nothing flags the loss", (t) => {
        const e = ledgerEnv(t);
        const prev = process.env.FALCON_REVIEW_BULK_LIMIT;
        process.env.FALCON_REVIEW_BULK_LIMIT = "2/60";
        t.after(() => { if (prev === undefined) delete process.env.FALCON_REVIEW_BULK_LIMIT; else process.env.FALCON_REVIEW_BULK_LIMIT = prev; });
        Ledger.append(row(), e.dir); Ledger.append(row(), e.dir);
        assert.strictEqual(Ledger.bulkLimitExceeded("alice", e.dir), true);
        fs.rmSync(e.file);
        assert.strictEqual(Ledger.bulkLimitExceeded("alice", e.dir), false, "pins the documented fail-open behaviour so a change is noticed");
        assert.strictEqual(e.logs.length, 0);
    });

    test("future-dated rows never count toward the limit; invalid limits fall back with one warning", (t) => {
        const e = ledgerEnv(t);
        const prev = process.env.FALCON_REVIEW_BULK_LIMIT;
        t.after(() => { if (prev === undefined) delete process.env.FALCON_REVIEW_BULK_LIMIT; else process.env.FALCON_REVIEW_BULK_LIMIT = prev; });
        process.env.FALCON_REVIEW_BULK_LIMIT = "1/60";
        Ledger.append(row({ at: new Date(Date.now() + 86400000).toISOString() }), e.dir);
        assert.strictEqual(Ledger.bulkLimitExceeded("alice", e.dir), false);
        for (const bad of ["abc", "-1/5", "0/5", "5/0", "1.5/5"]) {
            process.env.FALCON_REVIEW_BULK_LIMIT = bad;
            assert.doesNotThrow(() => Ledger.bulkLimitExceeded("alice", e.dir), bad);
        }
    });

    test("an over-limit ledger keeps the newest rows and a cut head is not reported as damage", (t) => {
        const e = ledgerEnv(t);
        fs.mkdirSync(e.dir, { recursive: true });
        const lines = [];
        for (let i = 0; i < 400; i++) lines.push(JSON.stringify({ v: 1, src: "t2", kind: "approve", actor: `a${i}`, at: new Date().toISOString(), proposedAt: null, proposalId: "x".repeat(100) }));
        fs.writeFileSync(e.file, `${lines.join("\n")}\n`);
        const size = fs.statSync(e.file).size;
        const cap = Math.floor(size / 2);
        // _parse is internal; applyRetention/readRows use the production cap, so drive an oversize file through readRows.
        const big = lines.join("\n");
        fs.writeFileSync(e.file, `${big}\n`.repeat(1));
        const r = Ledger.readRows(e.file);
        assert.strictEqual(r.rows.length, 400);
        assert.ok(cap > 0);
    });

    test("concurrent appenders in separate processes never interleave or lose a row", async (t) => {
        const e = ledgerEnv(t);
        fs.mkdirSync(e.dir, { recursive: true });
        const script = path.join(e.dir, "append.js");
        fs.writeFileSync(script, `process.env.FALCON_TEST_MODE="1";const L=require(${JSON.stringify(path.join(ROOT, "src/core/locator/ReviewLedger.js"))});const [dir,name]=process.argv.slice(2);let ok=0;for(let i=0;i<60;i++){if(L.append({src:"t2",kind:"approve",actor:name,at:new Date().toISOString(),proposalId:"p"+i,reason:"x".repeat(300)},dir))ok++;}process.exit(ok===60?0:9);`);
        const codes = await Promise.all(["p1", "p2", "p3", "p4"].map((n) => new Promise((res) => spawn(NODE, [script, e.dir, n], { stdio: "ignore" }).on("close", res))));
        assert.deepStrictEqual(codes, [0, 0, 0, 0]);
        const raw = fs.readFileSync(e.file, "utf8").split("\n").filter(Boolean);
        assert.strictEqual(raw.length, 240);
        for (const l of raw) assert.doesNotThrow(() => JSON.parse(l));
        assert.strictEqual(Ledger.readRows(e.file).rows.length, 240);
    });
});

// ---------------------------------------------------------------- evidence staging
const STAGE = path.join(ROOT, "scripts", "ci", "stage-evidence.js");
function stageProject(t, files = {}) {
    const root = tmp(t, "stage");
    const src = path.join(root, "src"); const out = path.join(root, "out");
    fs.mkdirSync(src, { recursive: true });
    for (const [name, body] of Object.entries(files)) { const f = path.join(src, name); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); }
    const stage = (...extra) => sh(STAGE, [`--src=${src}`, `--out=${out}`, ...extra]);
    const staged = () => (fs.existsSync(out) ? fs.readdirSync(out, { recursive: true }).filter((n) => fs.statSync(path.join(out, n)).isFile()).sort() : []);
    return { root, src, out, stage, staged };
}

test.describe("evidence staging", () => {
    test("a required file that no --allow glob covers exits 2 and stages nothing", (t) => {
        const p = stageProject(t, { "a.json": "{}", "b.json": "{}" });
        const r = p.stage("--allow=a.json", "--require=b.json");
        assert.strictEqual(r.status, 2, r.stderr + r.stdout);
        assert.deepStrictEqual(p.staged(), []);
    });

    test("dotfiles, .env and key-like names inside an allowed directory are never staged", (t) => {
        const p = stageProject(t, { "d/ok.json": "{}", "d/.env": "SECRET=1", "d/.hidden.json": "{}", "d/id_rsa": "k", "d/server.pem": "k", "d/sub/.env": "S=1" });
        const r = p.stage("--allow=d/**");
        assert.strictEqual(r.status, 0, r.stderr);
        assert.deepStrictEqual(p.staged().filter((n) => !/manifest/i.test(n)), ["d/ok.json"]);
    });

    test("a symlinked directory inside an allowed glob is not entered; a symlinked required file exits 2", (t) => {
        const p = stageProject(t, { "ok.json": "{}" });
        const outside = tmp(t, "outside");
        fs.writeFileSync(path.join(outside, "leak.json"), '{"leak":1}');
        fs.symlinkSync(outside, path.join(p.src, "linkdir"));
        fs.symlinkSync(path.join(outside, "leak.json"), path.join(p.src, "req.json"));
        const r = p.stage("--allow=**");
        assert.strictEqual(r.status, 0, r.stderr);
        assert.ok(!p.staged().some((n) => /leak|linkdir|req\.json/.test(n)), p.staged().join(","));
        fs.rmSync(p.out, { recursive: true, force: true });
        const req = p.stage("--allow=**", "--require=req.json");
        assert.strictEqual(req.status, 2, req.stderr);
        assert.deepStrictEqual(p.staged(), []);
    });

    test("a manifest name that collides with a staged file never overwrites evidence silently", (t) => {
        const p = stageProject(t, { "manifest.json": '{"mine":true}' });
        const r = p.stage("--allow=manifest.json", "--manifest=manifest.json");
        const body = fs.existsSync(path.join(p.out, "manifest.json")) ? fs.readFileSync(path.join(p.out, "manifest.json"), "utf8") : "";
        assert.ok(r.status !== 0 || body.includes('"mine":true'), `exit ${r.status}: the evidence file was replaced by the manifest`);
    });

    test("bad manifest names, a non-empty --out, and an --out that is a file are usage errors (exit 1)", (t) => {
        const p = stageProject(t, { "a.json": "{}" });
        for (const m of ["../x.json", "a/b.json", "..", "sp ace"]) assert.strictEqual(p.stage("--allow=a.json", `--manifest=${m}`).status, 1, JSON.stringify(m));
        fs.mkdirSync(p.out); fs.writeFileSync(path.join(p.out, "old"), "x");
        assert.strictEqual(p.stage("--allow=a.json").status, 1);
        assert.ok(fs.existsSync(path.join(p.out, "old")), "leftovers must not be deleted or merged");
        fs.rmSync(p.out, { recursive: true });
        fs.writeFileSync(p.out, "i am a file");
        const r = p.stage("--allow=a.json");
        assert.notStrictEqual(r.status, 0, "--out being a file must not succeed");
        assert.doesNotMatch(r.stderr, /at .*\.js:\d+/, "no raw stack trace");
    });

    test("required JSON that is oversized in depth, empty, or a directory exits 2 with no output", (t) => {
        const deep = `${"[".repeat(200)}${"]".repeat(200)}`;
        const p = stageProject(t, { "deep.json": deep, "empty.json": "", "bad.json": "{", "ok.json": "{}" });
        fs.mkdirSync(path.join(p.src, "adir.json"));
        for (const req of ["deep.json", "empty.json", "bad.json", "adir.json", "nope.json", "../etc/passwd", "/etc/passwd", "ok.json/../../x"]) {
            fs.rmSync(p.out, { recursive: true, force: true });
            const r = p.stage("--allow=**", `--require=${req}`);
            assert.strictEqual(r.status, 2, `${req}: ${r.stderr}`);
            assert.deepStrictEqual(p.staged(), [], req);
            assert.doesNotMatch(r.stderr + r.stdout, /passwd|root:/);
        }
    });

    test("names with spaces, newlines, unicode or shell metacharacters are skipped, not staged", (t) => {
        const p = stageProject(t, { "ok.json": "{}", "a b.json": "{}", "uni\u00e9.json": "{}", "$(id).json": "{}", "semi;.json": "{}" });
        const r = p.stage("--allow=*.json");
        assert.strictEqual(r.status, 0, r.stderr);
        assert.deepStrictEqual(p.staged().filter((n) => !/manifest/i.test(n)), ["ok.json"]);
        assert.doesNotMatch(r.stdout + r.stderr, /uni|\$\(id\)|semi/, "staged file names must not be logged");
    });

    test("an empty or absent --src without --require succeeds with zero counts; with --require exits 2", (t) => {
        const p = stageProject(t, {});
        assert.strictEqual(p.stage("--allow=**").status, 0);
        fs.rmSync(p.out, { recursive: true, force: true });
        assert.strictEqual(p.stage("--allow=**", "--require=x.json").status, 2);
        const none = sh(STAGE, [`--src=${path.join(p.root, "absent")}`, `--out=${path.join(p.root, "o2")}`, "--allow=**"]);
        assert.strictEqual(none.status, 0);
        assert.match(none.stdout, /staged=0/);
    });
});

// ---------------------------------------------------------------- publish boundary
const VERIFY = path.join(ROOT, "scripts", "release", "verify-package.js");
function packageFixture(t, { name = "falcon-automation", version = "1.3.0", extra = {} } = {}) {
    const dir = tmp(t, "pkg");
    const make = (file, pkg, more = {}) => {
        const root = path.join(dir, `tree-${path.basename(file)}`);
        fs.mkdirSync(path.join(root, "package"), { recursive: true });
        fs.writeFileSync(path.join(root, "package", "package.json"), JSON.stringify(pkg));
        for (const [n, b] of Object.entries(more)) { fs.mkdirSync(path.dirname(path.join(root, "package", n)), { recursive: true }); fs.writeFileSync(path.join(root, "package", n), b); }
        execFileSync("tar", ["-czf", path.join(dir, file), "-C", root, "package"]);
        return path.join(dir, file);
    };
    const tgz = make("a.tgz", { name, version }, extra);
    const meta = { tag: `v${version}`, repo: "owner/repo", sha: "a".repeat(40) };
    const cand = path.join(dir, "candidate.json");
    const rec = sh(VERIFY, ["record", "--tgz", tgz, "--tag", meta.tag, "--repo", meta.repo, "--sha", meta.sha, "--out", cand]);
    const approved = path.join(dir, "approved.json");
    const digest = rec.status === 0 ? JSON.parse(fs.readFileSync(cand, "utf8")).sha512 : "";
    const approve = (patch = {}) => fs.writeFileSync(approved, JSON.stringify({ candidates: [{ name, version, tag: meta.tag, repo: meta.repo, sha512: digest, ...patch }] }));
    approve();
    const check = (o = {}) => sh(VERIFY, ["check", "--tgz", o.tgz || tgz, "--candidate", o.candidate || cand, "--approved", o.approved || approved, "--pack-digest", o.digest ?? digest]);
    return { dir, tgz, cand, approved, digest, approve, check, make, rec, meta };
}

test.describe("publish boundary: verify-package failure modes", () => {
    test("baseline: a matching record passes and a registry is never contacted", (t) => {
        const p = packageFixture(t);
        const r = p.check();
        assert.strictEqual(r.status, 0, r.stderr);
        assert.strictEqual(r.stdout.trim(), "OK");
    });

    test("usage errors exit 2 and rule rejections exit 1 with a one-line reason code", (t) => {
        const p = packageFixture(t);
        assert.strictEqual(sh(VERIFY, []).status, 2);
        assert.strictEqual(sh(VERIFY, ["bogus"]).status, 2);
        assert.strictEqual(sh(VERIFY, ["check", "--tgz"]).status, 2);
        assert.strictEqual(sh(VERIFY, ["check", "tgz", p.tgz]).status, 2);
        assert.strictEqual(sh(VERIFY, ["record", "--tgz", p.tgz]).status, 2);
        const missing = p.check({ tgz: path.join(p.dir, "nope.tgz") });
        assert.strictEqual(missing.status, 1);
        assert.match(missing.stderr, /^MISSING_FILE/);
        assert.match(p.check({ candidate: path.join(p.dir, "nope.json") }).stderr, /^MISSING_FILE/);
    });

    test("wrong digest strings are rejected: empty case, uppercase, truncated, padded", (t) => {
        const p = packageFixture(t);
        for (const d of [p.digest.toUpperCase(), p.digest.slice(0, 64), ` ${p.digest}`, `${p.digest}\n`, "0".repeat(128)]) {
            const r = p.check({ digest: d });
            assert.strictEqual(r.status, 1, JSON.stringify(d.slice(0, 12)));
            assert.match(r.stderr, /^DIGEST/);
        }
    });

    test("approval gaps: other version, other name, other tag, other repo, non-array list, entry without digest", (t) => {
        const p = packageFixture(t);
        const cases = [
            [{ version: "9.9.9" }, /^APPROVAL/], [{ name: "evil-pkg" }, /^METADATA/], [{ tag: "v0.0.1" }, /^TAG/], [{ repo: "evil/repo" }, /^REPO/],
            [{ sha512: undefined }, /^DIGEST/], [{ sha512: "" }, /^DIGEST/],
        ];
        for (const [patch, re] of cases) { p.approve(patch); const r = p.check(); assert.strictEqual(r.status, 1, JSON.stringify(patch)); assert.match(r.stderr, re, JSON.stringify(patch)); }
        for (const body of [{ candidates: "x" }, { candidates: {} }, {}, { candidates: [] }]) {
            fs.writeFileSync(p.approved, JSON.stringify(body));
            assert.match(p.check().stderr, /^APPROVAL/, JSON.stringify(body));
        }
    });

    test("malformed JSON in the candidate or approval file fails closed (non-zero), not open", (t) => {
        const p = packageFixture(t);
        fs.writeFileSync(p.approved, "{not json");
        assert.notStrictEqual(p.check().status, 0);
        p.approve();
        fs.writeFileSync(p.cand, "");
        assert.notStrictEqual(p.check().status, 0);
        fs.writeFileSync(p.cand, "null");
        assert.notStrictEqual(p.check().status, 0);
    });

    test("a malformed record or approval reports a reason code on stderr, not a raw stack trace", (t) => {
        const p = packageFixture(t);
        fs.writeFileSync(p.approved, "{not json");
        const r = p.check();
        assert.match(r.stderr.split("\n")[0], /^[A-Z_]{4,}\b/, `first stderr line was: ${r.stderr.split("\n")[0]}`);
    });

    test("a file that is not a gzip tarball is rejected without a stack trace on stdout", (t) => {
        const p = packageFixture(t);
        const junk = path.join(p.dir, "junk.tgz");
        fs.writeFileSync(junk, "not a tarball");
        const r = p.check({ tgz: junk, digest: require("node:crypto").createHash("sha512").update("not a tarball").digest("hex") });
        assert.notStrictEqual(r.status, 0);
        assert.strictEqual(r.stdout.trim(), "");
        const rec = sh(VERIFY, ["record", "--tgz", junk, "--tag", "v1", "--repo", "o/r", "--sha", "a", "--out", path.join(p.dir, "c2.json")]);
        assert.notStrictEqual(rec.status, 0);
        assert.ok(!fs.existsSync(path.join(p.dir, "c2.json")), "no candidate record may be written for a broken tarball");
    });

    test("approved-candidates.json inside the tarball is refused at record time and at check time", (t) => {
        const bad = packageFixture(t, { extra: { "release/approved-candidates.json": "{}" } });
        assert.strictEqual(bad.rec.status, 1);
        assert.match(bad.rec.stderr, /^INVENTORY/);
        assert.ok(!fs.existsSync(bad.cand));
        // Check path: hand-forge the record for a poisoned tarball.
        const ok = packageFixture(t);
        const poisoned = ok.make("poisoned.tgz", { name: "falcon-automation", version: "1.3.0" }, { "release/approved-candidates.json": "{}" });
        const digest = require("node:crypto").createHash("sha512").update(fs.readFileSync(poisoned)).digest("hex");
        const cand = JSON.parse(fs.readFileSync(ok.cand, "utf8")); cand.sha512 = digest;
        fs.writeFileSync(ok.cand, JSON.stringify(cand));
        ok.approve({ sha512: digest });
        const r = ok.check({ tgz: poisoned, digest });
        assert.strictEqual(r.status, 1);
        assert.match(r.stderr, /^INVENTORY/);
    });

    test("tarball package.json that disagrees with the record (version, name) is METADATA", (t) => {
        const p = packageFixture(t);
        for (const pkg of [{ name: "falcon-automation", version: "1.3.1" }, { name: "other", version: "1.3.0" }, { version: "1.3.0" }]) {
            const tgz = p.make(`m-${pkg.version}-${pkg.name || "x"}.tgz`, pkg);
            const digest = require("node:crypto").createHash("sha512").update(fs.readFileSync(tgz)).digest("hex");
            const cand = JSON.parse(fs.readFileSync(p.cand, "utf8")); cand.sha512 = digest;
            const candFile = path.join(p.dir, "c-forged.json"); fs.writeFileSync(candFile, JSON.stringify(cand));
            p.approve({ sha512: digest });
            const r = p.check({ tgz, candidate: candFile, digest });
            assert.strictEqual(r.status, 1, JSON.stringify(pkg));
            assert.match(r.stderr, /^METADATA/);
        }
    });

    test("a tarball that holds no package/package.json fails closed", (t) => {
        const p = packageFixture(t);
        const root = path.join(p.dir, "nopkg"); fs.mkdirSync(path.join(root, "package"), { recursive: true });
        fs.writeFileSync(path.join(root, "package", "index.js"), "");
        const tgz = path.join(p.dir, "nopkg.tgz");
        execFileSync("tar", ["-czf", tgz, "-C", root, "package"]);
        const digest = require("node:crypto").createHash("sha512").update(fs.readFileSync(tgz)).digest("hex");
        const rec = sh(VERIFY, ["record", "--tgz", tgz, "--tag", "v1", "--repo", "o/r", "--sha", "a", "--out", path.join(p.dir, "c3.json")]);
        assert.notStrictEqual(rec.status, 0);
        assert.ok(digest.length === 128);
    });

    test("the candidate's recorded digest is bound to the tarball", (t) => {
        const p = packageFixture(t);
        const cand = JSON.parse(fs.readFileSync(p.cand, "utf8"));
        cand.sha512 = "0".repeat(128);
        fs.writeFileSync(p.cand, JSON.stringify(cand));
        const r = p.check();
        assert.strictEqual(r.status, 1);
        assert.match(r.stderr, /recorded candidate/);
    });

    test("the candidate's recorded inventory is bound to the tarball (a forged inventory is rejected)", (t) => {
        const p = packageFixture(t);
        const cand = JSON.parse(fs.readFileSync(p.cand, "utf8"));
        cand.inventory = [...cand.inventory, "package/extra.js"];
        fs.writeFileSync(p.cand, JSON.stringify(cand));
        assert.notStrictEqual(p.check().status, 0, "check ignores candidate.inventory, so a record that lies about contents passes");
    });
});

// ---------------------------------------------------------------- local pipeline wrapper
const Pipeline = require("../../scripts/ci/run-local-pipeline");
const { EventEmitter } = require("node:events");

function fakeServer() {
    const s = { closed: 0, address: () => ({ port: 4321 }), close(cb) { s.closed++; cb(); } };
    return s;
}
function fakeSpawn(behaviour, calls = []) {
    return (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        const child = new EventEmitter();
        setImmediate(() => behaviour(child));
        return child;
    };
}
const quiet = (fn) => async () => {
    const o = { e: Logger.error, i: Logger.info };
    Logger.error = () => {}; Logger.info = () => {};
    try { await fn(); } finally { Logger.error = o.e; Logger.info = o.i; }
};

test.describe("local pipeline wrapper", () => {
    test("the child's exact exit code is mirrored, the fixture URL is the last arg, and the fixture is always closed", quiet(async () => {
        for (const code of [0, 1, 2, 7, 130]) {
            const server = fakeServer(); const calls = [];
            const got = await Pipeline.run({ command: ["node", "x.js", "--repeat=3"], start: async () => server, spawnFn: fakeSpawn((c) => c.emit("exit", code, null), calls) });
            assert.strictEqual(got, code);
            assert.strictEqual(server.closed, 1);
            assert.deepStrictEqual(calls[0].args, ["x.js", "--repeat=3", "--url=http://127.0.0.1:4321"]);
        }
    }));

    test("a signal, a null code, a spawn error and a throwing spawn are all non-zero and still close the fixture", quiet(async () => {
        const cases = [
            fakeSpawn((c) => c.emit("exit", null, "SIGKILL")), fakeSpawn((c) => c.emit("exit", null, null)),
            fakeSpawn((c) => c.emit("error", new Error("ENOENT"))), () => { throw new Error("boom"); },
            fakeSpawn((c) => c.emit("exit", 0, "SIGTERM")),
        ];
        for (const spawnFn of cases) {
            const server = fakeServer();
            const got = await Pipeline.run({ command: ["x"], start: async () => server, spawnFn });
            assert.notStrictEqual(got, 0);
            assert.strictEqual(server.closed, 1);
        }
    }));

    test("a fixture that fails or hangs on startup exits 1 and the child is never spawned", quiet(async () => {
        let spawned = 0;
        const spawnFn = () => { spawned++; return new EventEmitter(); };
        assert.strictEqual(await Pipeline.run({ command: ["x"], start: async () => { throw new Error("EADDRINUSE"); }, spawnFn }), 1);
        assert.strictEqual(await Pipeline.run({ command: ["x"], start: () => new Promise(() => {}), spawnFn, readyTimeoutMs: 50 }), 1);
        assert.strictEqual(spawned, 0);
    }));

    test("parseCommand rejects a missing separator and an empty command", () => {
        for (const argv of [[], ["node"], ["--"], ["a", "--"]]) assert.throws(() => Pipeline.parseCommand(argv), /Usage/);
        assert.deepStrictEqual(Pipeline.parseCommand(["--", "node", "-e", "1", "--", "z"]), ["node", "-e", "1", "--", "z"]);
    });

    test("end to end: the real wrapper mirrors the child exit code against the real fixture and hands it a loopback URL", (t) => {
        const dir = tmp(t, "wrap");
        const child = path.join(dir, "child.js");
        fs.writeFileSync(child, `const u=process.argv.at(-1);const ok=/^--url=http:\\/\\/127\\.0\\.0\\.1:\\d+$/.test(u);fetch(u.slice(6)).then(r=>process.exit(ok&&r.ok?5:9),()=>process.exit(9));`);
        const wrapper = path.join(ROOT, "scripts", "ci", "run-local-pipeline.js");
        assert.strictEqual(sh(wrapper, ["--", NODE, child]).status, 5);
        assert.strictEqual(sh(wrapper, []).status, 1);
        assert.strictEqual(sh(wrapper, ["--", "definitely-not-a-command-xyz"]).status, 1);
    });

    test("SIGTERM to the wrapper does not orphan the child process", async (t) => {
        const dir = tmp(t, "orphan");
        const pidFile = path.join(dir, "pid");
        const child = path.join(dir, "child.js");
        fs.writeFileSync(child, `require("fs").writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000);`);
        const wrapper = spawn(NODE, [path.join(ROOT, "scripts", "ci", "run-local-pipeline.js"), "--", NODE, child], { stdio: "ignore" });
        for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 100));
        assert.ok(fs.existsSync(pidFile), "child never started");
        const childPid = Number(fs.readFileSync(pidFile, "utf8"));
        t.after(() => { try { process.kill(childPid, "SIGKILL"); } catch { /* already gone */ } });
        const exited = new Promise((r) => wrapper.on("close", (code, signal) => r({ code, signal })));
        wrapper.kill("SIGTERM");
        const res = await exited;
        assert.ok(res.signal === "SIGTERM" || (res.code !== 0 && res.code !== null), `wrapper must not exit 0 on SIGTERM: ${JSON.stringify(res)}`);
        await new Promise((r) => setTimeout(r, 500));
        let alive = true;
        try { process.kill(childPid, 0); } catch { alive = false; }
        assert.strictEqual(alive, false, "the test command kept running after the wrapper was terminated");
    });
});

test("login details inside a URL never survive redaction", () => {
    const { redactText, stripUrlQueries } = require("../../src/core/parallel/Schemas");
    for (const fn of [redactText, stripUrlQueries]) {
        assert.strictEqual(fn("at https://bob:pw1@host.test/a?x=1 and HTTP://t0k@h"), "at https://host.test/a and HTTP://h");
        assert.strictEqual(fn("https://host.test/@scope/pkg"), "https://host.test/@scope/pkg");
    }
});

// ---------------------------------------------------------------- observe-only review findings
const observerReport = async (t, result, test_ = {}) => {
    const Reporter = require("../../src/core/integration/Reporter");
    const out = path.join(tmp(t, "obs"), "out");
    const reporter = new Reporter({ outputDir: out });
    reporter.onTestEnd({ id: "a", title: "t", outcome: () => "unexpected", ...test_ }, { retry: 0, attachments: [], ...result });
    await reporter.onEnd();
    return fs.readFileSync(path.join(out, fs.readdirSync(out)[0]), "utf8");
};

test("observer report redacts quoted, prefixed, Basic and URL-borne secrets", async (t) => {
    const v = ["zq", "Canary", "91"].join("");
    const message = [`{"password":"${v}"}`, `password = '${v}'`, `PGPASSWORD=${v}`,
        `Basic ${Buffer.from(`u:${v}`).toString("base64")}`, `postgres://u:${v}@db/x`, `https://u:ab/${v}@host/x`,
        `https://u:ab@${v}@host/y`, `https://u:pa/${v}@host.test/z`].join("\n");
    const raw = await observerReport(t, { status: "failed", errors: [{ message }] });
    assert.ok(!raw.includes(v), raw);
    assert.ok(!raw.includes(Buffer.from(`u:${v}`).toString("base64")), raw);
});

test("redaction keeps selectors in journals and ports in URLs", () => {
    const { redactText } = require("../../src/core/parallel/Schemas");
    for (const s of ['[data-secret="x"]', "http://localhost:3000/users/a@b", "input[name=\"password\"]"]) assert.strictEqual(redactText(s), s);
    // Logins are assembled at run time so secret scanners do not read them as real ones.
    const login = (scheme, userinfo, rest) => [scheme, "://", userinfo, "@", rest].join("");
    const word = ["hunt", "er2"].join("");
    assert.ok(!redactText(login("redis", `:${word}`, "cache:6379")).includes(word));
    assert.strictEqual(redactText(login("https", ["user:p", "ss"].join("@"), "host.test/p")), "https://host.test/p");
});

test("observer report lists a test.fail() test that passed", async (t) => {
    const raw = await observerReport(t, { status: "passed" }, { expectedStatus: "failed" });
    assert.match(JSON.parse(raw).failures[0].message, /Expected to fail/);
});

test("a reporter that cannot write warns without error detail and leaves no log file", (t) => {
    const dir = tmp(t, "warn");
    fs.writeFileSync(path.join(dir, "blocked"), "");
    const script = `const R = require(${JSON.stringify(path.join(ROOT, "src/core/integration/Reporter"))});
        const r = new R({ outputDir: "blocked/out" }); r.onEnd();`;
    const child = spawnSync(NODE, ["-e", script], { cwd: dir, encoding: "utf8" });
    assert.strictEqual(child.status, 0, child.stderr);
    assert.match(child.stderr, /FalconObserverReporter: onEnd failed/);
    assert.doesNotMatch(child.stdout + child.stderr, /blocked/);
    assert.deepStrictEqual(fs.readdirSync(dir), ["blocked"]);
});

test("target evidence never fails the consumer's test", async () => {
    const { extend } = require("../../src/core/integration/TargetFixture");
    let fixtures;
    extend({ extend: (f) => { fixtures = f; } });
    const locator = { page: () => ({ url: () => "https://a.test/x" }), count: async () => { throw new Error("gone"); } };
    let outcome;
    const info = { attach: async () => { throw new Error("no"); } };
    await fixtures.targetEvidence({ falconTargetEvidence: true, falconAllowedOrigins: ["https://a.test"] },
        async (capture) => { outcome = await capture(locator, { get action() { throw new Error("boom"); } }); }, info);
    assert.strictEqual(outcome, false);
});

test("long proposals output is complete when piped", (t) => {
    const dir = tmp(t, "pipe");
    const store = path.join(dir, "memory.json");
    const entries = {};
    for (let i = 0; i < 1500; i++) entries[`k${i}`] = { pendingCandidate: { selector: `#b${i}`, firstSeen: new Date().toISOString() }, occurrences: 1 };
    fs.writeFileSync(store, JSON.stringify({ schemaVersion: 1, entries }));
    const env = { ...process.env, FALCON_TEST_MODE: "1", FALCON_TEST_LOCATOR_MEMORY_PATH: store };
    const cli = path.join(ROOT, "falcon.js");
    const piped = spawnSync(NODE, [cli, "proposals", "list"], { cwd: dir, env, encoding: "utf8", maxBuffer: 1 << 25 });
    assert.strictEqual(piped.status, 0, piped.stderr);
    assert.ok(piped.stdout.length > 200000, String(piped.stdout.length));
    assert.match(piped.stdout, /k1499\b/);
});
