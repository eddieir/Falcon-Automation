"use strict";
// A throwaway project for the strict-checkout proof: a git repo with an approved
// contract, a saved plan and the operator's expectation, run through the real CLI
// against the ci-store fixture.

const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");

const Contract = require("../../../src/core/outcome/Contract");
const { createServer } = require("../ci-store/server");

const FALCON = path.join(__dirname, "..", "..", "..", "falcon.js");
const prov = { source: "spec", ref: "strict:checkout" };

let server, base;
async function startStore() {
    server = createServer();
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
}
function stopStore() { server.closeAllConnections(); server.close(); }

function run(args, cwd, { killAfter, env = {} } = {}) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [FALCON, ...args], { cwd, env: { ...process.env, CI: "1", FALCON_RUN_HISTORY: "off", OPENAI_API_KEY: "", ...env } });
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
async function project(cleanup, { assertions = DEFAULT_ASSERTIONS(), approve = true } = {}) {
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
            const r = await run([...args, store], dir);
            assert.strictEqual(r.code, 0, r.out);
        }
    }
    fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify({
        format: "falcon-test-plan", version: 1, url: `${base}/checkout-proof.html`, journey: true,
        scenarios: [{ action: "click", locator: "#ping", description: "Open" }, { action: "verify", description: "Verify" }],
        contract: "contract.json", journeyId: "checkout",
    }));
    const expectation = {
        project: "shop", environment: "local", commit: git("rev-parse", "HEAD"),
        journeys: [{
            journeyId: "checkout", role: "buyer-A", contract: digest, proposalRevision: 1,
            assertions: assertions.map((a) => ({ id: a.id, mandatory: a.required, expected: a.expected })),
        }],
        forbiddenEffects: assertions.some((a) => a.id === "no-payment") ? [{ id: "no-payment" }] : [],
    };
    const write = (patch = {}) => fs.writeFileSync(path.join(dir, "expect.json"), JSON.stringify({ ...expectation, ...patch }));
    write();
    const reportFile = path.join(dir, "reports", "test-report.json");
    return {
        dir, base, write, reportFile, expected: expectation,
        strict: (extra = [], opts) => run(["--plan=plan.json", "--require-verified", "--expectation=expect.json", "--no-dashboard", store, ...extra], dir, opts),
        legacy: () => run(["--plan=plan.json", "--no-dashboard", store], dir),
        report: () => JSON.parse(fs.readFileSync(reportFile, "utf8")),
        fault: (type) => fetch(`${base}/__fault`, { method: "POST", body: JSON.stringify({ type }) }),
    };
}

module.exports = { project, run, startStore, stopStore };
