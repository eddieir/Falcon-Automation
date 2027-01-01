"use strict";
// D1: a real consumer-owned TypeScript suite, run with and without the reporter.
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");
// Assembled at run time so secret scanners do not read the planted value as a real one.
const CANARY = ["S3NT", "1NEL"].join("");

const SPEC = `import { test, expect } from "@playwright/test";
test("healthy password=${CANARY}", async ({ page }) => {
  await page.setContent("<button>Go</button>");
  await expect(page.locator("button")).toHaveText("Go");
});
test("locator failure", async ({ page }) => {
  await page.setContent("<p>nothing to click</p>");
  await page.locator("#missing").click({ timeout: 500 });
});
`;

function project() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-observer-run-"));
    // FALCON_OBSERVER_CONSUMER: a real install of the packed tarball, for the peer matrix.
    if (process.env.FALCON_OBSERVER_CONSUMER) {
        fs.symlinkSync(path.join(process.env.FALCON_OBSERVER_CONSUMER, "node_modules"), path.join(dir, "node_modules"));
    } else {
        fs.mkdirSync(path.join(dir, "node_modules", "@playwright"), { recursive: true });
        for (const name of ["@playwright/test", "playwright", "playwright-core"]) {
            fs.symlinkSync(path.join(root, "node_modules", name), path.join(dir, "node_modules", name));
        }
        fs.symlinkSync(root, path.join(dir, "node_modules", "falcon-automation"));
    }
    fs.writeFileSync(path.join(dir, "suite.spec.ts"), SPEC);
    return dir;
}

function run(dir, withReporter) {
    const reporters = [["json", { outputFile: "native.json" }]];
    if (withReporter) reporters.push(["falcon-automation/reporter"]);
    fs.writeFileSync(path.join(dir, "playwright.config.js"),
        `module.exports = { testDir: ".", retries: 1, workers: 1, reporter: ${JSON.stringify(reporters)} };\n`);
    const child = spawnSync(process.execPath, [path.join(dir, "node_modules/playwright/cli.js"), "test"],
        { cwd: dir, encoding: "utf8", timeout: 120000 });
    const native = JSON.parse(fs.readFileSync(path.join(dir, "native.json"), "utf8"));
    const specs = native.suites.flatMap((s) => s.specs).map((s) => ({
        id: s.id, title: s.title,
        results: s.tests.flatMap((t) => t.results.map((r) => [r.status, r.retry])),
    }));
    const { expected, unexpected, flaky, skipped } = native.stats;
    return { status: child.status, specs, stats: { expected, unexpected, flaky, skipped } };
}

const observerDir = (dir) => path.join(dir, ".falcon", "observer");

test("reporter on and off give the same native result, and a minimal diagnostic", () => {
    const dir = project();
    try {
        const off = run(dir, false);
        assert.ok(!fs.existsSync(observerDir(dir)), "no diagnostic without the reporter");
        const on = run(dir, true);
        assert.equal(off.status, 1);
        assert.deepEqual(on, off);

        const files = fs.readdirSync(observerDir(dir));
        assert.equal(files.length, 1);
        const raw = fs.readFileSync(path.join(observerDir(dir), files[0]), "utf8");
        const report = JSON.parse(raw);
        assert.equal(report.schema, "falcon.observer/1");
        assert.equal(report.failures.length, 2, "one record per attempt");
        assert.equal(report.failures[0].domContext, "unavailable");
        assert.match(report.failures[0].message, /#missing/);
        assert.ok(!raw.includes(CANARY));
        assert.ok(!fs.readFileSync(path.join(dir, "suite.spec.ts"), "utf8").includes("falcon"), "suite untouched");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("playwrightVersion matches the real runner's own FullConfig.version, not Falcon's resolved copy", () => {
    const dir = project();
    try {
        const on = run(dir, true);
        assert.equal(on.status, 1);
        const nativeRaw = fs.readFileSync(path.join(dir, "native.json"), "utf8");
        const native = JSON.parse(nativeRaw);
        const [file] = fs.readdirSync(observerDir(dir));
        const report = JSON.parse(fs.readFileSync(path.join(observerDir(dir), file), "utf8"));
        // native.json's config.version is Playwright's own report of the runner it ran under
        // (the same `playwright/cli.js` the test above drives, which can silently be a
        // different copy than Falcon's own resolved `playwright` package).
        assert.equal(report.playwrightVersion, native.config.version);
        assert.notEqual(report.playwrightVersion, "unknown");
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test("an unwritable destination cannot turn the failure green", () => {
    const dir = project();
    try {
        // A file where the directory should be: fails for root too, unlike a mode change.
        fs.writeFileSync(path.join(dir, ".falcon"), "");
        const on = run(dir, true);
        assert.equal(on.status, 1);
        assert.equal(on.stats.unexpected, 1);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

const ORIGIN = "https://evidence.invalid";
const EVIDENCE_SPEC = `const { test: base } = require("@playwright/test");
const { extend } = require("falcon-automation/fixture");
const test = extend(base);
test.use({ falconTargetEvidence: true, falconAllowedOrigins: ["${ORIGIN}"] });
for (const [tag, timeout] of [["button", false], ["input", true]]) {
  test("fails on " + tag, async ({ page, targetEvidence }) => {
    if (timeout) test.setTimeout(3000);
    await page.route("${ORIGIN}/**", (r) => r.fulfill({ contentType: "text/html",
      body: '<button>Go</button><input value="${CANARY}">' }));
    await page.goto("${ORIGIN}/page");
    await targetEvidence(page.locator(tag));
    await page.locator("#missing").click({ timeout: timeout ? 0 : 500 });
  });
}
`;

test("two workers, one timing out, keep their own evidence", () => {
    const dir = project();
    try {
        fs.rmSync(path.join(dir, "suite.spec.ts"));
        fs.writeFileSync(path.join(dir, "evidence.spec.js"), EVIDENCE_SPEC);
        fs.writeFileSync(path.join(dir, "playwright.config.js"), `module.exports = { testDir: ".", workers: 2, fullyParallel: true,
  reporter: [["falcon-automation/reporter", { allowedOrigins: ["${ORIGIN}"] }]] };\n`);
        const child = spawnSync(process.execPath, [path.join(dir, "node_modules/playwright/cli.js"), "test"],
            { cwd: dir, encoding: "utf8", timeout: 120000 });
        assert.equal(child.status, 1, child.stdout);
        const [file] = fs.readdirSync(observerDir(dir));
        const raw = fs.readFileSync(path.join(observerDir(dir), file), "utf8");
        const tags = Object.fromEntries(JSON.parse(raw).failures.map((f) => [f.title, f.evidence.map((e) => e.tag)]));
        assert.deepEqual(tags, { "fails on button": ["button"], "fails on input": ["input"] });
        assert.ok(!raw.includes(CANARY));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

const APPROVED_SPEC = `const fs = require("node:fs");
const { test: base } = require("@playwright/test");
const { extend } = require("falcon-automation/fixture");
const test = extend(base);
test.use({ falconTargetEvidence: true, falconAllowedOrigins: ["${ORIGIN}"] });
for (const name of ["approved", "refused", "stale", "unrecorded"]) {
  test(name, async ({ page, targetEvidence }) => {
    page.on("console", (m) => fs.appendFileSync("ledger.txt", name + ":" + m.text() + "\\n"));
    await page.route("${ORIGIN}/**", (r) => r.fulfill({ contentType: "text/html",
      body: '<button id="new" onclick="console.log(\\'clicked-new\\')">Go</button>' }));
    await page.goto("${ORIGIN}/page");
    await page.evaluate(() => console.log("loaded"));
    try { await page.locator("#old-" + name).click({ timeout: 500 }); }
    catch (e) { await targetEvidence(page.locator("#old-" + name), { action: "click", selector: "#old-" + name }); throw e; }
  });
}
`;

test("recorded repairs are shown, never replayed, and no store changes", () => {
    const { serialiseIdentity } = require("../../src/core/locator/LocatorIdentity");
    const dir = project();
    try {
        fs.rmSync(path.join(dir, "suite.spec.ts"));
        fs.writeFileSync(path.join(dir, "approved.spec.js"), APPROVED_SPEC);
        const entry = (name, extra) => {
            const identity = { schemaVersion: 1, applicationId: ORIGIN, origin: ORIGIN, pathname: "/page", action: "click", originalSelector: "#old-" + name };
            return [serialiseIdentity(identity), { identity, trust: "trusted", approvedAlternative: null, pendingCandidate: null, ...extra }];
        };
        const memory = path.join(dir, "memory.json");
        fs.writeFileSync(memory, JSON.stringify({ schemaVersion: 1, salt: "x", entries: Object.fromEntries([
            entry("approved", { approvedAlternative: { selector: "#new" } }),
            entry("refused", { trust: "revoked" }),
            entry("stale", { trust: "unproven", pendingCandidate: { selector: "#new", firstSeen: "2020-01-01T00:00:00.000Z" } }),
        ]) }));
        const before = fs.readFileSync(memory, "utf8");
        const ledger = (withReporter) => {
            fs.rmSync(path.join(dir, "ledger.txt"), { force: true });
            fs.writeFileSync(path.join(dir, "playwright.config.js"), `module.exports = { testDir: ".", workers: 2, fullyParallel: true,
  reporter: ${withReporter ? `[["falcon-automation/reporter", { allowedOrigins: ["${ORIGIN}"], memoryPath: ${JSON.stringify(memory)} }]]` : '"line"'} };\n`);
            const child = spawnSync(process.execPath, [path.join(dir, "node_modules/playwright/cli.js"), "test"],
                { cwd: dir, encoding: "utf8", timeout: 120000 });
            assert.equal(child.status, 1, child.stdout);
            return fs.readFileSync(path.join(dir, "ledger.txt"), "utf8").trim().split("\n").sort();
        };
        const off = ledger(false);
        const on = ledger(true);
        assert.deepEqual(on, off);
        assert.ok(!on.join().includes("clicked-new"));
        assert.equal(fs.readFileSync(memory, "utf8"), before);
        assert.deepEqual(fs.readdirSync(dir).filter((f) => f === "data"), []);

        const [file] = fs.readdirSync(observerDir(dir));
        const { failures } = JSON.parse(fs.readFileSync(path.join(observerDir(dir), file), "utf8"));
        const states = Object.fromEntries(failures.map((f) => [f.title, [f.proposal.state, f.proposal.proposedSelector]]));
        assert.deepEqual(states, { approved: ["approved", "#new"], refused: ["refused", null], stale: ["stale", null], unrecorded: ["none", null] });
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
