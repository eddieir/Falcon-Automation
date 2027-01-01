"use strict";
// A throwaway project for the strict-checkout proof: a git repo with an approved
// contract, a saved plan and the operator's expectation, run through the real CLI
// against the ci-store fixture.

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const crypto = require("node:crypto");

const Contract = require("../../../src/core/outcome/Contract");
const { createServer } = require("../ci-store/server");
const StrictTrust = require("../../../src/core/outcome/StrictTrust");

const FALCON = path.join(__dirname, "..", "..", "..", "falcon.js");
const prov = { source: "spec", ref: "strict:checkout" };

/** The operator's key pair: the public half sits outside the project being judged. */
function operatorKey(cleanup) {
    const keys = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-key-"));
    cleanup(() => fs.rmSync(keys, { recursive: true, force: true }));
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const publicFile = path.join(keys, "approval.pub.pem");
    fs.writeFileSync(publicFile, publicKey.export({ type: "spki", format: "pem" }));
    const sign = (file) => fs.writeFileSync(`${file}.sig`, crypto.sign(null, Buffer.concat([StrictTrust.CONTEXT, fs.readFileSync(file)]), privateKey).toString("base64"));
    return { publicFile, privateKey, sign };
}

let server, base;
async function startStore() {
    server = createServer();
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
}
function stopStore() { server.closeAllConnections(); server.close(); }

function run(args, cwd, { killAfter, env = {}, falconPath } = {}) {
    // Test-only: lets packed-proof.check.cjs point this fixture at an installed
    // tarball's falcon.js instead of the checkout's own, to judge the real CLI.
    // Never exposed as an env var or production override — a direct function
    // parameter only, and the caller must realpath-check it before passing it in.
    const bin = falconPath || FALCON;
    // Installed-tarball proof: the real CLI only needs a small allowlist, not the whole test process's env.
    const ALLOWLIST = ["PATH", "HOME", "TMPDIR", "PLAYWRIGHT_BROWSERS_PATH", "NODE_OPTIONS", "FALCON_SYSTEM_CHROME"];
    const baseEnv = falconPath
        ? Object.fromEntries(ALLOWLIST.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]))
        : { ...process.env };
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [bin, ...args], { cwd, env: { ...baseEnv, CI: "1", GITHUB_STEP_SUMMARY: "", FALCON_RUN_HISTORY: "off", OPENAI_API_KEY: "", ...env } });
        let out = "";
        const take = (d) => {
            out += d;
            if (killAfter && out.includes(killAfter)) child.kill("SIGKILL");
        };
        child.stdout.on("data", take);
        child.stderr.on("data", take);
        child.on("close", (code, signal) => { if (process.env.DBG && code === 2) console.error(out); resolve({ code, signal, out }); });
    });
}

const backend = (id, check, pointer, expected) => ({
    id, required: true, check, locator: "backend:state", expected, provenance: prov,
    source: { kind: "http-json", url: `${base}/api/order`, pointer },
});

const DEFAULT_ASSERTIONS = () => [
    { id: "shown-total", required: true, check: "valueEquals", locator: "#total", expected: "4200", provenance: prov },
    backend("stored-cents", "backendEquals", "/order/amountCents", 4200),
    backend("buyer", "backendEquals", "/order/buyer", "buyer-A"),
    backend("item-count", "backendCountEquals", "/order/items", 1),
    backend("no-payment", "backendCountEquals", "/payments", 0),
];

/** A git repo holding an approved contract, its plan and the operator's expectation. */
async function project(cleanup, { assertions = DEFAULT_ASSERTIONS(), approve = true, falconPath } = {}) {
    await fetch(`${base}/__reset`, { method: "POST" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-strict-"));
    cleanup(() => fs.rmSync(dir, { recursive: true, force: true }));
    const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "base");

    const contract = { schemaVersion: 1, journeyId: "checkout", requirementId: "CHECKOUT-1", revision: 1, assertions };
    fs.writeFileSync(path.join(dir, "contract.json"), JSON.stringify(contract));
    const store = `--store-root=${path.join(dir, "store")}`;
    const digest = Contract.digestOf(contract);
    if (approve) {
        for (const args of [[`--contract-propose=contract.json`], [`--contract-approve=contract.json`, `--confirm-digest=${digest}`]]) {
            const r = await run([...args, store], dir, { falconPath });
            assert.strictEqual(r.code, 0, r.out);
        }
    }
    fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify({
        format: "falcon-test-plan", version: 1, url: `${base}/checkout-proof.html`, journey: true,
        scenarios: [{ action: "click", locator: "#ping", description: "Open" }, { action: "verify", description: "Verify" }],
        contract: "contract.json", journeyId: "checkout",
    }));
    const expectation = {
        project: "shop", environment: "local", expiresAt: new Date(Date.now() + 3600000).toISOString(), commit: git("rev-parse", "HEAD"),
        journeys: [{
            journeyId: "checkout", role: "buyer-A", contract: digest, proposalRevision: 1,
            assertions: assertions.map((a) => ({ id: a.id, mandatory: a.required, expected: a.expected })),
        }],
        forbiddenEffects: assertions.some((a) => a.id === "no-payment") ? [{ id: "no-payment" }] : [],
    };
    git("add", "contract.json", "plan.json");
    git("commit", "-q", "-m", "plan and contract");
    expectation.commit = git("rev-parse", "HEAD");
    const key = operatorKey(cleanup);
    const expectFile = path.join(dir, "expect.json");
    const write = (patch = {}) => {
        fs.writeFileSync(expectFile, JSON.stringify({ ...expectation, ...patch }));
        key.sign(expectFile);
    };
    write();
    const reportFile = path.join(dir, "reports", "test-report.json");
    return {
        dir, base, write, reportFile, expected: expectation, key, git,
        strict: (extra = [], opts = {}) => run(["--plan=plan.json", "--require-verified", "--expectation=expect.json", "--no-dashboard", store, ...extra], dir, { ...opts, falconPath, env: { [StrictTrust.KEY_ENV]: key.publicFile, ...opts.env } }),
        legacy: () => run(["--plan=plan.json", "--no-dashboard", store], dir, { falconPath }),
        report: () => JSON.parse(fs.readFileSync(reportFile, "utf8")),
        /** A different plan is only judged once it is committed and signed for. */
        commitPlan: (patch) => {
            const file = path.join(dir, "plan.json");
            fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...patch }));
            git("commit", "-q", "-am", "plan");
            expectation.commit = git("rev-parse", "HEAD");
            write();
        },
        fault: (type) => fetch(`${base}/__fault`, { method: "POST", body: JSON.stringify({ type }) }),
    };
}

module.exports = { project, run, operatorKey, startStore, stopStore };
