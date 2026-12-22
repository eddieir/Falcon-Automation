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
        const r = spawnSync(process.execPath, [path.join(d, "run-all.js")], { encoding: "utf8" });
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
        const r = spawnSync(process.execPath, [path.join(d, "run-all.js")], { encoding: "utf8" });
        assert.strictEqual(r.status, 0);
    } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
