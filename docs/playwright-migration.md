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
| `import { test, expect } from "@playwright/test"` (not renamed, not redefined) | — | supported |
| `test('name', async ({ page }) => {...})` — only the `page` fixture | `{id, name, file, line, steps, use?}` | supported |
| `test.describe('group', ...)`, `test.describe.parallel(...)` | name prefixed `group › `; `parallel` is imported as a plain `describe` (the scheduling mode is not carried over) | mapped |
| `test.beforeEach(async ({ page }) => {...})` with supported statements | steps prepended to every test in scope | mapped |
| `test.use({...})` with only `storageState: { cookies: [], origins: [] }`, `viewport`, `locale`, `timezoneId`, `colorScheme` | `use`, written as `test.use(...)` at the top of the exported file | mapped |
| `const x = <literal>` (module, describe or test scope): string, non-negative integer, boolean, regular expression, or a template whose parts are all such constants | resolved at import; never `let`/`var`, never a call | mapped |
| `page.goto(<string>)` | `{kind:"goto", url}` | supported |
| `page.locator`, `getByRole`, `getByTestId`, `getByText`, `getByLabel`, `getByPlaceholder`, optionally chained (up to 4 more locator calls); string or regular-expression arguments; options `name`, `exact`, `level`, `checked`, `disabled`, `expanded`, `pressed`, `selected`, `includeHidden`, `hasText`, `hasNotText` | `{method, args, chain?}` | supported |
| `.click()`, `.dblclick()`, `.hover()`, `.check()`, `.uncheck()`, `.clear()`, `.fill(s)`, `.selectOption(s)`, `.press(s)` | `{kind:"action", action, locator, args}` | supported |
| `await expect(<locator>)[.not].toBeVisible/Hidden/Enabled/Disabled/Checked()`, `.toHaveText/ContainText/Value(s \| /re/)`, `.toHaveAttribute(name, s \| /re/)`, `.toHaveCount(n)`; `await expect(page)[.not].toHaveURL/toHaveTitle(s \| /re/)`; optional last argument `{ timeout: n }` | `{kind:"expect", locator or target:"page", check, args, negate?, options?}` | supported |

Every `await` is required; a call that is not awaited is rejected. The exact shapes live in
`src/core/migrate/PlanShapes.js` and are shared by the importer and the exporter, so a plan edited
by hand is held to the same rules (a regular expression must be a valid body between slashes with
valid flags, numbers are non-negative integers, a timeout is at most 10 minutes).

## Rejected / unsupported (never silently dropped)

Every statement that is not in the table above is recorded in the
inventory with `class: "unsupported"` and one of these diagnostic codes:

- `IMP001` — unsupported construct (loops, conditionals, `test.only`/`test.skip`,
  `page.evaluate`, non-page awaited calls, fixtures other than `page`, `test.use` options
  outside the five listed, anything outside the table).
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

Specs from public repositories were fetched at exact commits as data, checked against a SHA-256
manifest and never executed, installed or run against the projects' own sites. Provenance (repository,
commit, licence, path, hash) and per-file results for both corpora are in
`docs/benchmarks/playwright-compat-results.json`; the sources are not copied here. Every generated test
is type-checked with the repository's own `tsc`, imported again (steps, locators, options and order
equal), run in Chromium against a local page written for it (`tests/fixtures/migrate/public-fixture*`),
and run again with its last expectation negated, which must fail every time.

**Classification.** A file counts as a Playwright spec only if it imports `test` from `@playwright/test`
or from a project wrapper around it. Unit tests written for another runner (Jasmine, Jest) are listed in
the first corpus, reported as not importable, and were excluded from the second.

**Selection (first corpus, chosen before any result was seen).** Repositories with a Playwright
TypeScript test directory in descending star count, at most three spec files each in path order, files up
to 10 KB, at most ten files.

**Selection (second corpus, chosen before any change to the importer).** Five public repositories with
a Playwright end-to-end directory (found by a repository search for small Playwright suites, in descending
star count; two with no e2e directory or only unit tests were skipped), taking every spec file in that directory:
15 files. Licences are MIT and Apache-2.0.

### Reasons tests were not migrated (before the second round of changes)

In the first corpus, the largest blockers were `test.use(...)` (18 tests), then `test` coming from a
project wrapper (8), values that are not known without running code such as helpers, `Date.now()`, faker
or the environment (6), and a fixture other than `page` (2). The second round added what was resolvable
statically from that list: constants and literal templates, regular expressions, locator chains and
options, page assertions, negation, timeouts, `describe.parallel` and a fixed set of `test.use` options.
Wrapper imports, other fixtures and runtime values stay unsupported on purpose: Falcon does not run the
project's code to find out what they mean.

### First corpus (10 files, 4 repositories)

| Id | Repository | File | Licence | Imported whole in strict mode | Tests imported | Tests not migrated |
| --- | --- | --- | --- | --- | --- | --- |
| P01 | fastapi/full-stack-fastapi-template | `frontend/tests/admin.spec.ts` | MIT | no | 3 | 9 |
| P02 | fastapi/full-stack-fastapi-template | `frontend/tests/items.spec.ts` | MIT | no | 2 | 7 |
| P03 | fastapi/full-stack-fastapi-template | `frontend/tests/login.spec.ts` | MIT | no | 2 | 7 |
| P04 | microsoft/playwright-mcp | `tests/capabilities.spec.ts` | Apache-2.0 | no | 0 | 4 |
| P05 | microsoft/playwright-mcp | `tests/cli.spec.ts` | Apache-2.0 | no | 0 | 2 |
| P06 | microsoft/playwright-mcp | `tests/click.spec.ts` | Apache-2.0 | no | 0 | 1 |
| P07 | e2e-inc/e2e | `docs/examples/core/playwright/settings.spec.ts` | Apache-2.0 | no | 0 | 1 |
| P08 | belnadris/angular-electron | `e2e/main.spec.ts` | MIT | no | 0 | 2 |
| P09 | belnadris/angular-electron | `src/app/app.component.spec.ts` | MIT | no | 0 | 0 |
| P10 | belnadris/angular-electron | `src/app/core/services/electron/electron.service.spec.ts` | MIT | no | 0 | 0 |

Before: 0 of 10 files whole, 4 of 40 tests.
After: **0 of 10 files whole, 7 of 40 tests.**
Nothing fails to count: the 33 tests that are still out stay listed, per test, with the reason.

### Second corpus (15 files, 5 repositories)

| Id | Repository | File | Licence | Imported whole in strict mode | Tests imported | Tests not migrated |
| --- | --- | --- | --- | --- | --- | --- |
| Q01 | ixartz/Next-js-Boilerplate | `tests/e2e/Counter.e2e.ts` | MIT | no | 0 | 2 |
| Q02 | ixartz/Next-js-Boilerplate | `tests/e2e/I18n.e2e.ts` | MIT | yes | 2 | 0 |
| Q03 | ixartz/Next-js-Boilerplate | `tests/e2e/Sanity.check.e2e.ts` | MIT | yes | 3 | 0 |
| Q04 | ixartz/Next-js-Boilerplate | `tests/e2e/Visual.e2e.ts` | MIT | no | 0 | 5 |
| Q05 | BearStudio/start-ui-web | `e2e/api-schema.spec.ts` | MIT | no | 0 | 2 |
| Q06 | BearStudio/start-ui-web | `e2e/login.spec.ts` | MIT | no | 0 | 3 |
| Q07 | BearStudio/start-ui-web | `e2e/mcp.spec.ts` | MIT | no | 0 | 4 |
| Q08 | BearStudio/start-ui-web | `e2e/oauth.spec.ts` | MIT | no | 0 | 6 |
| Q09 | BearStudio/start-ui-web | `e2e/users.spec.ts` | MIT | no | 0 | 4 |
| Q10 | imbhargav5/nextbase-nextjs-supabase-starter | `apps/web/e2e/anon/access-to-pages.spec.ts` | MIT | yes | 2 | 0 |
| Q11 | imbhargav5/nextbase-nextjs-supabase-starter | `apps/web/e2e/anon/public-pages.spec.ts` | MIT | yes | 4 | 0 |
| Q12 | imbhargav5/nextbase-nextjs-supabase-starter | `apps/web/e2e/user/access-to-pages.spec.ts` | MIT | yes | 4 | 0 |
| Q13 | imbhargav5/nextbase-nextjs-supabase-starter | `apps/web/e2e/user/private-items.spec.ts` | MIT | no | 1 | 1 |
| Q14 | salmanshahriar/Next-Elite | `e2e/home.spec.ts` | MIT | no | 2 | 2 |
| Q15 | netzwerg/react-you-do-you | `src/e2e/snapshot.spec.ts` | MIT | no | 0 | 1 |

**5 of 15 files import whole in strict mode; 18 of 48 tests import.**
Files that import whole, per repository:

| Repository | Files whole | Tests imported |
| --- | --- | --- |
| ixartz/Next-js-Boilerplate | 2 of 4 | 5 of 12 |
| BearStudio/start-ui-web | 0 of 5 | 0 of 19 |
| imbhargav5/nextbase-nextjs-supabase-starter | 3 of 4 | 11 of 12 |
| salmanshahriar/Next-Elite | 0 of 1 | 2 of 4 |
| netzwerg/react-you-do-you | 0 of 1 | 0 of 1 |

Two independent repositories migrate whole spec files end to end within the supported subset:
ixartz/Next-js-Boilerplate (`I18n.e2e.ts`, `Sanity.check.e2e.ts`) and imbhargav5/nextbase-nextjs-supabase-starter
(three of its four spec files). No repository's complete end-to-end directory migrates: the remaining files use
a project wrapper (`e2e/utils`, `@chromatic-com/playwright`), the `request` fixture, `faker`, `Date.now()` or a
`sync-fetch` call at load time, and are refused for that, per test.

All sources had the same hash after both runs. Run again with `node scripts/migrate/compat-run.js --manifest <manifest> --dir <fetched files> --fixture <fixture dir> --out <report>`.
The fixture pages are written for the imported tests only; a passing local run shows that the generated
test does what the source said against a page built to match it, not that the source passes against the real project.

What this does and does not show: static, page-only Playwright specs migrate faithfully, and each limit is reported per test.
Most suites in these ten projects still do not migrate whole, and nothing here is evidence about a typical suite.
