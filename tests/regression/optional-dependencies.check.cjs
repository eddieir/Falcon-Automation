"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = path.join(__dirname, "..", "..");
const { optionalRequire } = require(path.join(root, "src/core/util/optionalRequire.js"));
const pkg = require(path.join(root, "package.json"));

const OPTIONAL = ["allure-playwright", "express", "express-rate-limit", "openai", "pg", "socket.io", "typescript"];

test("a missing optional package yields one install hint", () => {
    const load = () => { throw Object.assign(new Error("Cannot find module 'pg'"), { code: "MODULE_NOT_FOUND" }); };
    assert.throws(() => optionalRequire("pg", "Database testing", load), {
        code: "FALCON_OPTIONAL_DEPENDENCY_MISSING",
        message: 'Database testing needs the optional package "pg". Install it with: npm install pg',
    });
});

test("a different load failure is not disguised as a missing package", () => {
    const load = () => { throw Object.assign(new Error("Cannot find module 'pg-native'"), { code: "MODULE_NOT_FOUND" }); };
    assert.throws(() => optionalRequire("pg", "Database testing", load), /pg-native/);
});

test("playwright is a peer and the feature packages are optional", () => {
    assert.ok(pkg.peerDependencies.playwright, "playwright is a peer dependency");
    assert.equal(pkg.dependencies.playwright, undefined);
    for (const name of OPTIONAL) {
        assert.ok(pkg.optionalDependencies[name], `${name} is optional`);
        assert.equal(pkg.dependencies[name], undefined);
    }
});

test("core modules load with every optional package absent, and each feature says what to install", () => {
    const script = `
        const Module = require("module");
        const gone = ${JSON.stringify(OPTIONAL)};
        const real = Module._resolveFilename;
        Module._resolveFilename = function (request, ...rest) {
            if (gone.includes(request)) throw Object.assign(new Error("Cannot find module '" + request + "'"), { code: "MODULE_NOT_FOUND" });
            return real.call(this, request, ...rest);
        };
        require("./src/core/AIHealer/AIHealer.js");
        require("./src/core/Dashboard.js");
        const DBClient = require("./src/core/DBClient.js");
        const Import = require("./src/core/migrate/PlaywrightImport.js");
        process.env.DB_HOST = "localhost"; process.env.DB_USER = "u";
        try { new DBClient(); } catch (e) { process.stdout.write(e.code + "\\n"); }
        process.exit(typeof Import.importSpecs === "function" ? 0 : 1);
    `;
    const child = spawnSync(process.execPath, ["-e", script], { cwd: root, encoding: "utf8", timeout: 30000 });
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /FALCON_OPTIONAL_DEPENDENCY_MISSING/);
});

test("--help prints usage and exits 0 without starting a run", () => {
    const child = spawnSync(process.execPath, ["falcon.js", "--help"], { cwd: root, encoding: "utf8", timeout: 30000 });
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /^Usage: node falcon\.js/);
});

const loadConfig = (absent) => spawnSync(process.execPath, ["-e", `
    const Module = require("module");
    const real = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
        if (${absent} && request === "allure-playwright") throw Object.assign(new Error("Cannot find module 'allure-playwright'"), { code: "MODULE_NOT_FOUND" });
        return real.call(this, request, ...rest);
    };
    process.stdout.write(JSON.stringify(require("./playwright.config.js").reporter.map((r) => r[0])));
`], { cwd: root, encoding: "utf8", timeout: 30000 });

test("without allure-playwright the config says what to install and keeps the other reporters", () => {
    const child = loadConfig(true);
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), ["list", "json"]);
    assert.match(child.stderr, /Allure reporting needs the optional package "allure-playwright"\. Install it with: npm install allure-playwright/);
});

test("with allure-playwright installed the Allure reporter stays", () => {
    const child = loadConfig(false);
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), ["list", "json", "allure-playwright"]);
});
