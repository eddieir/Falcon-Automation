"use strict";

/**
 * tests/fixtures/ci-store/denyPublic.js — loaded via NODE_OPTIONS=--require
 * by scripts/ci/run-local-scenarios.js so every Node child it spawns (the
 * four scenario programs and the `playwright test` runner process itself)
 * fails fast if anything tries to reach the public internet instead of the
 * local ci-store fixture. Chromium has its own network stack, so its launch
 * is wrapped here too: test-only, never in the shipped BrowserManager.
 *
 * shortcut: only patches net.Socket#connect and dns.lookup (the paths
 * Node's http/https client and `playwright`'s own driver process use) —
 * a raw dgram/UDP socket or a native addon opening its own fd would not be
 * caught. Upgrade if a scenario needs UDP or a non-Node network client.
 */
const net = require("net");
const dns = require("dns");

function isLoopback(host) {
    if (host === undefined || host === null) return true; // no host = default (loopback)
    // 127/8 only counts for real IP literals, so "127.evil.com" is not loopback.
    return host === "localhost" || host === "::1" || (net.isIP(host) === 4 && host.startsWith("127."));
}

// connect() takes (options), (port, host), (path) or, from net.connect(), a
// pre-normalised [options, callback] array.
function targetHost(args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (typeof first === "object" && first !== null) return first.path ? undefined : first.host || first.hostname;
    return Number.isInteger(Number(first)) && typeof args[1] === "string" ? args[1] : undefined;
}

const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function denyPublicConnect(...args) {
    const host = targetHost(args);
    if (!isLoopback(host)) {
        const error = new Error(`denyPublic: blocked outbound connection to non-loopback host "${host}"`);
        process.nextTick(() => this.destroy(error));
        return this;
    }
    return originalConnect.apply(this, args);
};

const originalLookup = dns.lookup;
dns.lookup = function denyPublicLookup(hostname, ...rest) {
    if (!isLoopback(hostname)) {
        const callback = rest[rest.length - 1];
        const error = new Error(`denyPublic: blocked DNS lookup of non-loopback host "${hostname}"`);
        if (typeof callback === "function") {
            process.nextTick(() => callback(error));
            return undefined;
        }
        throw error;
    }
    return originalLookup.call(dns, hostname, ...rest);
};

// Same prototype serves BrowserManager and `playwright test` workers.
const { chromium } = require("playwright-core");
const browserType = Object.getPrototypeOf(chromium);
const originalLaunch = browserType.launch;
browserType.launch = function denyPublicLaunch(options = {}) {
    // Resolver rules miss IP literals; a dead proxy catches those too
    // (Chromium never proxies loopback).
    const deny = ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--proxy-server=127.0.0.1:9"];
    return originalLaunch.call(this, { ...options, args: [...(options.args || []), ...deny] });
};

module.exports = { isLoopback };
