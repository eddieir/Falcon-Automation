"use strict";

const assert = require("assert");
const { runChecks } = require("../../tools/live-provider-check");

const SECRET = "sk-SECRET-VALUE-0123456789abcdef";
const mk = (complete) => () => ({ ok: true, provider: { complete, close: async () => {} } });

(async () => {
    let calls = 0;
    const counting = mk(async () => { calls++; return { ok: true, latencyMs: 1 }; });

    // not opted in: all SKIPPED, no provider call, exit 0, no PASSED
    let r = await runChecks({ env: { FALCON_LIVE_OPENAI_KEY: SECRET }, createProvider: counting });
    assert.strictEqual(calls, 0);
    assert.ok(r.results.every((x) => x.status === "SKIPPED"));
    assert.strictEqual(r.exitCode, 0);
    assert.ok(!r.lines.join("\n").includes("PASSED openai"));

    // opted in but no keys: SKIPPED
    r = await runChecks({ env: { FALCON_LIVE_PROVIDER_CHECK: "1" }, createProvider: counting });
    assert.strictEqual(calls, 0);
    assert.ok(r.results.every((x) => x.status === "SKIPPED"));

    // mixed: pass, fail (error result), skip; key never printed; non-zero exit
    const create = (id) => id === "openai"
        ? mk(async () => ({ ok: true, latencyMs: 3 }))()
        : mk(async () => ({ ok: false, errorCode: "AUTH_FAILED", detail: SECRET }))();
    r = await runChecks({ env: { FALCON_LIVE_PROVIDER_CHECK: "1", FALCON_LIVE_OPENAI_KEY: SECRET, FALCON_LIVE_ANTHROPIC_KEY: SECRET }, createProvider: create });
    const by = Object.fromEntries(r.results.map((x) => [x.provider, x.status]));
    assert.deepStrictEqual(by, { openai: "PASSED", anthropic: "FAILED", gemini: "SKIPPED" });
    assert.strictEqual(r.exitCode, 1);
    assert.ok(!JSON.stringify(r).includes(SECRET), "key must never appear in report");

    // thrown exception containing the key: FAILED, key not echoed
    r = await runChecks({ env: { FALCON_LIVE_PROVIDER_CHECK: "1", FALCON_LIVE_GEMINI_KEY: SECRET }, createProvider: () => { throw new Error(`boom ${SECRET}`); } });
    assert.strictEqual(r.results.find((x) => x.provider === "gemini").status, "FAILED");
    assert.strictEqual(r.exitCode, 1);
    assert.ok(!JSON.stringify(r).includes(SECRET));

    process.stdout.write("ok - LiveProviderCheck\n");
})().catch((e) => { process.stderr.write(`${e.stack}\n`); process.exit(1); });
