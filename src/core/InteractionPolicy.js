"use strict";

const Logger = require("../../utils/Logger");

/**
 * InteractionPolicy — decides which controls Falcon may click, type into or select.
 *
 * The default mode is "safe": Falcon follows same-origin links and presses
 * ordinary buttons, but skips anything that looks destructive or state-changing
 * (delete, remove, pay, purchase, submit, logout and similar), and never presses
 * a form submit button. Skipped controls are recorded and reported as skipped,
 * not hidden.
 *
 * Modes (--interaction=<mode> or FALCON_INTERACTION):
 *   safe          default; skips destructive-looking controls and form submits
 *   read-only     only follows same-origin http(s) links; presses no button, types and selects nothing
 *   allowlist     only controls matching an --allow-action pattern
 *   unrestricted  the previous behaviour: every control (explicit opt-in)
 *
 * --allow-action=<text> (repeatable, or FALCON_ALLOW_ACTIONS comma-separated)
 * allows a control whose label, selector or link contains <text> (case-insensitive)
 * even if it looks destructive. It cannot widen "read-only".
 *
 * This is a heuristic on visible names, not a security boundary. Test against
 * disposable data and a test account.
 */

const MODES = Object.freeze(["safe", "read-only", "allowlist", "unrestricted"]);

const DESTRUCTIVE = new RegExp(
    "\\b(" + [
        "delete", "remove", "destroy", "drop", "purge", "erase", "wipe",
        "cancel", "unsubscribe", "deactivate", "disable", "terminate", "close account", "revoke", "reset",
        "pay", "buy", "purchase", "checkout", "order", "refund", "withdraw", "transfer", "send",
        "confirm", "submit", "publish", "approve", "reject",
        "sign.?out", "log.?out", "logoff", "log.?off",
    ].join("|") + ")\\b",
    "i",
);

const normalise = (text) => String(text || "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_\-/.]+/g, " ")
    .slice(0, 400);

/** True when a human-readable label looks destructive or state-changing. */
function looksDestructive(...parts) {
    return DESTRUCTIVE.test(normalise(parts.filter(Boolean).join(" ")));
}

const policy = { mode: "safe", allow: [] };

/**
 * Read the policy from argv and the environment.
 * @returns {{ok:true, mode:string, allow:string[]}|{ok:false, message:string}}
 */
function resolve(args, env = process.env) {
    const flag = args.filter((a) => a.startsWith("--interaction="));
    if (flag.length > 1) return { ok: false, message: "--interaction supplied more than once." };
    const mode = flag.length ? flag[0].slice("--interaction=".length) : (env.FALCON_INTERACTION || "safe");
    if (!MODES.includes(mode)) return { ok: false, message: `--interaction must be one of ${MODES.join(", ")}.` };
    const allow = args.filter((a) => a.startsWith("--allow-action=")).map((a) => a.slice("--allow-action=".length));
    if (env.FALCON_ALLOW_ACTIONS) allow.push(...env.FALCON_ALLOW_ACTIONS.split(","));
    const cleaned = [...new Set(allow.map((a) => a.trim().toLowerCase()).filter(Boolean))];
    if (allow.some((a) => !a.trim())) return { ok: false, message: "--allow-action needs a non-empty value." };
    if (cleaned.length > 50 || cleaned.some((a) => a.length > 100)) return { ok: false, message: "Too many or too long --allow-action values." };
    if (mode === "allowlist" && cleaned.length === 0) return { ok: false, message: "--interaction=allowlist needs at least one --allow-action." };
    if (mode === "read-only" && cleaned.length > 0) return { ok: false, message: "--allow-action cannot widen --interaction=read-only." };
    return { ok: true, mode, allow: cleaned };
}

/** Install the policy for this process. */
function configure({ mode = "safe", allow = [] } = {}) {
    if (!MODES.includes(mode)) throw new Error(`Unknown interaction mode: ${mode}`);
    policy.mode = mode;
    policy.allow = allow.slice();
    if (mode === "unrestricted") Logger.warning("⚠️  --interaction=unrestricted: Falcon may click destructive-looking controls. Use a disposable environment.");
    return current();
}

const current = () => ({ mode: policy.mode, allow: policy.allow.slice() });

/**
 * Decide whether one control may be acted on.
 * @param {{kind?:"link"|"button"|"type"|"select", text?:string, href?:string|null, selector?:string|null, hint?:string, submit?:boolean}} control
 * @param {{mode?:string, allow?:string[], origin?:string|null, currentUrl?:string|null}} [override]
 * @returns {{allowed:boolean, reason:string|null}}
 */
function evaluate(control, override = {}) {
    const mode = override.mode || policy.mode;
    const allow = override.allow || policy.allow;
    if (mode === "unrestricted") return { allowed: true, reason: null };

    const kind = control.kind || (control.href ? "link" : "button");
    const labels = [control.text, control.href, control.selector, control.hint];
    const explicitlyAllowed = allow.length > 0 && allow.some((a) => labels.some((l) => String(l || "").toLowerCase().includes(a)));

    if (mode === "read-only") {
        if (kind !== "link") return { allowed: false, reason: `read-only: ${kind} interaction is not allowed` };
        if (looksDestructive(control.text, control.href)) return { allowed: false, reason: "read-only: link looks state-changing" };
        return { allowed: true, reason: null };
    }
    if (mode === "allowlist") {
        return explicitlyAllowed ? { allowed: true, reason: null } : { allowed: false, reason: "allowlist: not matched by any --allow-action" };
    }
    // safe
    if (explicitlyAllowed) return { allowed: true, reason: null };
    if (control.submit) return { allowed: false, reason: "safe: form submit buttons are not pressed by default" };
    if (looksDestructive(control.text, control.href, control.selector, control.hint)) {
        return { allowed: false, reason: "safe: label looks destructive or state-changing" };
    }
    return { allowed: true, reason: null };
}

module.exports = { MODES, DESTRUCTIVE, looksDestructive, resolve, configure, current, evaluate };
