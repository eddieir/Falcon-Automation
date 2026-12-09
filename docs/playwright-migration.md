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

- `--mode tests`: every test that is fully supported is imported; every other
  test is listed as not migrated with the reason, and the command exits 3 if no
  test could be imported. A scope is left out as a whole when it holds
  something that changes how its tests behave (`test.use`, `beforeAll`,
  `afterEach`, an unsupported `beforeEach`, `test.describe.serial`, a side-effect
  import, `test` not imported from `@playwright/test`). The plan records the
  omitted tests, the exporter writes them into `diff.json`, and nothing counts a
  test that was left out as migrated.

A test is imported only if each statement is an awaited `page.goto`, locator action or
`expect` on a literal locator with the exact argument count, inside a callback whose only
parameter is a destructured set of fixtures that includes `page`.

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
  the last `goto` (relative URLs need `--base-url`); after any action (`click`,
  `fill`, `check`, `selectOption`) it is unknown and no repair is applied. The
  URL from a `goto` is only the requested one, so the generated step also checks
  the page it is running on: it uses the repaired locator only when
  `new URL(page.url())` has the approved origin and path, and otherwise uses the
  original locator, which fails visibly if it is broken. The memory file is
  read from a temporary copy. A missing, corrupt or rejected file fails the
  export.
- A `fill` or click that navigates leaves the URL unknown, so later steps get no repair.
- Output is written to a temporary sibling directory and renamed into place
  atomically; the target directory is refused unless it doesn't exist or
  `--force` is given; a temp directory is always removed on failure.

## Compatibility with specs written by other people

Ten specs from four public repositories were chosen with a rule fixed before any import result was
seen: repositories with a Playwright TypeScript test directory, taken in descending star count; at most
three spec files per repository in path order; files up to 10 KB; at most ten files in total. Each file
was fetched at an exact commit, checked against a SHA-256 manifest, and never executed. Nothing was run
against the repositories' own sites. Licences are MIT (fastapi/full-stack-fastapi-template,
belnadris/angular-electron) and Apache-2.0 (microsoft/playwright-mcp, e2e-inc/e2e); the sources are not
copied into this repository.

| Id | Repository | File | Licence | Imported whole in strict mode | Tests imported | Tests not migrated |
| --- | --- | --- | --- | --- | --- | --- |
| P01 | fastapi/full-stack-fastapi-template | `frontend/tests/admin.spec.ts` | MIT | no | 2 | 10 |
| P02 | fastapi/full-stack-fastapi-template | `frontend/tests/items.spec.ts` | MIT | no | 2 | 7 |
| P03 | fastapi/full-stack-fastapi-template | `frontend/tests/login.spec.ts` | MIT | no | 0 | 9 |
| P04 | microsoft/playwright-mcp | `tests/capabilities.spec.ts` | Apache-2.0 | no | 0 | 4 |
| P05 | microsoft/playwright-mcp | `tests/cli.spec.ts` | Apache-2.0 | no | 0 | 2 |
| P06 | microsoft/playwright-mcp | `tests/click.spec.ts` | Apache-2.0 | no | 0 | 1 |
| P07 | e2e-inc/e2e | `docs/examples/core/playwright/settings.spec.ts` | Apache-2.0 | no | 0 | 1 |
| P08 | belnadris/angular-electron | `e2e/main.spec.ts` | MIT | no | 0 | 2 |
| P09 | belnadris/angular-electron | `src/app/app.component.spec.ts` | MIT | no | 0 | 0 |
| P10 | belnadris/angular-electron | `src/app/core/services/electron/electron.service.spec.ts` | MIT | no | 0 | 0 |

Result: **0 of 10 files import whole in strict mode.** With
`--mode tests`, 4 tests from 2 files import, and
36 tests are listed as not migrated. The four that import are the fully static tests
in the two fastapi-template specs (`goto`, literal locators, `toBeVisible`). The rest use helper
functions, local imports, custom fixtures, `test.use`, `beforeAll`/`afterEach`, variables, template
strings, `process.env` or assertions the importer does not know. Two of the ten are Jasmine unit tests
that were not Playwright specs at all, and are reported as not importable, not dropped from the table.

The four imported tests were exported, type-checked with the repository's own `tsc`, re-imported (names,
steps, locators and order equal), run against a local fixture page written for this purpose, and run
again with one expected text changed, which failed each time. All ten source files had the same hash
after the run. Reproduce with `node scripts/migrate/compat-run.js --manifest <manifest> --dir <fetched
files> --fixture tests/fixtures/migrate/public-fixture --out <report>`; the manifest lists repository,
commit, licence, path and hash for every file. A Falcon-written fixture exercises the same runner in
`tests/regression/p19-migrate-compat.check.cjs`.

What this does and does not show: a small, static slice of real specs migrates faithfully. Most real
specs do not, and the importer says so per test. It is not evidence that a typical suite migrates.
