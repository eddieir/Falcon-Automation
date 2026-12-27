"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { listChecks } = require("./run-all");

let failures = 0;
function test(name, fn) {
    try { fn(); console.log(`✅ ${name}`); } catch (e) { failures++; console.error(`❌ ${name}: ${e.stack || e}`); }
}

const runner = path.join(__dirname, "run-all.js");
// A "plain" run must behave as if FALCON_UNIT_REQUIRE_BROWSER were never
// set, even when this test process itself inherited it (e.g. from the CI
// step that sets it) -- so every plain spawn uses an env with it deleted,
// never process.env as-is.
function plainEnv() {
    const env = { ...process.env };
    delete env.FALCON_UNIT_REQUIRE_BROWSER;
    return env;
}
function fixtureDir(files) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-runall-"));
    for (const [n, body] of Object.entries(files)) fs.writeFileSync(path.join(d, n), body);
    // copy runner next to fixtures so __dirname points at them
    fs.copyFileSync(runner, path.join(d, "run-all.js"));
    return d;
}

test("every *.check.js on disk is picked up (none silently dropped)", () => {
    const onDisk = fs.readdirSync(__dirname).filter((f) => f.endsWith(".check.js")).sort();
    assert.deepStrictEqual(listChecks(__dirname), onDisk);
    assert.ok(onDisk.includes("run-all.check.js") && onDisk.includes("SchedulerBudget.check.js"));
});

test("package.json test:unit delegates to the runner", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "../../package.json"), "utf8"));
    assert.strictEqual(pkg.scripts["test:unit"], "node tests/unit/run-all.js");
});

test("a failing first file does not stop later ones; exit code is 1", () => {
    const d = fixtureDir({
        "a.check.js": "process.exit(3)",
        "b.check.js": "console.log('SKIP b-case: no reason needed')",
        "z.check.js": "console.log('z ran')",
    });
    try {
        const r = spawnSync(process.execPath, [path.join(d, "run-all.js")], { encoding: "utf8", env: plainEnv() });
        assert.strictEqual(r.status, 1);
        assert.match(r.stdout, /FAIL a\.check\.js \(exit 3\)/);
        assert.match(r.stdout, /PASS b\.check\.js/);
        assert.match(r.stdout, /PASS z\.check\.js/);
        assert.match(r.stdout, /1 skipped case/);
        assert.match(r.stdout, /Failed: a\.check\.js/);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("all-green set exits 0", () => {
    const d = fixtureDir({ "a.check.js": "" });
    try {
        const r = spawnSync(process.execPath, [path.join(d, "run-all.js")], { encoding: "utf8", env: plainEnv() });
        assert.strictEqual(r.status, 0);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("both SKIP forms (space and colon) count once each; embedded 'SKIP' text and CRLF do not confuse the count", () => {
    const d = fixtureDir({
        "a.check.js": "console.log('SKIP a-case: space form')",
        "b.check.js": "console.log('SKIP: colon form')\r\nconsole.log('not a skip: this SKIPpable line is embedded, not line-start')",
    });
    try {
        const r = spawnSync(process.execPath, [path.join(d, "run-all.js")], { encoding: "utf8", env: plainEnv() });
        assert.strictEqual(r.status, 0);
        assert.match(r.stdout, /2 skipped case/);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("optional (non-browser) skips never fail required mode", () => {
    const d = fixtureDir({ "a.check.js": "console.log('SKIP a-case: DB not configured')" });
    try {
        const r = spawnSync(process.execPath, [path.join(d, "run-all.js")], {
            encoding: "utf8", env: { ...process.env, FALCON_UNIT_REQUIRE_BROWSER: "1" },
        });
        assert.strictEqual(r.status, 0);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("a synthetic missing-browser skip exits 0 without FALCON_UNIT_REQUIRE_BROWSER, nonzero with it set", () => {
    const d = fixtureDir({ "a.check.js": "console.log('SKIP: [required-browser] Chromium unavailable here')" });
    try {
        const plain = spawnSync(process.execPath, [path.join(d, "run-all.js")], { encoding: "utf8", env: plainEnv() });
        assert.strictEqual(plain.status, 0, "missing browser is not required by default");
        const required = spawnSync(process.execPath, [path.join(d, "run-all.js")], {
            encoding: "utf8", env: { ...process.env, FALCON_UNIT_REQUIRE_BROWSER: "1" },
        });
        assert.notStrictEqual(required.status, 0, "missing browser must fail required mode");
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test("required mode: an early failing file cannot hide a later required-browser skip", () => {
    const d = fixtureDir({
        "a.check.js": "process.exit(3)",
        "z.check.js": "console.log('SKIP: [required-browser] Chromium unavailable here'); process.exit(0)",
    });
    try {
        const r = spawnSync(process.execPath, [path.join(d, "run-all.js")], {
            encoding: "utf8", env: { ...process.env, FALCON_UNIT_REQUIRE_BROWSER: "1" },
        });
        assert.strictEqual(r.status, 1);
        assert.match(r.stdout, /PASS z\.check\.js/);
        assert.match(r.stdout, /1 required-browser skip/);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
