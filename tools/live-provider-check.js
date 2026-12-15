"use strict";

function safeCode(c) {
    return typeof c === "string" && /^[A-Z0-9_]{1,40}$/.test(c) ? c : "UNKNOWN";
}

/**
 * tools/live-provider-check.js - opt-in live provider check (issue #116).
 *
 * Runs only when FALCON_LIVE_PROVIDER_CHECK=1 AND a provider's key variable
 * is set (FALCON_LIVE_OPENAI_KEY / FALCON_LIVE_ANTHROPIC_KEY /
 * FALCON_LIVE_GEMINI_KEY). Providers are built through ProviderContext and
 * LlmProviderRegistry. Never part of default CI. A SKIPPED provider is never
 * reported as PASSED. Exit 0 = no FAILED; non-zero = at least one FAILED.
 * An all-SKIPPED run exits 0 and proves nothing about live behaviour.
 */

const PROVIDERS = Object.freeze([
    { id: "openai", keyVar: "FALCON_LIVE_OPENAI_KEY" },
    { id: "anthropic", keyVar: "FALCON_LIVE_ANTHROPIC_KEY" },
    { id: "gemini", keyVar: "FALCON_LIVE_GEMINI_KEY" },
]);

function defaultCreateProvider(providerId, apiKey) {
    const ProviderContext = require("../src/core/llm/ProviderContext");
    const Registry = require("../src/core/llm/LlmProviderRegistry");
    const map = {
        FALCON_LLM_PROVIDER: providerId,
        FALCON_LLM_API_KEY: apiKey,
        FALCON_LLM_TIMEOUT_MS: "8000",
        FALCON_LLM_MAX_ATTEMPTS: "1",
        FALCON_LLM_RUN_BUDGET: "2",
        FALCON_LLM_CONCURRENCY: "1",
    };
    const resolved = ProviderContext.resolve({ get: (k) => (k in map ? map[k] : null), env: {} });
    if (!resolved.ok) return { ok: false, errorCode: resolved.errorCode || "CONFIG_INVALID" };
    return { ok: true, provider: Registry.resolve(resolved.context) };
}

/**
 * @param {Object} [opts]
 * @param {Object} [opts.env] environment (default process.env)
 * @param {Function} [opts.createProvider] (id, key) => {ok, provider|errorCode}
 * @returns {Promise<{results:Array<{provider:string,status:string,detail:string}>, exitCode:number, lines:string[]}>}
 */
async function runChecks(opts = {}) {
    const env = opts.env || process.env;
    const create = opts.createProvider || defaultCreateProvider;
    const optedIn = env.FALCON_LIVE_PROVIDER_CHECK === "1";
    const results = [];
    for (const { id, keyVar } of PROVIDERS) {
        const key = env[keyVar];
        if (!optedIn) {
            results.push({ provider: id, status: "SKIPPED", detail: "FALCON_LIVE_PROVIDER_CHECK is not 1" });
            continue;
        }
        if (!key) {
            results.push({ provider: id, status: "SKIPPED", detail: `${keyVar} not set` });
            continue;
        }
        try {
            const made = create(id, key);
            if (!made.ok) {
                results.push({ provider: id, status: "FAILED", detail: `config ${safeCode(made.errorCode)}` });
                continue;
            }
            const out = await made.provider.complete({ prompt: "Reply with the single word: ok", maxOutputTokens: 8, temperature: 0 });
            if (out && out.ok === true) {
                results.push({ provider: id, status: "PASSED", detail: `latencyMs=${out.latencyMs}` });
            } else {
                results.push({ provider: id, status: "FAILED", detail: `errorCode=${safeCode(out && out.errorCode)}` });
            }
            if (typeof made.provider.close === "function") await made.provider.close();
        } catch (_e) {
            // Error text is deliberately dropped: it could echo credentials.
            results.push({ provider: id, status: "FAILED", detail: "unexpected exception" });
        }
    }
    const lines = results.map((r) => `${r.status} ${r.provider}: ${r.detail}`);
    const count = (s) => results.filter((r) => r.status === s).length;
    lines.push(`SUMMARY passed=${count("PASSED")} failed=${count("FAILED")} skipped=${count("SKIPPED")}`);
    return { results, exitCode: count("FAILED") > 0 ? 1 : 0, lines };
}

if (require.main === module) {
    const Logger = require("../utils/Logger");
    runChecks().then(async ({ lines, results, exitCode }) => {
        for (const l of lines) (l.startsWith("FAILED") ? Logger.error : Logger.info).call(Logger, l);
        if (results.every((r) => r.status === "SKIPPED")) Logger.warning("All providers SKIPPED: no live evidence produced.");
        if (typeof Logger.flush === "function") await Logger.flush();
        process.exitCode = exitCode;
    }).catch(() => { process.exitCode = 1; });
}

module.exports = { runChecks, PROVIDERS };
