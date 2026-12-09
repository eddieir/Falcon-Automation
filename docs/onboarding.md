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

`Dockerfile.demo` runs the same demo in the official Playwright image. The image
tag must match the Playwright version in `package.json`.

```bash
docker build -f Dockerfile.demo -t falcon-demo .
docker run --rm falcon-demo
```

The base image is pinned by digest (`sha256:1507cbfc...`, the multi-architecture
index for `v1.65.1-noble`, which lists linux/amd64 and linux/arm64). Update the digest
together with the Playwright version. The `.dockerignore` keeps `.env`, keys, reports
and local state out of the build context. Built and run on an arm64 Mac (Docker
28.0.4) with the pinned digest; the demo passed on the image's Node 26.13.1.
linux/amd64 is listed in the index but was not built or run here.
