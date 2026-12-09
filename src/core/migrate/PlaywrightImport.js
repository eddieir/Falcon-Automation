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
const ts = require("typescript");

const SCHEMA_VERSION = 1;
const MAX_FILES = 500;
const MAX_FILE_BYTES = 1024 * 1024; // 1 MiB per source file
const MAX_DEPTH = 32;

const SUPPORTED_LOCATOR_METHODS = [
  "locator",
  "getByRole",
  "getByTestId",
  "getByText",
  "getByLabel",
  "getByPlaceholder",
];
const SUPPORTED_ACTION_METHODS = ["click", "fill", "selectOption", "check"];
const SUPPORTED_EXPECT_CHECKS = ["toBeVisible", "toHaveText", "toContainText", "toHaveAttribute"];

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

function classifyLocatorExpr(node) {
  // page.locator('x') | page.getByRole('x', {...}) | ... — literal args only.
  if (!ts.isCallExpression(node)) return null;
  const callee = node.expression;
  if (!ts.isPropertyAccessExpression(callee)) return null;
  if (!isPageIdentifier(callee.expression)) return null;
  const method = callee.name.text;
  if (!SUPPORTED_LOCATOR_METHODS.includes(method)) return null;
  const args = [];
  for (const a of node.arguments) {
    if (ts.isStringLiteralLike(a)) {
      args.push({ type: "string", value: a.text });
    } else if (ts.isObjectLiteralExpression(a)) {
      const obj = {};
      for (const prop of a.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name)) return { nonLiteral: true };
        if (ts.isStringLiteralLike(prop.initializer)) obj[prop.name.text] = prop.initializer.text;
        else if (prop.initializer.kind === ts.SyntaxKind.TrueKeyword) obj[prop.name.text] = true;
        else if (prop.initializer.kind === ts.SyntaxKind.FalseKeyword) obj[prop.name.text] = false;
        else return { nonLiteral: true };
      }
      args.push({ type: "object", value: obj });
    } else {
      return { nonLiteral: true };
    }
  }
  return { method, args };
}

/** Walk a statement inside a test body; push one inventory entry and at most one plan step. */
function classifyStatement(stmt, sf, relFile, inventory, steps) {
  const at = locPos(sf, stmt);
  const push = (code, construct, cls) => inventory.push({ code, construct, file: relFile, line: at.line, class: cls });

  if (!ts.isExpressionStatement(stmt)) {
    push("IMP001", ts.SyntaxKind[stmt.kind], "unsupported");
    return;
  }
  let expr = stmt.expression;
  if (ts.isAwaitExpression(expr)) expr = expr.expression;
  if (!ts.isCallExpression(expr)) {
    push("IMP001", ts.SyntaxKind[stmt.kind], "unsupported");
    return;
  }

  // page.goto('literal')
  if (
    ts.isPropertyAccessExpression(expr.expression) &&
    isPageIdentifier(expr.expression.expression) &&
    expr.expression.name.text === "goto"
  ) {
    const url = literalString(expr.arguments[0]);
    if (expr.arguments.length !== 1 || url === undefined) {
      push("IMP002", "page.goto(<non-literal>)", "unsupported");
      return;
    }
    push("OK", "page.goto", "supported");
    steps.push({ kind: "goto", url, line: at.line });
    return;
  }

  // expect(<locator>).<check>(...)
  if (ts.isPropertyAccessExpression(expr.expression) && ts.isCallExpression(expr.expression.expression)) {
    const inner = expr.expression.expression;
    if (ts.isIdentifier(inner.expression) && inner.expression.text === "expect") {
      const locExpr = inner.arguments[0];
      const locator = locExpr ? classifyLocatorExpr(locExpr) : null;
      const check = expr.expression.name.text;
      if (!locator || locator.nonLiteral) {
        push("IMP002", `expect(...).${check}`, "unsupported");
        return;
      }
      if (!SUPPORTED_EXPECT_CHECKS.includes(check)) {
        push("IMP001", `expect(...).${check}`, "unsupported");
        return;
      }
      const checkArgs = [];
      for (const a of expr.arguments) {
        const v = literalString(a);
        if (v === undefined) {
          push("IMP002", `expect(...).${check}(<non-literal>)`, "unsupported");
          return;
        }
        checkArgs.push(v);
      }
      push("OK", `expect(...).${check}`, "supported");
      steps.push({ kind: "expect", locator: { method: locator.method, args: locator.args }, check, args: checkArgs, line: at.line });
      return;
    }
  }

  // <locator-chain>.<action>(...)
  if (ts.isPropertyAccessExpression(expr.expression)) {
    const action = expr.expression.name.text;
    const target = expr.expression.expression;
    if (SUPPORTED_ACTION_METHODS.includes(action) && ts.isCallExpression(target)) {
      const locator = classifyLocatorExpr(target);
      if (!locator || locator.nonLiteral) {
        push("IMP002", `<locator>.${action}(<non-literal locator>)`, "unsupported");
        return;
      }
      const args = [];
      for (const a of expr.arguments) {
        const v = literalString(a);
        if (v === undefined) {
          push("IMP002", `<locator>.${action}(<non-literal>)`, "unsupported");
          return;
        }
        args.push(v);
      }
      push("OK", `<locator>.${action}`, "supported");
      steps.push({ kind: "action", action, locator: { method: locator.method, args: locator.args }, args, line: at.line });
      return;
    }
  }

  push("IMP001", ts.SyntaxKind[stmt.kind], "unsupported");
}

function collectTestBody(fn, sf, relFile, inventory) {
  const steps = [];
  if (!fn || !ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) {
    inventory.push({ code: "IMP001", construct: "test callback is not a function literal", file: relFile, line: locPos(sf, fn || { getStart: () => 0 }).line, class: "unsupported" });
    return steps;
  }
  if (!fn.body || !ts.isBlock(fn.body)) {
    inventory.push({ code: "IMP001", construct: "test callback body is not a block", file: relFile, line: locPos(sf, fn).line, class: "unsupported" });
    return steps;
  }
  for (const stmt of fn.body.statements) classifyStatement(stmt, sf, relFile, inventory, steps);
  return steps;
}

function testCallbackArg(callExpr) {
  // test('name', async ({page}) => {...}) — second arg is the callback.
  return callExpr.arguments[1];
}

function walkFile(text, relFile, inventory, tests, mode) {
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

  let describePrefix = "";

  function visitDescribe(node) {
    if (!ts.isExpressionStatement(node)) return false;
    const expr = node.expression;
    if (!ts.isCallExpression(expr)) return false;
    if (!ts.isPropertyAccessExpression(expr.expression)) return false;
    if (!ts.isIdentifier(expr.expression.expression) || expr.expression.expression.text !== "test") return false;
    return expr.expression.name.text === "describe";
  }

  function visitTest(node) {
    if (!ts.isExpressionStatement(node)) return false;
    const expr = node.expression;
    return ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === "test";
  }

  function isBeforeEach(stmt) {
    const callee = ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression) ? stmt.expression.expression : null;
    return !!callee && ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
      && callee.expression.text === "test" && callee.name.text === "beforeEach";
  }

  function walkStatements(statements, prefix, beforeEachSteps) {
    for (const stmt of statements.filter(isBeforeEach)) {
      const hookSteps = collectTestBody(stmt.expression.arguments[0], sf, relFile, inventory);
      inventory.push({ code: "OK", construct: "test.beforeEach", file: relFile, line: locPos(sf, stmt).line, class: "mapped" });
      beforeEachSteps.push(...hookSteps);
    }
    for (const stmt of statements.filter((s) => !isBeforeEach(s))) {
      const at = locPos(sf, stmt);
      if (visitDescribe(stmt)) {
        const expr = stmt.expression;
        const name = literalString(expr.arguments[0]);
        const cb = expr.arguments[1];
        if (name === undefined || !cb || (!ts.isArrowFunction(cb) && !ts.isFunctionExpression(cb)) || !cb.body || !ts.isBlock(cb.body)) {
          inventory.push({ code: "IMP001", construct: "test.describe(...)", file: relFile, line: at.line, class: "unsupported" });
          continue;
        }
        inventory.push({ code: "OK", construct: "test.describe", file: relFile, line: at.line, class: "mapped" });
        walkStatements(cb.body.statements, prefix ? `${prefix} › ${name}` : name, beforeEachSteps.slice());
        continue;
      }
      if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression) &&
          ts.isPropertyAccessExpression(stmt.expression.expression) &&
          ts.isIdentifier(stmt.expression.expression.expression) && stmt.expression.expression.expression.text === "test" &&
          ["only", "skip"].includes(stmt.expression.expression.name.text)) {
        inventory.push({ code: "IMP001", construct: `test.${stmt.expression.expression.name.text}(...)`, file: relFile, line: at.line, class: "unsupported" });
        continue;
      }
      if (visitTest(stmt)) {
        const expr = stmt.expression;
        const name = literalString(expr.arguments[0]);
        if (name === undefined) {
          inventory.push({ code: "IMP002", construct: "test(<non-literal name>, ...)", file: relFile, line: at.line, class: "unsupported" });
          continue;
        }
        const cb = testCallbackArg(expr);
        const steps = collectTestBody(cb, sf, relFile, inventory);
        tests.push({
          name: prefix ? `${prefix} › ${name}` : name,
          file: relFile,
          line: at.line,
          steps: [...beforeEachSteps, ...steps],
        });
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
      inventory.push({ code: "IMP001", construct: ts.SyntaxKind[stmt.kind], file: relFile, line: at.line, class: "unsupported" });
    }
  }

  walkStatements(sf.statements, describePrefix, []);
}

/**
 * Parse a bounded set of files into a normalized migration plan.
 * @param {string[]} files - paths (absolute or relative to `root`)
 * @param {{root:string}} opts
 */
async function importSpecs(files, { root }) {
  if (!root || typeof root !== "string") throw new ImportError("root is required", "IMP030");
  if (!Array.isArray(files) || files.length === 0) throw new ImportError("no files given", "IMP030");
  if (files.length > MAX_FILES) throw new ImportError(`too many files (max ${MAX_FILES})`, "IMP030");

  const inventory = [];
  const tests = [];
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
    walkFile(text, relFile, inventory, tests, "warn");
    const after = sha256(await fs.promises.readFile(abs));
    sources.push({ file: relFile, sha256Before: before, sha256After: after });
  }

  // Deterministic order: by file path, then by first appearance within file.
  tests.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));
  inventory.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file)));

  const plan = tests.map((t, i) => ({
    id: `t${String(i + 1).padStart(4, "0")}`,
    name: t.name,
    file: t.file,
    line: t.line,
    steps: t.steps,
  }));

  const warningCount = inventory.filter((e) => e.class === "unsupported").length;

  return {
    schemaVersion: SCHEMA_VERSION,
    plan,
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
  SUPPORTED_ACTION_METHODS,
  SUPPORTED_EXPECT_CHECKS,
  ImportError,
  importSpecs,
  readInventory,
  confinePath,
};
