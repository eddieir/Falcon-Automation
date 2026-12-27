#!/usr/bin/env node
"use strict";

/**
 * run-local-scenarios.js — starts the local CI "store" fixture
 * (tests/fixtures/ci-store/server.js) once, then runs the four scenario
 * programs (LoginTest, CheckoutTest, UserApiTest, ProductApiTest) and the
 * native Playwright suite (`npx playwright test`) against it in sequence, so
 * none of the required CI gate depends on a real public site.
 *
 * Mirrors scripts/ci/run-local-pipeline.js's start/finally/exit-code shape:
 * a fixture startup failure exits 1 before any child is spawned, the server
 * is always closed in a finally, and the first failing step's exit code is
 * returned immediately without running the rest.
 *
 * State is reset (POST /__reset) before each step so one scenario's cart
 * count or created post never leaks into the next.
 */

const { spawn } = require("child_process");
const path = require("path");
const Logger = require("../../utils/Logger");
const { start: startFixture } = require("../../tests/fixtures/ci-store/server");

const READY_DEADLINE_MS = 10000;

const STEPS = [
    { label: "Login test", command: ["node", "tests/ui/LoginTest.js"] },
    { label: "Checkout test", command: ["node", "tests/ui/CheckoutTest.js"] },
    { label: "User API test", command: ["node", "tests/api/UserApiTest.js"] },
    { label: "Product API test", command: ["node", "tests/api/ProductApiTest.js"] },
    { label: "Playwright native tests", command: ["npx", "playwright", "test"] },
];

function withDeadline(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function resetState(url) {
    return new Promise((resolve, reject) => {
        const req = require("http").request(`${url}/__reset`, { method: "POST" }, (res) => {
            res.resume();
            res.on("end", () => (res.statusCode === 200 ? resolve() : reject(new Error(`fixture reset returned ${res.statusCode}`))));
        });
        req.on("error", reject);
        req.end();
    });
}

/**
 * @param {object} options
 * @param {Function} [options.start] - injectable fixture starter (tests).
 * @param {Function} [options.spawnFn] - injectable child_process.spawn (tests).
 * @param {Array} [options.steps] - injectable step list (tests).
 * @param {number} [options.readyTimeoutMs]
 * @returns {Promise<number>} the exit code the caller should use.
 */
async function run({ start = startFixture, spawnFn = spawn, steps = STEPS, readyTimeoutMs = READY_DEADLINE_MS } = {}) {
    let server;
    try {
        server = await withDeadline(start({ port: 0 }), readyTimeoutMs, "ci-store fixture startup");
    } catch (error) {
        Logger.error(`❌ Local CI-store fixture failed to start: ${error.message}`);
        return 1;
    }

    try {
        const url = `http://127.0.0.1:${server.address().port}`;
        Logger.info(`Local CI-store fixture ready at ${url}`);

        // Preload denyPublic.js in every child (the 4 scenario programs and
        // `playwright test`, whose own workers inherit NODE_OPTIONS) so a
        // stray non-loopback request fails fast instead of reaching the
        // public internet. Appended, not replaced, in case NODE_OPTIONS is
        // already set.
        const denyPublicRequire = `--require "${path.join(__dirname, "..", "..", "tests", "fixtures", "ci-store", "denyPublic.js")}"`;
        const env = {
            ...process.env,
            STORE_URL: url,
            BASE_URL: url,
            API_BASE_URL: `${url}/api`,
            NODE_OPTIONS: process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ${denyPublicRequire}` : denyPublicRequire,
        };

        for (const step of steps) {
            await resetState(url);
            Logger.info(`▶ ${step.label}`);
            const [cmd, ...args] = step.command;
            const exit = await new Promise((resolve, reject) => {
                const child = spawnFn(cmd, args, { stdio: "inherit", env });
                child.once("error", reject);
                child.once("exit", (code, signal) => resolve({ code, signal }));
            });
            if (exit.signal) {
                Logger.error(`❌ ${step.label} terminated by signal ${exit.signal}`);
                return 1;
            }
            if (exit.code !== 0) {
                Logger.error(`❌ ${step.label} failed with exit code ${exit.code}`);
                return exit.code === null ? 1 : exit.code;
            }
        }
        return 0;
    } catch (error) {
        Logger.error(`❌ run-local-scenarios failed: ${error.message}`);
        return 1;
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

async function main() {
    process.exitCode = await run();
}

if (require.main === module) {
    main().catch((error) => {
        Logger.error(`❌ run-local-scenarios fatal: ${error.message}`);
        process.exitCode = 1;
    });
}

module.exports = { run, STEPS };
