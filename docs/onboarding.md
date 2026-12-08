# Five-minute start

Requires Node 22 or newer and Git.

```bash
npm ci
npx playwright install chromium
npm run demo
```

The demo checks the setup, imports a bundled Playwright spec, exports it, and
runs the export against a page server on `127.0.0.1`. It needs no API key and
visits no external site. Problems are listed in
[TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## Move your own specs

```bash
npm run migrate:import -- tests --root ./my-project --out plan.json
```

```bash
npm run migrate:export -- --plan plan.json --out exported --root .
```

Only a [subset of Playwright](playwright-migration.md) is supported. Anything
else stops the import with its file and line. Your source files are not changed.
To undo a migration, delete the output directory and the plan file.

Approved locator repairs can be applied with
`--approvals <locator memory file> --base-url <url>`.

## Container

Not verified in this release. The image tag must match the Playwright version in
`package.json`.

```dockerfile
FROM mcr.microsoft.com/playwright:v1.65.1-noble
WORKDIR /app
RUN chown pwuser:pwuser /app
USER pwuser
COPY --chown=pwuser:pwuser package.json package-lock.json ./
RUN npm ci
COPY --chown=pwuser:pwuser . .
CMD ["npm", "run", "demo"]
```

Keep `.env` and other secrets out of the build context with a `.dockerignore`.
