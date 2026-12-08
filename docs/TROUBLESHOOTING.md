# Troubleshooting the demo and migration tools

`npm run demo` exits `0` when the demo tests pass, `1` when a test fails and
`2` for a setup problem.

<a id="node-version"></a>
## Node is too old

Falcon needs Node 22 or newer. Check with `node -v`, then switch versions.

<a id="missing-dependencies"></a>
## A dependency is missing

Run `npm ci` from the repository root.

<a id="missing-browser"></a>
## Chromium is not installed

Run `npx playwright install chromium`. On Linux CI use
`npx playwright install --with-deps chromium`. If Playwright reports that your
operating system is unsupported, use a supported one or the container in
[onboarding.md](onboarding.md).

<a id="port-in-use"></a>
## The port is already in use

Leave `--port` off to pick a free port, or pass another number.

## Import stops with "unsupported construct"

Exit `3` means the spec uses syntax outside the
[supported subset](playwright-migration.md). Each line names the file, line and
code. Change the spec, or leave that file out. `--mode warn` writes the
inventory for inspection only; export refuses it.

## Export fails

| Code | Cause |
|---|---|
| `EXP005` | The output directory exists. Choose another or pass `--force`. |
| `EXP007` | The locator memory file is corrupt or was written with a different `FALCON_LOCATOR_SALT`. |
| `EXP008` | The plan came from `--mode warn` and has unsupported syntax. |

## A generated test fails

Run it with Playwright's own tools, for example
`npx playwright test --debug`, with a config whose `testDir` is the export
directory and whose `baseURL` is your application.
