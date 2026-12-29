# Contributing to Falcon Automation

Thank you for helping improve Falcon Automation. Please follow our [Code of Conduct](CODE_OF_CONDUCT.md).

## Questions, bugs, and feature requests

Search [existing issues](https://github.com/eddieir/Falcon-Automation/issues) before opening a new one. Use the bug report or feature request template and include a small reproducible example where possible. For usage questions, open an issue with the command, expected result, and sanitized output.

Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md). Never include API keys, database passwords, personal data, or unredacted environment files in public reports or test artifacts.

## Development setup

Use Node.js 24, matching CI, and npm. Fork and clone the repository, then create a topic branch from `main`:

```sh
git checkout main
git pull --ff-only
git checkout -b fix/describe-your-change
npm ci
npx playwright install chromium
cp .env.example .env
```

Configure `.env` for the scenarios you need; see the [README](README.md). The OpenAI key is optional. Leave database settings unset unless using a test PostgreSQL instance. Do not commit `.env` or generated reports.

## Validation

Run the focused regression checks:

```sh
npm run test:unit
```

For browser, API, database, or runner changes, run the relevant scenarios in headless mode:

```sh
HEADLESS=true npm run test:ui
npm run test:api
npm run test:db
HEADLESS=true npm run test:e2e
HEADLESS=true node falcon.js --no-dashboard
```

CI runs the UI and API scenario programs and the native Playwright suite against a local store fixture through `node scripts/ci/run-local-scenarios.js`. Locally, `npm run test:e2e` and those programs require loopback `BASE_URL`, `STORE_URL`, and `API_BASE_URL` (`127.0.0.1`, `localhost`, or `::1`) and fail on any other host. The CI pipeline step runs `node scripts/ci/run-local-pipeline.js -- node falcon.js --no-dashboard --repeat=3` against the same fixture. Database tests need a disposable PostgreSQL database; `scripts/db/ci-seed.sql` supplies the CI fixture. Apply it only to a dedicated test database. Without database configuration, database scenarios skip; a skip does not validate database changes. The CI workflow documents the full environment and test sequence.

CI also audits the dependencies of the root, `benchmarks/competitive` and `site` on every pull request and weekly, and fails on a high or critical advisory. After changing a dependency, run `npm audit --audit-level=high` in the directory you changed.

All applicable tests must pass in headless mode before opening a PR. Record the commands and results, including skipped checks and unavailable dependencies. Add regression coverage for changed behavior where appropriate.

## Website

The website has its own package under `site/`. See [site/README.md](site/README.md); the `Website` workflow runs its tests.

## Pull requests

- Target `main`. It's the default branch GitHub evaluates, and every merged PR to date has gone there directly.
- Keep each PR focused and each commit a logical change. Explain why the change is needed.
- Update documentation for new capabilities or changed behavior.
- Follow the surrounding JavaScript style and avoid unrelated formatting changes.
- Complete the pull request template and link related issues.

Contributions are provided under the project's [Apache License 2.0](LICENSE).
