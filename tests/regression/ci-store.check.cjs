"use strict";

/**
 * tests/regression/ci-store.check.cjs — proves the local CI-store fixture
 * (tests/fixtures/ci-store/server.js) actually fails the right assertion for
 * each injected fault (A6.2: wrong count, missing confirmation, wrong ID,
 * malformed schema, failed create), and that /__reset clears state between
 * cases (A6.3). Also proves requireLocal() rejects a missing/public value
 * before any network call — the "missing local config fails before any
 * public fallback" half of A6.2.
 *
 * Run directly: node --test tests/regression/ci-store.check.cjs
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { start } = require("../fixtures/ci-store/server");
const { requireLocal } = require("../fixtures/ci-store/requireLocal");
const { isLoopback } = require("../fixtures/ci-store/denyPublic");

function json(url, { method = "GET", body } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(url, { method }, (res) => {
            let data = "";
            res.on("data", (c) => { data += c; });
            res.on("end", () => {
                let parsed = null;
                try { parsed = data ? JSON.parse(data) : null; } catch { /* leave null */ }
                resolve({ status: res.statusCode, data: parsed });
            });
        });
        req.on("error", reject);
        if (body) req.write(JSON.stringify(body));
        req.end();
    });
}

async function withServer(fn) {
    const server = await start({ port: 0 });
    try {
        await fn(`http://127.0.0.1:${server.address().port}`);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

function setFault(url, type) {
    return json(`${url}/__fault`, { method: "POST", body: { type } });
}
function resetState(url) {
    return json(`${url}/__reset`, { method: "POST" });
}

test("wrong-count fault: /api/users and /api/posts return an empty array (fails a non-empty-array assertion)", async () => {
    await withServer(async (url) => {
        await setFault(url, "wrong-count");
        const users = await json(`${url}/api/users`);
        const posts = await json(`${url}/api/posts`);
        assert.deepEqual(users.data, []);
        assert.deepEqual(posts.data, []);
        assert.ok(!(Array.isArray(users.data) && users.data.length > 0), "wrong-count must fail a non-empty-array check");
    });
});

test("missing-confirmation fault: /checkout-complete.html omits .complete-header", async () => {
    await withServer(async (url) => {
        await setFault(url, "missing-confirmation");
        const res = await new Promise((resolve, reject) => {
            http.get(`${url}/checkout-complete.html`, (r) => {
                let body = "";
                r.on("data", (c) => { body += c; });
                r.on("end", () => resolve(body));
            }).on("error", reject);
        });
        assert.ok(!res.includes("complete-header"), "missing-confirmation must drop the confirmation header");
    });
});

test("wrong-id fault: /api/users/:id and /api/posts/:id return a record whose id does not match the request", async () => {
    await withServer(async (url) => {
        await setFault(url, "wrong-id");
        const user = await json(`${url}/api/users/1`);
        const post = await json(`${url}/api/posts/1`);
        assert.notEqual(user.data.id, 1);
        assert.notEqual(post.data.id, 1);
    });
});

test("malformed-schema fault: /api/users and /api/posts drop required fields", async () => {
    await withServer(async (url) => {
        await setFault(url, "malformed-schema");
        const users = await json(`${url}/api/users`);
        const posts = await json(`${url}/api/posts`);
        for (const u of users.data) {
            assert.ok(!("email" in u) || !("username" in u), "malformed-schema must drop a required user field");
        }
        for (const p of posts.data) {
            assert.ok(!("body" in p), "malformed-schema must drop a required post field");
        }
    });
});

test("failed-create fault: POST /api/posts does not return 201", async () => {
    await withServer(async (url) => {
        await setFault(url, "failed-create");
        const created = await json(`${url}/api/posts`, { method: "POST", body: { title: "x", body: "y" } });
        assert.notEqual(created.status, 201);
    });
});

test("no fault (default state): the same four API assertions all pass", async () => {
    await withServer(async (url) => {
        const users = await json(`${url}/api/users`);
        const posts = await json(`${url}/api/posts`);
        assert.ok(Array.isArray(users.data) && users.data.length > 0);
        assert.ok(Array.isArray(posts.data) && posts.data.length > 0);
        const single = await json(`${url}/api/users/${users.data[0].id}`);
        assert.equal(single.data.id, users.data[0].id);
        const created = await json(`${url}/api/posts`, { method: "POST", body: { title: "x", body: "y" } });
        assert.equal(created.status, 201);
    });
});

test("/__reset clears a fault and cart state set by a previous case", async () => {
    await withServer(async (url) => {
        await setFault(url, "wrong-count");
        await json(`${url}/cart/add`);
        await resetState(url);
        const state = await json(`${url}/__state`);
        assert.equal(state.data.fault, null);
        assert.equal(state.data.cartCount, 0);
        const users = await json(`${url}/api/users`);
        assert.ok(users.data.length > 0, "fault must not leak across a reset");
    });
});

test("requireLocal: missing env value fails before any public fallback", () => {
    delete process.env.FALCON_CI_STORE_TEST_VAR;
    assert.throws(() => requireLocal("FALCON_CI_STORE_TEST_VAR"), /must be set to a local URL/);
});

test("requireLocal: a public host is rejected, not silently used", () => {
    process.env.FALCON_CI_STORE_TEST_VAR = "https://example.com";
    try {
        assert.throws(() => requireLocal("FALCON_CI_STORE_TEST_VAR"), /must resolve to a local host/);
    } finally {
        delete process.env.FALCON_CI_STORE_TEST_VAR;
    }
});

test("denyPublic: isLoopback rejects a public host and accepts loopback hosts", () => {
    assert.equal(isLoopback("example.com"), false, "a public hostname must be rejected");
    assert.equal(isLoopback("93.184.216.34"), false, "a public IP must be rejected");
    assert.equal(isLoopback("127.0.0.1"), true);
    assert.equal(isLoopback("localhost"), true);
    assert.equal(isLoopback("::1"), true);
});

test("denyPublic preload: a public request fails and a loopback request succeeds in the same process", async () => {
    await withServer(async (url) => {
        // Spawned async (not execFileSync): the fixture server runs in this
        // same process's event loop, which a synchronous spawn would block,
        // starving the server of the very connection this test makes.
        const { spawn } = require("node:child_process");
        const denyPublicPath = require.resolve("../fixtures/ci-store/denyPublic");
        const script = `
            const http = require("http");
            function get(url) {
                return new Promise((resolve, reject) => {
                    http.get(url, (res) => { res.resume(); resolve(res.statusCode); })
                        .on("error", reject);
                });
            }
            (async () => {
                let publicFailed = false;
                try { await get("http://example.com/"); } catch { publicFailed = true; }
                const loopbackStatus = await get(${JSON.stringify(url)});
                console.log(JSON.stringify({ publicFailed, loopbackStatus }));
                process.exit(0); // keep-alive sockets would otherwise hold the event loop open
            })();
        `;
        const out = await new Promise((resolve, reject) => {
            const child = spawn(process.execPath, ["--require", denyPublicPath, "-e", script]);
            let stdout = "";
            child.stdout.on("data", (c) => { stdout += c; });
            child.once("error", reject);
            child.once("exit", () => resolve(stdout));
            setTimeout(() => { child.kill(); reject(new Error("timed out")); }, 5000).unref();
        });
        const result = JSON.parse(out.trim().split("\n").pop());
        assert.equal(result.publicFailed, true, "a public request must fail under denyPublic");
        assert.equal(result.loopbackStatus, 200, "a loopback request must still succeed under denyPublic");
    });
});

test("requireLocal: a 127.0.0.1/localhost/::1 URL is accepted", () => {
    process.env.FALCON_CI_STORE_TEST_VAR = "http://127.0.0.1:4000";
    try {
        assert.equal(requireLocal("FALCON_CI_STORE_TEST_VAR"), "http://127.0.0.1:4000");
    } finally {
        delete process.env.FALCON_CI_STORE_TEST_VAR;
    }
});

test("denyPublic blocks IP literals in every connect form and fake 127 hostnames", async () => {
    const preload = require.resolve("../fixtures/ci-store/denyPublic.js");
    const script = `const net=require("net");const {isLoopback}=require(${JSON.stringify(preload)});
if (isLoopback("127.evil.com")) process.exit(2);
let left=3;for (const s of [net.connect({host:"192.0.2.1",port:443}),net.connect(443,"192.0.2.1"),new net.Socket().connect(443,"192.0.2.1")])
s.on("error",(e)=>{if(!/denyPublic/.test(e.message))process.exit(3);if(!--left)process.exit(0)});
setTimeout(()=>process.exit(4),2000);`;
    const code = await new Promise((resolve) => require("node:child_process").spawn(process.execPath, ["-e", script]).on("exit", resolve));
    require("node:assert").strictEqual(code, 0);
});
