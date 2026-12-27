"use strict";

// Shared guard: every scope file that needs a target URL must read it through
// here instead of a `process.env.X || "https://public-site"` fallback, so a
// missing/misconfigured env value fails fast instead of silently hitting the
// public internet in CI.
const ALLOWED_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

function requireLocal(name) {
    const value = process.env[name];
    if (!value) {
        throw new Error(`${name} must be set to a local URL (127.0.0.1/localhost/::1) — no public fallback is permitted. To run the suites locally: node scripts/ci/run-local-scenarios.js`);
    }
    let host;
    try {
        host = new URL(value).hostname;
    } catch {
        throw new Error(`${name}="${value}" is not a valid URL.`);
    }
    if (!ALLOWED_HOSTS.has(host)) {
        throw new Error(`${name}="${value}" must resolve to a local host (127.0.0.1/localhost/::1), got "${host}".`);
    }
    return value;
}

module.exports = { requireLocal, ALLOWED_HOSTS };
