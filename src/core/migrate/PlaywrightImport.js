"use strict";

/**
 * PlaywrightImport — static-only extraction of a bounded Playwright TS
 * subset into a normalized, versioned migration plan.
 *
 * Parsing uses only `ts.createSourceFile` (syntax tree, no type checker, no
 * `Program`, no `ts.transpile`). The module never calls `require()`,
 * `import()`, `eval` or `vm` on the files it reads, and never resolves the
 * imports those files declare. A syntax-error fallback uses
 * `ts.transpileModule(..., { reportDiagnostics: true })` only to collect
 * diagnostics; the emitted JS text from that call is discarded and never
 * run.
 *
 * Every AST node that matters to a test body is classified `supported`,
 * `mapped` or `unsupported`; nothing is silently dropped. Diagnostics
 * name the syntax kind and position, never source text. The CLI is strict by
 * default: any unsupported construct exits 3 and writes no plan file.
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { optionalRequire } = require("../util/optionalRequire");
// Loaded on first use, so importing this module does not need the compiler.
let compiler = null;
const ts = new Proxy({}, { get: (_, key) => (compiler ||= optionalRequire("typescript", "Playwright import", require))[key] });

const SCHEMA_VERSION = 1;
const MAX_FILES = 500;
const MAX_FILE_BYTES = 1024 * 1024; // 1 MiB per source file
const MAX_DEPTH = 32;

const Shapes = require("./PlanShapes");
const { stepShapeOk, regexLiteralOk } = Shapes;
const SUPPORTED_LOCATOR_METHODS = Shapes.LOCATOR_METHODS;
const ACTION_ARITY = Object.fromEntries(Object.entries(Shapes.ACTIONS).map(([k, v]) => [k, v.length]));

class ImportError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "ImportError";
    this.code = code;
  }
}

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/** Resolve `p` under `root`, refusing symlinks anywhere and any `..` escape. */
async function confinePath(root, p) {
  const realRoot = await fs.promises.realpath(root);
  const resolved = path.resolve(realRoot, p);
  const rel = path.relative(realRoot, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new ImportError(`${p}: outside root`, "IMP030");
  }
  if (rel.split(path.sep).filter(Boolean).length > MAX_DEPTH) {
    throw new ImportError(`${p}: path too deep`, "IMP030");
  }
  // lstat every path component from root downward; reject any symlink.
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = realRoot;
  for (const part of parts) {
    cur = path.join(cur, part);
    const st = await fs.promises.lstat(cur);
    if (st.isSymbolicLink()) throw new ImportError(`${p}: symlink not allowed`, "IMP030");
  }
  return cur;
}

function locPos(sf, node) {
  const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  return { line: line + 1, col: character + 1 };
}

function literalString(node) {
  if (node && ts.isStringLiteralLike(node)) return node.text;
  return undefined;
}

function isPageIdentifier(node) {
  return ts.isIdentifier(node) && node.text === "page";
}


/**
 * A value that can be known without running anything: a string or number literal, a template whose
 * substitutions are all such values, a validated regular expression literal, or a `const` declared that way.
 * Returns a string, an integer, a boolean, `{ pattern, flags }`, or undefined.
 */
const MAX_RESOLVED_LENGTH = 64 * 1024;

function resolveValue(node, consts) {
  if (!node) return undefined;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) { const n = Number(node.text); return Number.isInteger(n) && n >= 0 ? n : undefined; }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isRegularExpressionLiteral(node)) {
    const i = node.text.lastIndexOf("/");
    const pattern = node.text.slice(1, i);
    const flags = node.text.slice(i + 1);
    return regexLiteralOk(pattern, flags) ? { pattern, flags } : undefined;
  }
  if (ts.isIdentifier(node)) return consts && consts.has(node.text) ? consts.get(node.text) : undefined;
  if (ts.isParenthesizedExpression(node)) return resolveValue(node.expression, consts);
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      const v = resolveValue(span.expression, consts);
      if (typeof v !== "string" && typeof v !== "number") return undefined;
      out += String(v) + span.literal.text;
      // A chain of constants that each repeat the last would double in size every line.
      if (out.length > MAX_RESOLVED_LENGTH) return undefined;
    }
    return out;
  }
  return undefined;
}

/** `const a = <value>, b = <value>;` with plain identifiers; the names and values, or null. */
function constDeclarations(stmt, consts) {
  if (!ts.isVariableStatement(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Const)) return null;
  if (stmt.modifiers && stmt.modifiers.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) return null;
  const out = [];
  for (const d of stmt.declarationList.declarations) {
    if (!ts.isIdentifier(d.name) || !d.initializer || ["page", "test", "expect"].includes(d.name.text)) return null;
    const v = resolveValue(d.initializer, consts);
    if (v === undefined) return null;
    out.push([d.name.text, v]);
  }
  return out;
}

const KIND_NAMES = [
  "VariableStatement",
  "FunctionDeclaration",
  "ClassDeclaration",
  "ExpressionStatement",
  "IfStatement",
  "ForStatement",
  "ForOfStatement",
  "TryStatement",
];

/** `ts.SyntaxKind[kind]` returns an alias for some kinds (FirstStatement), so name the common ones directly. */
function kindName(node) {
  for (const name of KIND_NAMES) if (ts[`is${name}`](node)) return name;
  return ts.SyntaxKind[node.kind];
}

/** Plan form of one resolved value inside a locator call. */
function planArg(v) {
  if (typeof v === "string") return { type: "string", value: v };
  if (v && typeof v === "object") return { type: "regex", pattern: v.pattern, flags: v.flags };
  return undefined;
}

function classifyCall(node, consts) {
  const method = node.expression.name.text;
  if (!SUPPORTED_LOCATOR_METHODS.includes(method)) return null;
  const args = [];
  for (const a of node.arguments) {
    if (ts.isObjectLiteralExpression(a)) {
      const obj = {};
      for (const prop of a.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) return { nonLiteral: true };
        const v = resolveValue(prop.initializer, consts);
        if (v === undefined) return { nonLiteral: true };
        obj[prop.name.text] = v;
      }
      args.push({ type: "object", value: obj });
    } else {
      const v = planArg(resolveValue(a, consts));
      if (!v) return { nonLiteral: true };
      args.push(v);
    }
  }
  if (!Shapes.locatorOk({ method, args })) return { nonLiteral: true };
  return { method, args };
}

function classifyLocatorExpr(node, consts) {
  // page.locator('x') | page.getByRole('x', {...}).getByText('y') | ... literal (or constant) args only.
  const calls = [];
  let cur = node;
  while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
    calls.unshift(cur);
    cur = cur.expression.expression;
  }
  if (!isPageIdentifier(cur) || calls.length === 0 || calls.length > 1 + Shapes.MAX_CHAIN) return null;
  const parsed = [];
  for (const c of calls) {
    const r = classifyCall(c, consts);
    if (!r) return null;
    if (r.nonLiteral) return r;
    parsed.push(r);
  }
  const [root, ...chain] = parsed;
  return chain.length ? { ...root, chain } : root;
}

const planLocator = (l) => (l.chain ? { method: l.method, args: l.args, chain: l.chain } : { method: l.method, args: l.args });

/** Walk a statement inside a test body; push one inventory entry and at most one plan step. */
function classifyStatement(stmt, sf, relFile, inventory, steps, bindings, consts) {
  const at = locPos(sf, stmt);
  const push = (code, construct, cls) => inventory.push({ code, construct, file: relFile, line: at.line, class: cls });

  const declared = constDeclarations(stmt, consts);
  if (declared) {
    for (const [name, v] of declared) consts.set(name, v);
    push("OK", "const <literal>", "supported");
    return;
  }
  if (!ts.isExpressionStatement(stmt)) {
    push("IMP001", kindName(stmt), "unsupported");
    return;
  }
  let expr = stmt.expression;
  if (!ts.isAwaitExpression(expr)) {
    // A floating promise runs concurrently with what follows; importing it as sequential would change the test.
    push("IMP001", "call that is not awaited", "unsupported");
    return;
  }
  expr = expr.expression;
  if (!ts.isCallExpression(expr)) {
    push("IMP001", kindName(stmt), "unsupported");
    return;
  }

  // page.goto('literal')
  if (
    ts.isPropertyAccessExpression(expr.expression) &&
    isPageIdentifier(expr.expression.expression) &&
    expr.expression.name.text === "goto"
  ) {
    const url = resolveValue(expr.arguments[0], consts);
    if (expr.arguments.length !== 1 || typeof url !== "string") {
      push("IMP002", "page.goto(<non-literal>)", "unsupported");
      return;
    }
    push("OK", "page.goto", "supported");
    steps.push({ kind: "goto", url, line: at.line });
    return;
  }

  // expect(<locator or page>)[.not].<check>(...[, { timeout }])
  if (ts.isPropertyAccessExpression(expr.expression)) {
    let negate = false;
    let target = expr.expression.expression;
    if (ts.isPropertyAccessExpression(target) && target.name.text === "not") { negate = true; target = target.expression; }
    if (ts.isCallExpression(target) && ts.isIdentifier(target.expression) && target.expression.text === "expect") {
      const subject = target.arguments[0];
      const check = expr.expression.name.text;
      if (!bindings.expect) {
        push("IMP003", "expect is not imported from @playwright/test", "unsupported");
        return;
      }
      if (!Object.hasOwn(Shapes.CHECKS, check)) {
        push("IMP001", `expect(...).${check}`, "unsupported");
        return;
      }
      const spec = Shapes.CHECKS[check];
      const onPage = target.arguments.length === 1 && subject && isPageIdentifier(subject);
      const locator = target.arguments.length === 1 && subject && !onPage ? classifyLocatorExpr(subject, consts) : null;
      if ((spec.target === "page" && !onPage) || (spec.target === "locator" && (!locator || locator.nonLiteral)) || (!onPage && !locator)) {
        push("IMP002", `expect(...).${check}`, "unsupported");
        return;
      }
      const argNodes = [...expr.arguments];
      let options;
      const last = argNodes[argNodes.length - 1];
      if (argNodes.length === spec.args.length + 1 && last && ts.isObjectLiteralExpression(last)) {
        const props = last.properties;
        const t = props.length === 1 && ts.isPropertyAssignment(props[0]) && ts.isIdentifier(props[0].name) && props[0].name.text === "timeout" ? resolveValue(props[0].initializer, consts) : undefined;
        if (typeof t !== "number" || t > Shapes.MAX_TIMEOUT_MS) {
          push("IMP002", `expect(...).${check}(unsupported options)`, "unsupported");
          return;
        }
        options = { timeout: t };
        argNodes.pop();
      }
      const checkArgs = [];
      for (const a of argNodes) {
        const v = resolveValue(a, consts);
        if (v === undefined || typeof v === "boolean") {
          push("IMP002", `expect(...).${check}(<non-literal>)`, "unsupported");
          return;
        }
        checkArgs.push(v);
      }
      const step = onPage
        ? { kind: "expect", target: "page", check, args: checkArgs, line: at.line }
        : { kind: "expect", locator: planLocator(locator), check, args: checkArgs, line: at.line };
      if (negate) step.negate = true;
      if (options) step.options = options;
      if (!stepShapeOk(step)) {
        push("IMP002", `expect(...).${check}(unexpected arguments)`, "unsupported");
        return;
      }
      push("OK", `expect(...).${check}`, "supported");
      steps.push(step);
      return;
    }
  }

  // <locator-chain>.<action>(...)
  if (ts.isPropertyAccessExpression(expr.expression)) {
    const action = expr.expression.name.text;
    const target = expr.expression.expression;
    if (Object.hasOwn(ACTION_ARITY, action) && ts.isCallExpression(target)) {
      const locator = classifyLocatorExpr(target, consts);
      if (!locator || locator.nonLiteral) {
        push("IMP002", `<locator>.${action}(<non-literal locator>)`, "unsupported");
        return;
      }
      const args = [];
      for (const a of expr.arguments) {
        const v = resolveValue(a, consts);
        if (typeof v !== "string") {
          push("IMP002", `<locator>.${action}(<non-literal>)`, "unsupported");
          return;
        }
        args.push(v);
      }
      if (args.length !== ACTION_ARITY[action]) {
        push("IMP002", `<locator>.${action}(unexpected arguments)`, "unsupported");
        return;
      }
      push("OK", `<locator>.${action}`, "supported");
      steps.push({ kind: "action", action, locator: planLocator(locator), args, line: at.line });
      return;
    }
  }

  push("IMP001", kindName(stmt), "unsupported");
}

/** The one option object a test.use() may carry, as plan form, or null when anything in it is outside the allowed few. */
function parseUse(call, consts) {
  if (!ts.isCallExpression(call) || call.arguments.length !== 1 || !ts.isObjectLiteralExpression(call.arguments[0])) return null;
  const out = {};
  const num = (n) => { const v = resolveValue(n, consts); return typeof v === "number" ? v : undefined; };
  for (const prop of call.arguments[0].properties) {
    if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) return null;
    const k = prop.name.text;
    const init = prop.initializer;
    if (k === "storageState") {
      const emptyArray = (n) => n && ts.isArrayLiteralExpression(n) && n.elements.length === 0;
      if (!ts.isObjectLiteralExpression(init) || init.properties.length !== 2) return null;
      const m = Object.fromEntries(init.properties.map((p) => [ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) ? p.name.text : "", p.initializer]));
      if (!emptyArray(m.cookies) || !emptyArray(m.origins)) return null;
      out.storageState = "empty";
    } else if (k === "viewport") {
      if (!ts.isObjectLiteralExpression(init) || init.properties.length !== 2) return null;
      const m = Object.fromEntries(init.properties.map((p) => [ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) ? p.name.text : "", p.initializer]));
      const width = num(m.width), height = num(m.height);
      if (width === undefined || height === undefined) return null;
      out.viewport = { width, height };
    } else if (k === "locale" || k === "timezoneId" || k === "colorScheme") {
      const v = resolveValue(init, consts);
      if (typeof v !== "string") return null;
      out[k] = v;
    } else {
      return null;
    }
  }
  return Shapes.useOk(out) ? out : null;
}

/** `async ({ page }) =>` : one destructured parameter of plain shorthand fixtures that includes `page`. */
function hasPageBinding(fn) {
  if (!fn || fn.parameters.length !== 1) return false;
  const p = fn.parameters[0];
  if (p.dotDotDotToken || p.initializer || !ts.isObjectBindingPattern(p.name)) return false;
  let hasPage = false;
  for (const el of p.name.elements) {
    if (el.dotDotDotToken || el.initializer || el.propertyName || !ts.isIdentifier(el.name)) return false;
    if (el.name.text === "page") hasPage = true;
  }
  return hasPage;
}

function collectTestBody(fn, sf, relFile, inventory, bindings, outerConsts) {
  const steps = [];
  if (!fn || !ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) {
    inventory.push({ code: "IMP001", construct: "test callback is not a function literal", file: relFile, line: locPos(sf, fn || { getStart: () => 0 }).line, class: "unsupported" });
    return steps;
  }
  if (!fn.body || !ts.isBlock(fn.body)) {
    inventory.push({ code: "IMP001", construct: "test callback body is not a block", file: relFile, line: locPos(sf, fn).line, class: "unsupported" });
    return steps;
  }
  if (!hasPageBinding(fn)) {
    inventory.push({ code: "IMP001", construct: "test callback without a plain { page } fixture binding", file: relFile, line: locPos(sf, fn).line, class: "unsupported" });
    return steps;
  }
  const consts = new Map(outerConsts); // a const declared in this body is not visible outside it
  for (const stmt of fn.body.statements) classifyStatement(stmt, sf, relFile, inventory, steps, bindings, consts);
  return steps;
}

function testCallbackArg(callExpr) {
  // test('name', async ({page}) => {...}) — second arg is the callback.
  return callExpr.arguments[1];
}

const SHADOWABLE = new Set(["test", "expect"]);

/** Which of `test` / `expect` are bound from "@playwright/test", and which names a local declaration takes over. */
function analyseBindings(statements) {
  const r = { test: false, expect: false, shadowed: new Set(), sideEffectImport: false, testNames: new Set(["test"]) };
  const shadow = (name) => { if (SHADOWABLE.has(name)) r.shadowed.add(name); };
  for (const s of statements) {
    if (ts.isImportDeclaration(s)) {
      const clause = s.importClause;
      if (!clause) { r.sideEffectImport = true; continue; }
      const nb = clause.namedBindings;
      const fromPlaywright = literalString(s.moduleSpecifier) === "@playwright/test" && !clause.isTypeOnly && nb && ts.isNamedImports(nb);
      if (clause.name) shadow(clause.name.text);
      if (nb && ts.isNamespaceImport(nb)) shadow(nb.name.text);
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          if (fromPlaywright && !el.isTypeOnly && !el.propertyName) {
            if (el.name.text === "test") r.test = true;
            if (el.name.text === "expect") r.expect = true;
          } else if (fromPlaywright && !el.isTypeOnly && el.propertyName && el.propertyName.text === "test") {
            r.testNames.add(el.name.text); // import { test as t }: t(...) is still a test, it just is not one we migrate
            shadow(el.name.text);
          } else {
            shadow(el.name.text);
          }
        }
      }
    } else if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name)) shadow(d.name.text);
      for (const d of s.declarationList.declarations) if (!ts.isIdentifier(d.name)) r.shadowed.add("test");
    } else if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name) {
      shadow(s.name.text);
    }
  }
  return r;
}

const DECLARATION_ONLY = (node) => ts.isVariableStatement(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)
  || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isEmptyStatement(node);

function testCallName(node, names = new Set(["test"])) {
  // test("name", ...) or test.only/skip/fixme("name", ...): the literal name, "<non-literal>" otherwise, null if not a test call.
  if (!ts.isCallExpression(node)) return null;
  const c = node.expression;
  const direct = ts.isIdentifier(c) && names.has(c.text);
  const member = ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression) && names.has(c.expression.text) && ["only", "skip", "fixme"].includes(c.name.text);
  if (!direct && !member) return null;
  return literalString(node.arguments[0]) ?? "<non-literal>";
}

function walkFile(text, relFile, inventory, tests, omitted) {
  let sf;
  try {
    sf = ts.createSourceFile(relFile, text, ts.ScriptTarget.Latest, /* setParentNodes */ true, ts.ScriptKind.TS);
  } catch (e) {
    throw new ImportError(`${relFile}: cannot parse (${e.message})`, "IMP010");
  }
  const pd = sf.parseDiagnostics;
  let syntaxErrors;
  if (Array.isArray(pd)) {
    syntaxErrors = pd;
  } else {
    // Fallback path: transpileModule only to surface diagnostics; its emitted
    // JS text is discarded and never executed.
    const out = ts.transpileModule(text, { reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.Latest } });
    syntaxErrors = (out.diagnostics || []).filter((d) => d.category === ts.DiagnosticCategory.Error);
  }
  if (syntaxErrors && syntaxErrors.length) {
    const d = syntaxErrors[0];
    const pos = d.start !== undefined ? sf.getLineAndCharacterOfPosition(d.start) : { line: 0, character: 0 };
    throw new ImportError(`${relFile}:${pos.line + 1}:${pos.character + 1} IMP010 syntax error`, "IMP010");
  }

  const bindings = analyseBindings(sf.statements);
  const fileTaint = [];
  if (!bindings.test) fileTaint.push({ code: "IMP003", construct: bindings.testNames.size > 1 ? "test is only imported under another name (aliased imports are not migrated)" : "test is not imported from @playwright/test" });
  if (bindings.shadowed.has("test")) fileTaint.push({ code: "IMP003", construct: "test is redefined in the file" });
  if (bindings.sideEffectImport) fileTaint.push({ code: "IMP003", construct: "side-effect import" });

  function describeCall(stmt) {
    if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) return null;
    const c = stmt.expression.expression;
    if (ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression) && c.expression.text === "test" && c.name.text === "describe") return stmt.expression;
    // test.describe.parallel(...) migrates as a plain describe: its scheduling mode is not carried over.
    if (ts.isPropertyAccessExpression(c) && c.name.text === "parallel" && ts.isPropertyAccessExpression(c.expression) && ts.isIdentifier(c.expression.expression) && c.expression.expression.text === "test" && c.expression.name.text === "describe") return stmt.expression;
    return null;
  }
  function testMember(stmt) {
    if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression)) return null;
    const c = stmt.expression.expression;
    return ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression) && c.expression.text === "test" ? c.name.text : null;
  }
  function listNested(node, reason) {
    const visit = (n) => {
      const name = testCallName(n, bindings.testNames);
      if (name !== null) omitted.push({ name, file: relFile, line: locPos(sf, n).line, reasons: [reason] });
      ts.forEachChild(n, visit);
    };
    visit(node);
  }

  function walkStatements(statements, prefix, beforeEach, taint, outerConsts, outerUse) {
    const consts = new Map(outerConsts);
    let use = { ...outerUse };
    const local = analyseBindings(statements);
    if (local.shadowed.has("test") || local.shadowed.has("expect")) taint.push({ code: "IMP003", construct: "test or expect is redefined in this scope" });
    // Anything that can change how this scope's tests behave taints all of them, wherever it sits in the scope.
    for (const stmt of statements) {
      const m = testMember(stmt);
      const isTest = ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression) && ts.isIdentifier(stmt.expression.expression) && stmt.expression.expression.text === "test";
      const harmless = ts.isImportDeclaration(stmt) || (m === "use" && ts.isExpressionStatement(stmt) && parseUse(stmt.expression, consts) !== null) || DECLARATION_ONLY(stmt) || isTest || describeCall(stmt) !== null || ["beforeEach", "describe", "only", "skip", "fixme"].includes(m);
      if (!harmless) taint.push({ code: "IMP001", construct: m !== null ? `test.${m}(...)` : kindName(stmt) });
    }
    for (const stmt of statements) {
      const declared = constDeclarations(stmt, consts);
      if (declared) for (const [name, v] of declared) consts.set(name, v);
    }
    for (const stmt of statements) {
      // test.use() applies to the whole scope, wherever it sits in it, like a hook.
      if (testMember(stmt) === "use") { const u = parseUse(stmt.expression, consts); if (u) use = { ...use, ...u }; }
    }
    const hooks = statements.filter((s) => testMember(s) === "beforeEach");
    for (const stmt of hooks) {
      const hookInventory = [];
      const hookSteps = collectTestBody(stmt.expression.arguments[0], sf, relFile, hookInventory, bindings, consts);
      const bad = hookInventory.filter((e) => e.class === "unsupported");
      inventory.push(...hookInventory);
      if (bad.length) taint.push({ code: bad[0].code, construct: `test.beforeEach contains ${bad[0].construct}` });
      else inventory.push({ code: "OK", construct: "test.beforeEach", file: relFile, line: locPos(sf, stmt).line, class: "mapped" });
      beforeEach = [...beforeEach, ...hookSteps];
    }
    for (const stmt of statements) {
      if (testMember(stmt) === "beforeEach") continue;
      const at = locPos(sf, stmt);
      const member = testMember(stmt);
      const describe = describeCall(stmt);
      if (describe) {
        const name = literalString(describe.arguments[0]);
        const cb = describe.arguments[1];
        if (name === undefined || describe.arguments.length !== 2 || !cb || (!ts.isArrowFunction(cb) && !ts.isFunctionExpression(cb)) || !cb.body || !ts.isBlock(cb.body) || cb.parameters.length !== 0) {
          inventory.push({ code: "IMP001", construct: "test.describe(...)", file: relFile, line: at.line, class: "unsupported" });
          listNested(stmt, { code: "IMP001", construct: "inside an unsupported test.describe" });
          continue;
        }
        inventory.push({ code: "OK", construct: "test.describe", file: relFile, line: at.line, class: "mapped" });
        walkStatements(cb.body.statements, prefix ? `${prefix} › ${name}` : name, beforeEach, taint.slice(), consts, use);
        continue;
      }
      if (member === null && ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression) && ts.isIdentifier(stmt.expression.expression) && stmt.expression.expression.text === "test") {
        const call = stmt.expression;
        const name = literalString(call.arguments[0]);
        if (name === undefined) {
          inventory.push({ code: "IMP002", construct: "test(<non-literal name>, ...)", file: relFile, line: at.line, class: "unsupported" });
          omitted.push({ name: "<non-literal>", file: relFile, line: at.line, reasons: [{ code: "IMP002", construct: "non-literal test name" }] });
          continue;
        }
        const testInventory = [];
        const steps = call.arguments.length === 2 ? collectTestBody(testCallbackArg(call), sf, relFile, testInventory, bindings, consts) : [];
        if (call.arguments.length !== 2) testInventory.push({ code: "IMP001", construct: "test with options or a different argument list", file: relFile, line: at.line, class: "unsupported" });
        inventory.push(...testInventory);
        const reasons = [
          ...taint,
          ...testInventory.filter((e) => e.class === "unsupported").map((e) => ({ code: e.code, construct: e.construct })),
        ];
        const fullName = prefix ? `${prefix} › ${name}` : name;
        tests.push({ name: fullName, file: relFile, line: at.line, steps: [...beforeEach, ...steps], reasons, use: Object.keys(use).length ? use : undefined });
        continue;
      }
      if (member === "use" && parseUse(stmt.expression, consts) !== null) {
        inventory.push({ code: "OK", construct: "test.use", file: relFile, line: at.line, class: "mapped" });
        continue;
      }
      if (member !== null && ["only", "skip", "fixme"].includes(member)) {
        inventory.push({ code: "IMP001", construct: `test.${member}(...)`, file: relFile, line: at.line, class: "unsupported" });
        listNested(stmt, { code: "IMP001", construct: `test.${member}` });
        continue;
      }
      if (ts.isImportDeclaration(stmt)) {
        const mod = literalString(stmt.moduleSpecifier);
        if (mod === "@playwright/test") {
          inventory.push({ code: "OK", construct: "import from @playwright/test", file: relFile, line: at.line, class: "supported" });
        } else {
          inventory.push({ code: "IMP003", construct: "import from another module", file: relFile, line: at.line, class: "unsupported" });
        }
        continue;
      }
      if (constDeclarations(stmt, consts)) {
        inventory.push({ code: "OK", construct: "const <literal>", file: relFile, line: at.line, class: "mapped" });
        continue;
      }
      if (DECLARATION_ONLY(stmt)) {
        // Not carried over; a test that uses what it declares is rejected on its own statements.
        inventory.push({ code: "IMP001", construct: kindName(stmt), file: relFile, line: at.line, class: "unsupported" });
        continue;
      }
      // Anything else (other test.* calls, hooks, config, plain statements) can change how the scope's tests behave.
      const construct = member !== null ? `test.${member}(...)` : kindName(stmt);
      inventory.push({ code: "IMP001", construct, file: relFile, line: at.line, class: "unsupported" });
      listNested(stmt, { code: "IMP001", construct: `inside ${construct}` });
    }
  }

  walkStatements(sf.statements, "", [], fileTaint, new Map(), {});
}

/**
 * Parse a bounded set of files into a normalized migration plan.
 * @param {string[]} files - paths (absolute or relative to `root`)
 * @param {{root:string}} opts
 */
async function importSpecs(files, { root, granularity = "file" } = {}) {
  if (granularity !== "file" && granularity !== "test") throw new ImportError("granularity must be file or test", "IMP030");
  if (!root || typeof root !== "string") throw new ImportError("root is required", "IMP030");
  if (!Array.isArray(files) || files.length === 0) throw new ImportError("no files given", "IMP030");
  if (files.length > MAX_FILES) throw new ImportError(`too many files (max ${MAX_FILES})`, "IMP030");

  const inventory = [];
  const tests = [];
  const omitted = [];
  const sources = [];

  for (const f of files) {
    const abs = await confinePath(root, path.isAbsolute(f) ? path.relative(root, f) : f);
    const relFile = path.relative(await fs.promises.realpath(root), abs).split(path.sep).join("/");
    const st = await fs.promises.stat(abs);
    if (!st.isFile()) throw new ImportError(`${relFile}: not a regular file`, "IMP030");
    if (st.size > MAX_FILE_BYTES) throw new ImportError(`${relFile}: file too large (max ${MAX_FILE_BYTES} bytes)`, "IMP030");
    const buf = await fs.promises.readFile(abs);
    const before = sha256(buf);
    const text = buf.toString("utf8");
    walkFile(text, relFile, inventory, tests, omitted);
    const after = sha256(await fs.promises.readFile(abs));
    sources.push({ file: relFile, sha256Before: before, sha256After: after });
  }

  // Deterministic order: by file path, then by first appearance within file.
  tests.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));
  inventory.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));

  // In test granularity a test that has any unsupported statement, or sits in a tainted scope, is left out and listed.
  const kept = [];
  for (const t of tests) {
    if (granularity === "test" && t.reasons.length > 0) omitted.push({ name: t.name, file: t.file, line: t.line, reasons: t.reasons });
    else kept.push(t);
  }
  omitted.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));

  const plan = kept.map((t, i) => ({
    id: `t${String(i + 1).padStart(4, "0")}`,
    name: t.name,
    file: t.file,
    line: t.line,
    steps: t.steps,
    ...(t.use ? { use: t.use } : {}),
  }));

  const warningCount = inventory.filter((e) => e.class === "unsupported").length;

  return {
    schemaVersion: SCHEMA_VERSION,
    mode: granularity === "test" ? "tests" : "file",
    plan,
    omitted,
    inventory,
    sources,
    warningCount,
  };
}

function readInventory(file) {
  const text = fs.readFileSync(file, "utf8");
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new ImportError(`${file}: not valid JSON`, "IMP020");
  }
  if (!doc || typeof doc !== "object" || doc.schemaVersion !== SCHEMA_VERSION) {
    throw new ImportError(`${file}: unknown inventory schema`, "IMP020");
  }
  return doc;
}

module.exports = {
  SCHEMA_VERSION,
  MAX_FILES,
  MAX_FILE_BYTES,
  SUPPORTED_LOCATOR_METHODS,
  SUPPORTED_ACTION_METHODS: Object.keys(Shapes.ACTIONS),
  SUPPORTED_EXPECT_CHECKS: Object.keys(Shapes.CHECKS),
  stepShapeOk,
  ImportError,
  importSpecs,
  readInventory,
  confinePath,
};
