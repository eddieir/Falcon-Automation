#!/usr/bin/env node
"use strict";

/**
 * run-local-pipeline.js — runs a given command against Falcon's local HTTP
 * fixture (scripts/fixture/server.js) instead of a real external site, so
 * CI's required `--repeat=3` autonomous-pipeline step never depends on
 * public network traffic (e.g. saucedemo.com being reachable/stable).
 *
 * Usage: node scripts/ci/run-local-pipeline.js -- <command> [args...]
 *
 * The fixture is started on an ephemeral 127.0.0.1 port; its URL is
 * appended to <command>'s args as a trailing `--url=<url>` element. The
 * fixture is always closed again (finally), and the wrapper's own exit code
 * mirrors the child's real outcome: its exit code, or non-zero if the
 * fixture never started, the child could not be spawned, or the child was
 * killed by a signal. On a fixture startup failure the child is never
 * spawned at all, so no report it would have written can be mistaken for
 * this run's result.
 */

const { spawn } = require("child_process");
const Logger = require("../../utils/Logger");
const { start: startFixture } = require("../fixture/server");

const READY_DEADLINE_MS = 10000;

function parseCommand(argv) {
    const sep = argv.indexOf("--");
    if (sep === -1 || sep === argv.length - 1) {
        throw new Error("Usage: run-local-pipeline.js -- <command> [args...]");
    }
    return argv.slice(sep + 1);
}

function withDeadline(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * @param {object} options
 * @param {string[]} options.command - [cmd, ...args] to run, URL appended.
 * @param {Function} [options.start] - injectable fixture starter (tests).
 * @param {Function} [options.spawnFn] - injectable child_process.spawn (tests).
 * @param {number} [options.readyTimeoutMs]
 * @returns {Promise<number>} the exit code the caller should use.
 */
async function run({ command, start = startFixture, spawnFn = spawn, readyTimeoutMs = READY_DEADLINE_MS } = {}) {
    let server;
    try {
        server = await withDeadline(start({ port: 0 }), readyTimeoutMs, "fixture startup");
    } catch (error) {
        Logger.error(`❌ Local fixture failed to start: ${error.message}`);
        return 1;
    }

    try {
        const url = `http://127.0.0.1:${server.address().port}`;
        Logger.info(`Local fixture ready at ${url}`);

        const [cmd, ...args] = command;
        const exit = await new Promise((resolve, reject) => {
            const child = spawnFn(cmd, [...args, `--url=${url}`], { stdio: "inherit" });
            child.once("error", reject);
            child.once("exit", (code, signal) => resolve({ code, signal }));
        });

        if (exit.signal) {
            Logger.error(`❌ Child process terminated by signal ${exit.signal}`);
            return 1;
        }
        return exit.code === null ? 1 : exit.code;
    } catch (error) {
        Logger.error(`❌ Failed to run child process: ${error.message}`);
        return 1;
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

async function main() {
    let command;
    try {
        command = parseCommand(process.argv.slice(2));
    } catch (error) {
        Logger.error(`❌ ${error.message}`);
        process.exitCode = 1;
        return;
    }
    process.exitCode = await run({ command });
}

if (require.main === module) {
    main().catch((error) => {
        Logger.error(`❌ run-local-pipeline fatal: ${error.message}`);
        process.exitCode = 1;
    });
}

module.exports = { parseCommand, run };
