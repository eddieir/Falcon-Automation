"use strict";

/**
 * The exact set of steps, locators and values the migration plan may hold, shared by the importer
 * (what it may produce) and the exporter (what it is willing to write as code). A plan edited by hand
 * gets the same checks as one the importer wrote.
 *
 * Values: a JS string, a finite non-negative integer, or a regular expression `{ pattern, flags }`.
 * A locator is `{ method, args, chain? }`; `chain` holds further locator calls made on the result.
 */

const LOCATOR_METHODS = ["locator", "getByRole", "getByTestId", "getByText", "getByLabel", "getByPlaceholder"];
const MAX_CHAIN = 4;

// Spec letters: s string, n non-negative integer, b boolean, r regular expression, sr string or regular expression.
const FIRST_ARG = { locator: "s", getByRole: "s", getByTestId: "sr", getByText: "sr", getByLabel: "sr", getByPlaceholder: "sr" };
const OPTIONS = {
  locator: { hasText: "sr", hasNotText: "sr" },
  getByRole: { name: "sr", exact: "b", checked: "b", disabled: "b", expanded: "b", includeHidden: "b", pressed: "b", selected: "b", level: "n" },
  getByTestId: {},
  getByText: { exact: "b" },
  getByLabel: { exact: "b" },
  getByPlaceholder: { exact: "b" },
};
const ACTIONS = { click: [], dblclick: [], hover: [], check: [], uncheck: [], clear: [], fill: ["s"], selectOption: ["s"], press: ["s"] };
const CHECKS = {
  toBeVisible: { target: "locator", args: [] },
  toBeHidden: { target: "locator", args: [] },
  toBeEnabled: { target: "locator", args: [] },
  toBeDisabled: { target: "locator", args: [] },
  toBeChecked: { target: "locator", args: [] },
  toHaveText: { target: "locator", args: ["sr"] },
  toContainText: { target: "locator", args: ["sr"] },
  toHaveValue: { target: "locator", args: ["sr"] },
  toHaveAttribute: { target: "locator", args: ["s", "sr"] },
  toHaveCount: { target: "locator", args: ["n"] },
  toHaveURL: { target: "page", args: ["sr"] },
  toHaveTitle: { target: "page", args: ["sr"] },
};
const MAX_TIMEOUT_MS = 600000;

/** A regular expression literal body that is safe to write between slashes and compiles. */
function regexLiteralOk(pattern, flags) {
  if (typeof pattern !== "string" || typeof flags !== "string" || pattern.length === 0 || pattern.length > 500) return false;
  if (!/^[dgimsuy]*$/.test(flags) || new Set(flags).size !== flags.length) return false;
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\n" || c === "\r" || c === "\u2028" || c === "\u2029") return false;
    if (c === "\\") { if (i + 1 >= pattern.length || /[\n\r\u2028\u2029]/.test(pattern[i + 1])) return false; i++; continue; }
    if (c === "[") inClass = true;
    else if (c === "]") inClass = false;
    else if (c === "/") return false; // never an unescaped slash, in or out of a class: keeps the emitted literal unambiguous
  }
  if (inClass) return false;
  try { new RegExp(pattern, flags); } catch { return false; }
  return true;
}

const isRegex = (v) => !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).sort().join() === "flags,pattern" && regexLiteralOk(v.pattern, v.flags);
const isCount = (v) => Number.isInteger(v) && v >= 0 && v <= 1e9;

function valueOk(v, spec) {
  switch (spec) {
    case "s": return typeof v === "string";
    case "n": return isCount(v);
    case "b": return typeof v === "boolean";
    case "r": return isRegex(v);
    case "sr": return typeof v === "string" || isRegex(v);
    default: return false;
  }
}

function locatorCallOk(call) {
  if (!call || !Object.hasOwn(OPTIONS, call.method) || !Array.isArray(call.args) || call.args.length < 1 || call.args.length > 2) return false;
  const first = call.args[0];
  if (!first) return false;
  const spec = FIRST_ARG[call.method];
  if (first.type === "string") { if (typeof first.value !== "string") return false; }
  else if (first.type === "regex") { if (spec !== "sr" || !isRegex({ pattern: first.pattern, flags: first.flags })) return false; }
  else return false;
  if (call.args.length === 1) return true;
  const o = call.args[1];
  const allowed = OPTIONS[call.method];
  if (!o || o.type !== "object" || !o.value || typeof o.value !== "object" || Array.isArray(o.value)) return false;
  const keys = Object.keys(o.value);
  return keys.length > 0 && keys.every((k) => Object.hasOwn(allowed, k) && valueOk(o.value[k], allowed[k]));
}

function locatorOk(l) {
  if (!l || !locatorCallOk(l)) return false;
  if (l.chain === undefined) return true;
  return Array.isArray(l.chain) && l.chain.length >= 1 && l.chain.length <= MAX_CHAIN && l.chain.every(locatorCallOk);
}

function argsOk(args, specs) {
  return Array.isArray(args) && args.length === specs.length && args.every((v, i) => valueOk(v, specs[i]));
}

/** The exact shape the exporter is willing to write. */
function stepShapeOk(step) {
  if (step?.kind === "goto") return typeof step.url === "string";
  if (step?.kind === "action") return Object.hasOwn(ACTIONS, step.action) && locatorOk(step.locator) && argsOk(step.args, ACTIONS[step.action]);
  if (step?.kind === "expect") {
    if (!Object.hasOwn(CHECKS, step.check)) return false;
    const c = CHECKS[step.check];
    if (c.target === "page") { if (step.target !== "page" || step.locator !== undefined) return false; }
    else if (step.target !== undefined || !locatorOk(step.locator)) return false;
    if (!argsOk(step.args, c.args)) return false;
    if (step.negate !== undefined && typeof step.negate !== "boolean") return false;
    if (step.options !== undefined) {
      const o = step.options;
      if (!o || typeof o !== "object" || Array.isArray(o) || Object.keys(o).join() !== "timeout") return false;
      if (!Number.isInteger(o.timeout) || o.timeout < 0 || o.timeout > MAX_TIMEOUT_MS) return false;
    }
    return true;
  }
  return false;
}

const COLOR_SCHEMES = ["light", "dark", "no-preference"];
const MAX_VIEWPORT = 10000;

/** Options a test file may set with test.use(): a fixed few, each with a value it can only have one way. */
function useOk(use) {
  if (use === undefined) return true;
  if (!use || typeof use !== "object" || Array.isArray(use)) return false;
  const keys = Object.keys(use);
  if (keys.length === 0) return false;
  return keys.every((k) => {
    const v = use[k];
    switch (k) {
      case "storageState": return v === "empty";
      case "viewport": return !!v && typeof v === "object" && Object.keys(v).sort().join() === "height,width" && [v.width, v.height].every((n) => Number.isInteger(n) && n >= 1 && n <= MAX_VIEWPORT);
      case "locale": return typeof v === "string" && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(v) && v.length <= 35;
      case "timezoneId": return typeof v === "string" && /^[A-Za-z][A-Za-z0-9_+\-]*(\/[A-Za-z0-9_+\-]+){0,2}$/.test(v) && v.length <= 64;
      case "colorScheme": return COLOR_SCHEMES.includes(v);
      default: return false;
    }
  });
}

function emitUse(use) {
  const parts = Object.keys(use).sort().map((k) => {
    const v = use[k];
    if (k === "storageState") return "storageState: { cookies: [], origins: [] }";
    if (k === "viewport") return `viewport: { height: ${v.height}, width: ${v.width} }`;
    return `${k}: ${JSON.stringify(v)}`;
  });
  return `test.use({ ${parts.join(", ")} });`;
}

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** A value as source text. Strings and numbers go through JSON.stringify; a regex only after regexLiteralOk. */
function emitValue(v) {
  if (isRegex(v)) return `/${v.pattern}/${v.flags}`;
  return JSON.stringify(v);
}

function emitObject(obj) {
  const parts = Object.keys(obj).sort().map((k) => `${IDENTIFIER_RE.test(k) ? k : JSON.stringify(k)}: ${emitValue(obj[k])}`);
  return `{ ${parts.join(", ")} }`;
}

function emitCall(call) {
  const argsText = call.args
    .map((a) => (a.type === "object" ? emitObject(a.value) : a.type === "regex" ? emitValue({ pattern: a.pattern, flags: a.flags }) : JSON.stringify(a.value)))
    .join(", ");
  return `${call.method}(${argsText})`;
}

function emitLocator(locator) {
  return ["page." + emitCall(locator), ...(locator.chain || []).map(emitCall)].join(".");
}

module.exports = {
  LOCATOR_METHODS, FIRST_ARG, OPTIONS, ACTIONS, CHECKS, MAX_CHAIN, MAX_TIMEOUT_MS,
  regexLiteralOk, isRegex, valueOk, locatorOk, stepShapeOk, emitValue, emitLocator, useOk, emitUse, COLOR_SCHEMES,
};
