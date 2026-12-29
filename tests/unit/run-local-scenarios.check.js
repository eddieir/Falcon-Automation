"use strict";
// The scenario runner must pass on a failing step's exit code, stop there and always close the fixture.
const assert = require("assert");
const { EventEmitter } = require("events");
const { run } = require("../../scripts/ci/run-local-scenarios");
const { start } = require("../fixtures/ci-store/server");

(async () => {
    const steps = [{ label: "one", command: ["a"] }, { label: "two", command: ["b"] }];
    async function outcome(exits, startImpl) {
        const spawned = [];
        let server;
        const spawnFn = (cmd) => {
            spawned.push(cmd);
            const child = new EventEmitter();
            const [code, signal] = exits[cmd];
            process.nextTick(() => child.emit("exit", code, signal));
            return child;
        };
        const code = await run({ steps, spawnFn, start: startImpl || (async (o) => (server = await start(o))) });
        return { code, spawned, listening: server ? server.listening : false };
    }
    assert.deepStrictEqual(await outcome({ a: [0, null], b: [0, null] }), { code: 0, spawned: ["a", "b"], listening: false });
    assert.deepStrictEqual(await outcome({ a: [7, null], b: [0, null] }), { code: 7, spawned: ["a"], listening: false });
    assert.deepStrictEqual(await outcome({ a: [null, "SIGKILL"], b: [0, null] }), { code: 1, spawned: ["a"], listening: false });
    assert.deepStrictEqual(await outcome({}, async () => { throw new Error("EADDRINUSE"); }), { code: 1, spawned: [], listening: false });
    console.log("PASS exit codes, stop on failure, startup failure and teardown");
})().catch((error) => { console.error(error); process.exit(1); });
