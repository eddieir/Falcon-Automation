# Playwright TypeScript migration — compatibility inventory (schemaVersion 1)

This is a technical compatibility inventory for the static importer
(`src/core/migrate/PlaywrightImport.js`) and exporter
(`src/core/migrate/PlaywrightExport.js`). It documents exactly what is
parsed, what is rejected, and the on-disk plan format, so a reader can
predict the outcome of running `node scripts/migrate/import.js` on a given
file without running it.

## Parsing model

Import uses only `ts.createSourceFile` (syntax tree; `setParentNodes: true`).
It never constructs a `ts.Program`, never calls `ts.transpile`, `require()`,
`import()`, `eval`, or `vm`, and never resolves a parsed file's own imports.
A syntax error is detected from `sourceFile.parseDiagnostics` when present,
or (because that field is an internal, version-dependent TypeScript API) by
falling back to `ts.transpileModule(text, { reportDiagnostics: true })` —
that call's emitted JS text is discarded and never executed; only its
diagnostics are read.

## Supported subset

| Source construct | Normalized plan shape | Class |
|---|---|---|
| `import { test, expect } from "@playwright/test"` | — | supported |
| `test('name', async ({ page }) => {...})` | `{id, name, file, line, steps}` | supported |
| `test.describe('group', () => {...})` | name prefixed `group › ` | mapped |
| `test.beforeEach(async ({ page }) => {...})` | steps prepended to every test in scope | mapped |
| `page.goto('literal')` | `{kind:"goto", url}` | supported |
| `page.locator(...)`, `.getByRole(...)`, `.getByTestId(...)`, `.getByText(...)`, `.getByLabel(...)`, `.getByPlaceholder(...)` — literal string/boolean args only | `{method, args}` | supported |
| `.click()`, `.fill('lit')`, `.selectOption('lit')`, `.check()` | `{kind:"action", action, locator, args}` | supported |
| `expect(<locator>).toBeVisible()/toHaveText('lit')/toContainText('lit')/toHaveAttribute('attr','lit')` | `{kind:"expect", locator, check, args}` | supported (maps to the same check vocabulary as `src/core/PlanFile.js`) |

## Rejected / unsupported (never silently dropped)

Every statement that is not in the table above is recorded in the
inventory with `class: "unsupported"` and one of these diagnostic codes:

- `IMP001` — unsupported construct (loops, conditionals, `test.only`/`test.skip`,
  `page.evaluate`, non-page awaited calls, fixtures, `test.use`, anything
  outside the table).
- `IMP002` — a matched call used a non-literal argument (a template literal
  with `${}`, a variable, a function call, a spread).
- `IMP003` — an `import` from anything other than `@playwright/test`.
- `IMP010` — a syntax error (fatal; exits 2; no plan is written).
- `IMP020` — `readInventory()` was given an unknown `schemaVersion`.
- `IMP030` — a path escaped `--root`, was a symlink, or exceeded the file
  count/size/depth caps.

`warningCount` in the plan document always equals the count of
`class: "unsupported"` inventory entries — this is asserted by a test, not
just documented.

## Modes

- `--mode strict` (default): any unsupported construct is fatal — exit 3, no
  plan file is written.
- `--mode warn`: unsupported constructs are listed and the document is written
  for inspection. The exporter refuses it (`EXP008`), because a test with
  dropped steps would pass without checking them.

## Why a new plan format instead of `PlanFile.js`

`PlanFile.js`'s `scenarios[].locator` is a single Playwright selector
*string*. It cannot losslessly distinguish `getByRole('button', {name:'x'})`
from `locator("role=button[name='x']")` well enough to reconstruct the
original call during export, and round-tripping is a hard requirement here.
Rather than lossily collapsing every locator method into one selector
string, the migration plan is its own small, versioned, additive format
(`schemaVersion: 1`) that keeps the locator's method name and literal
arguments apart. `PlanFile.js` is unchanged and untouched by this work.

## Export rules

- Every plan value (names, URLs, locator arguments, step values) is emitted
  through `JSON.stringify`; nothing is interpolated into generated source as
  a raw value, including inside an object-literal key, so a hostile name or
  value cannot break out of its literal.
- With `--approvals <locator memory file>`, a human-approved repair replaces a
  selector only when the step is `page.locator("<string>")`, the action is
  `click`, `fill` or `selectOption`, and the approval's application, origin,
  path, action and original selector match exactly. The URL must be known from
  the last `goto` (relative URLs need `--base-url`); after a `click`, `check`
  or `selectOption` it is unknown and no repair is applied. The memory file is
  read from a temporary copy. A missing, corrupt or rejected file fails the
  export.
- A `fill` that itself navigates is not detected.
- Output is written to a temporary sibling directory and renamed into place
  atomically; the target directory is refused unless it doesn't exist or
  `--force` is given; a temp directory is always removed on failure.
