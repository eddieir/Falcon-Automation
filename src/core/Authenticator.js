"use strict";

const fs = require("fs");
const path = require("path");
const Logger = require("../../utils/Logger");

/**
 * Authenticator — log in to the application under test before crawling or healing.
 *
 * Two mechanisms, both opt-in (nothing changes unless an --auth-* flag or a
 * FALCON_AUTH_* variable is present):
 *
 *   1. Form login: username and password are read from environment variables
 *      (never from argv, never hardcoded). The login page must be on the same
 *      origin as the entry URL, so credentials cannot be sent to another host,
 *      and plain http is refused unless the host is loopback.
 *   2. Saved Playwright storageState: a JSON file written by a previous login
 *      (see --auth-save-state) or by `playwright codegen --save-storage`.
 *
 * Every failure is an AuthError with a stable code. Messages never contain a
 * username, password, cookie or token value.
 */

const MAX_STATE_BYTES = 1024 * 1024;
const STEP_TIMEOUT_MS = 15000;

const DEFAULTS = Object.freeze({
    usernameEnv: "FALCON_AUTH_USERNAME",
    passwordEnv: "FALCON_AUTH_PASSWORD",
    usernameSelector: 'input[name="username"], input[name="email"], input[type="email"], #username, #email',
    passwordSelector: 'input[type="password"]',
    submitSelector: 'button[type="submit"], input[type="submit"]',
});

// Flags that would carry a secret value on the command line are never accepted.
const SECRET_FLAGS = ["--auth-username", "--auth-password", "--auth-token", "--auth-cookie"];

const VALUE_FLAGS = {
    "auth-login-url": "loginUrl",
    "auth-storage-state": "storageStatePath",
    "auth-save-state": "saveStatePath",
    "auth-username-env": "usernameEnv",
    "auth-password-env": "passwordEnv",
    "auth-username-selector": "usernameSelector",
    "auth-password-selector": "passwordSelector",
    "auth-submit-selector": "submitSelector",
    "auth-success-url": "successUrl",
    "auth-success-selector": "successSelector",
    "auth-timeout-ms": "timeoutMs",
};

const ENV_NAMES = {
    FALCON_AUTH_LOGIN_URL: "loginUrl",
    FALCON_AUTH_STORAGE_STATE: "storageStatePath",
    FALCON_AUTH_SAVE_STATE: "saveStatePath",
    FALCON_AUTH_SUCCESS_URL: "successUrl",
    FALCON_AUTH_SUCCESS_SELECTOR: "successSelector",
};

class AuthError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "AuthError";
        this.code = code;
    }
}

const isLoopback = (hostname) => hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname.endsWith(".localhost");

/**
 * Resolve the auth configuration from argv and the environment.
 * @returns {{ok:true, config:(object|null)}|{ok:false, code:string, message:string}}
 */
function resolve(args, env = process.env) {
    for (const flag of SECRET_FLAGS) {
        if (args.includes(flag) || args.some((a) => a.startsWith(`${flag}=`))) {
            return { ok: false, code: "AUTH_SECRET_ON_ARGV", message: `${flag} is not accepted: pass credentials through environment variables.` };
        }
    }
    const config = {};
    for (const [envName, key] of Object.entries(ENV_NAMES)) {
        if (env[envName]) config[key] = env[envName];
    }
    for (const [flag, key] of Object.entries(VALUE_FLAGS)) {
        const prefix = `--${flag}=`;
        const hits = args.filter((a) => a.startsWith(prefix));
        if (hits.length > 1) return { ok: false, code: "AUTH_DUPLICATE_FLAG", message: `--${flag} supplied more than once.` };
        if (hits.length === 1) {
            const value = hits[0].slice(prefix.length);
            if (!value) return { ok: false, code: "AUTH_EMPTY_FLAG", message: `--${flag} needs a value.` };
            config[key] = value;
        }
    }
    if (!config.loginUrl && !config.storageStatePath) {
        if (config.saveStatePath || config.successUrl || config.successSelector) {
            return { ok: false, code: "AUTH_INCOMPLETE", message: "Auth options need --auth-login-url or --auth-storage-state." };
        }
        return { ok: true, config: null };
    }
    if (config.saveStatePath && !config.loginUrl) {
        return { ok: false, code: "AUTH_INCOMPLETE", message: "--auth-save-state needs --auth-login-url (nothing to save otherwise)." };
    }
    if (config.timeoutMs !== undefined) {
        const n = Number(config.timeoutMs);
        if (!Number.isInteger(n) || n < 500 || n > 60000) {
            return { ok: false, code: "AUTH_BAD_TIMEOUT", message: "--auth-timeout-ms must be an integer from 500 to 60000." };
        }
        config.timeoutMs = n;
    }
    const merged = {
        usernameEnv: DEFAULTS.usernameEnv,
        passwordEnv: DEFAULTS.passwordEnv,
        usernameSelector: DEFAULTS.usernameSelector,
        passwordSelector: DEFAULTS.passwordSelector,
        submitSelector: DEFAULTS.submitSelector,
        ...config,
    };
    for (const key of ["usernameEnv", "passwordEnv"]) {
        if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(merged[key])) {
            return { ok: false, code: "AUTH_BAD_ENV_NAME", message: `${key} must be an environment variable name.` };
        }
    }
    return { ok: true, config: merged };
}

/** Validate that the login target is safe for credentials relative to the entry URL. */
function checkOrigins(config, entryUrl) {
    if (!config.loginUrl) return;
    let login;
    let entry;
    try {
        login = new URL(config.loginUrl);
        entry = new URL(entryUrl);
    } catch {
        throw new AuthError("AUTH_BAD_URL", "The login URL or entry URL is not a valid URL.");
    }
    if (login.protocol !== "https:" && !(login.protocol === "http:" && isLoopback(login.hostname))) {
        throw new AuthError("AUTH_INSECURE_LOGIN_URL", "Form login needs https (plain http is allowed only on loopback hosts).");
    }
    if (login.origin !== entry.origin) {
        throw new AuthError("AUTH_CROSS_ORIGIN", "The login URL must be on the same origin as the entry URL.");
    }
    if (login.username || login.password) {
        throw new AuthError("AUTH_URL_CREDENTIALS", "Credentials must not be embedded in the login URL.");
    }
    if (config.successUrl) {
        let ok = false;
        try { ok = new URL(config.successUrl, login.origin).origin === login.origin; } catch { /* ok stays false */ }
        if (!ok) throw new AuthError("AUTH_CROSS_ORIGIN", "The success URL must be on the same origin as the login URL.");
    }
}

/**
 * Read and validate a saved storageState file. Returns the parsed object so
 * the browser context is created from exactly what was validated.
 */
function readStorageState(file) {
    let stat;
    try {
        stat = fs.lstatSync(file);
    } catch {
        throw new AuthError("AUTH_STATE_MISSING", "The storageState file does not exist or is unreadable.");
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new AuthError("AUTH_STATE_UNSAFE", "The storageState path must be a regular file, not a link or directory.");
    }
    if (stat.size > MAX_STATE_BYTES) {
        throw new AuthError("AUTH_STATE_TOO_LARGE", "The storageState file is larger than 1 MiB.");
    }
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
        Logger.warning("⚠️  The storageState file is readable by other users; restrict it with chmod 600.");
    }
    let parsed;
    try {
        parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
        throw new AuthError("AUTH_STATE_INVALID", "The storageState file is not valid JSON.");
    }
    const isObj = parsed && typeof parsed === "object" && !Array.isArray(parsed);
    const keysOk = isObj && Object.keys(parsed).every((k) => k === "cookies" || k === "origins");
    const shapeOk = keysOk && (parsed.cookies === undefined || Array.isArray(parsed.cookies))
        && (parsed.origins === undefined || Array.isArray(parsed.origins));
    if (!shapeOk) {
        throw new AuthError("AUTH_STATE_INVALID", "The storageState file must be a Playwright state with only cookies and origins.");
    }
    return { cookies: parsed.cookies || [], origins: parsed.origins || [] };
}

/** Context options for the configured storageState, or undefined. */
function contextOptions(config) {
    if (!config || !config.storageStatePath) return undefined;
    return { storageState: readStorageState(config.storageStatePath) };
}

/** Form login in a fresh page of the (already created) context. */
async function login(context, config, env, entryUrl) {
    checkOrigins(config, entryUrl);
    const username = env[config.usernameEnv];
    const password = env[config.passwordEnv];
    if (!username || !password) {
        throw new AuthError("AUTH_CREDENTIALS_MISSING", `Set ${config.usernameEnv} and ${config.passwordEnv} in the environment for form login.`);
    }
    const stepTimeout = config.timeoutMs || STEP_TIMEOUT_MS;
    const page = await context.newPage();
    try {
        await page.goto(config.loginUrl, { waitUntil: "domcontentloaded", timeout: stepTimeout });
        const loginPath = new URL(page.url()).pathname;
        try {
            await page.locator(config.usernameSelector).first().fill(username, { timeout: stepTimeout });
            await page.locator(config.passwordSelector).first().fill(password, { timeout: stepTimeout });
            await page.locator(config.submitSelector).first().click({ timeout: stepTimeout });
        } catch {
            throw new AuthError("AUTH_FORM_NOT_FOUND", "The login form fields or submit button were not found with the configured selectors.");
        }
        try {
            if (config.successSelector) {
                await page.locator(config.successSelector).first().waitFor({ state: "visible", timeout: stepTimeout });
            } else if (config.successUrl) {
                await page.waitForURL((u) => u.href.includes(config.successUrl) || u.pathname === new URL(config.successUrl, config.loginUrl).pathname, { timeout: stepTimeout });
            } else {
                await page.waitForURL((u) => u.pathname !== loginPath, { timeout: stepTimeout });
            }
        } catch {
            throw new AuthError("AUTH_LOGIN_FAILED", "Login did not reach the expected signed-in state (check the credentials and --auth-success-* options).");
        }
        if (!config.successSelector && !config.successUrl) {
            const stillAskingForPassword = await page.locator(config.passwordSelector).first().isVisible().catch(() => false);
            if (stillAskingForPassword) throw new AuthError("AUTH_LOGIN_FAILED", "The login form is still showing after submit.");
        }
    } finally {
        await page.close().catch(() => {});
    }
}

/** Persist the signed-in state with owner-only permissions, never through a link. */
async function saveState(context, file) {
    const state = await context.storageState();
    const target = path.resolve(file);
    try {
        if (fs.lstatSync(target).isSymbolicLink()) throw new AuthError("AUTH_STATE_UNSAFE", "Refusing to write the storageState through a link.");
    } catch (error) {
        if (error instanceof AuthError) throw error;
    }
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(tmp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    await fs.promises.rename(tmp, target);
}

/**
 * Run the configured authentication on a context. Returns a secret-free summary.
 */
async function authenticate(context, config, env, entryUrl) {
    if (!config) return { mode: "none" };
    let mode = "storage-state";
    if (config.loginUrl) {
        await login(context, config, env, entryUrl);
        mode = config.storageStatePath ? "storage-state+form" : "form";
        if (config.saveStatePath) await saveState(context, config.saveStatePath);
    }
    return { mode, savedState: Boolean(config.saveStatePath && config.loginUrl) };
}

module.exports = { AuthError, resolve, contextOptions, readStorageState, checkOrigins, authenticate, login, saveState, DEFAULTS };
