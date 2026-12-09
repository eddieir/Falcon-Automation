#!/usr/bin/env node
"use strict";

/**
 * Compatibility run for Playwright TypeScript specs written by other people.
 *
 *   node scripts/migrate/compat-run.js --manifest <manifest.json> --dir <downloaded files> \
 *     --fixture <dir of <route>.html pages> --out <report.json>
 *
 * The manifest lists each file (id, repo, commit, licence, path, sha256, file). Nothing
 * from the files is executed: they are hashed, parsed statically, and the tests that
 * import are exported, type-checked with the repo's own tsc, re-imported to compare
 * against the plan, and run against a local fixture server. Each exported test is then
 * run once more with one expected text changed, and must fail. The report counts only
 * tests that were imported and passed; tests that were not migrated are listed.
 */

const fs = require("fs");
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { importSpecs, confinePath } = require("../../src/core/migrate/PlaywrightImport");
const { exportSpecs } = require("../../src/core/migrate/PlaywrightExport");

const execFileAsync = promisify(execFile);
const ROOT = path.join(__dirname, "..", "..");
const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

async function run(cmd, args, opts) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { encoding: "utf8", timeout: 120000, ...opts });
    return { status: 0, stdout, stderr };
  } catch (e) {
    return { status: typeof e.code === "number" ? e.code : 1, stdout: e.stdout || "", stderr: e.stderr || "" };
  }
}

function serve(fixtureDir) {
  const server = http.createServer((req, res) => {
    const name = path.basename(new URL(req.url, "http://x").pathname) || "index";
    const file = path.join(fixtureDir, `${name}.html`);
    fs.promises.readFile(file).then(
      (body) => { res.writeHead(200, { "content-type": "text/html" }); res.end(body); },
      () => { res.writeHead(404); res.end("not found"); },
    );
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// Only a path on the fixture itself: resolved like a browser would (so "/\\host" and "//host" are caught), same origin required.
const isLocalPath = (u) => { try { return new URL(u, "http://fixture.invalid").origin === "http://fixture.invalid" && u.startsWith("/"); } catch { return false; } };
const stripLines = (steps) => steps.map(({ line, ...rest }) => rest);

async function playwright(dir, baseURL) {
  const config = path.join(dir, "playwright.config.js");
  // Defence in depth only: non-loopback hosts go to a dead proxy. The real guard is isLocalPath above; Chromium does not proxy loopback by default.
  const bypass = new URL(baseURL).host;
  await fs.promises.writeFile(config,
    `const { defineConfig } = require(${JSON.stringify(path.join(ROOT, "node_modules/@playwright/test"))});\n` +
    `module.exports = defineConfig({ testDir: ${JSON.stringify(dir)}, use: { baseURL: ${JSON.stringify(baseURL)}, headless: true, proxy: { server: "http://127.0.0.1:9", bypass: ${JSON.stringify(bypass)} } }, workers: 1, retries: 0, reporter: [["line"]] });\n`);
  return run(process.execPath, [path.join(ROOT, "node_modules/@playwright/test/cli.js"), "test", "-c", config], { cwd: dir });
}

async function compatRun({ manifestPath, dir, fixtureDir }) {
  const manifest = JSON.parse(await fs.promises.readFile(manifestPath, "utf8"));
  const root = await fs.promises.realpath(dir);
  const report = { schemaVersion: 1, files: [], totals: {} };
  const work = path.join(ROOT, `.falcon-compat-${process.pid}-${Date.now()}`);
  await fs.promises.mkdir(work);
  const server = await serve(fixtureDir);
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const m of manifest) {
      const entry = { id: m.id, repo: m.repo, commit: m.commit, licence: m.licence, path: m.path };
      const bytes = await fs.promises.readFile(await confinePath(root, m.file));
      entry.hashMatches = sha256(bytes) === m.sha256;
      if (!entry.hashMatches) { report.files.push({ ...entry, error: "source hash does not match the manifest" }); continue; }

      const strict = await importSpecs([m.file], { root });
      entry.strict = { imported: strict.warningCount === 0, unsupported: strict.inventory.filter((i) => i.class === "unsupported").map((i) => `${i.code} ${i.construct}`) };
      const granular = await importSpecs([m.file], { root, granularity: "test" });
      entry.testsImported = granular.plan.map((t) => t.name);
      entry.testsNotMigrated = granular.omitted.map((o) => ({ name: o.name, reason: o.reasons.map((r) => `${r.code} ${r.construct}`).join("; ") }));
      entry.sourceUnchanged = sha256(await fs.promises.readFile(path.join(root, m.file))) === m.sha256;

      // Exported specs run in a browser, so a test that names a host (or file:// path) is never run: only
      // paths relative to the local fixture are allowed, and everything else is refused and listed.
      const absolute = granular.plan.filter((t) => t.steps.some((s) => s.kind === "goto" && !isLocalPath(s.url)));
      if (absolute.length > 0) {
        entry.refusedNotRun = absolute.map((t) => t.name);
        granular.plan = granular.plan.filter((t) => !absolute.includes(t));
        entry.testsImported = granular.plan.map((t) => t.name);
        entry.testsNotMigrated.push(...absolute.map((t) => ({ name: t.name, reason: "goto to an absolute URL is never run" })));
      }
      if (granular.plan.length > 0) {
        const out = path.join(work, m.id);
        await exportSpecs(granular, {}, { outDir: out, root: work });
        await fs.promises.writeFile(path.join(out, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module: "commonjs", target: "es2022", moduleResolution: "node", skipLibCheck: true }, include: ["*.spec.ts"] }));
        const tsc = await run(process.execPath, [path.join(ROOT, "node_modules/typescript/bin/tsc"), "-p", out], { cwd: out });
        entry.typecheck = tsc.status === 0;
        const specFiles = (await fs.promises.readdir(out)).filter((f) => f.endsWith(".spec.ts"));
        const again = await importSpecs(specFiles.map((f) => path.relative(work, path.join(out, f))), { root: work });
        entry.roundTrip = again.warningCount === 0 && again.plan.length === granular.plan.length
          && again.plan.every((t, i) => t.name === granular.plan[i].name && JSON.stringify(stripLines(t.steps)) === JSON.stringify(stripLines(granular.plan[i].steps)));
        const pass = await playwright(out, baseURL);
        entry.localRunPassed = pass.status === 0;
        // Change one expected text in each exported test; the run must fail.
        let mutated = 0;
        for (const f of specFiles) {
          const p = path.join(out, f);
          const text = await fs.promises.readFile(p, "utf8");
          // Append a marker to the first literal text a locator looks for (JSON.parse of an escaped string is safe here).
          const changed = text.replace(/(getByText|getByRole)\(("(?:[^"\\]|\\.)*")/, (m0, a, b) => `${a}(${JSON.stringify(`${JSON.parse(b)} (changed)`)}`);
          if (changed !== text) { await fs.promises.writeFile(p, changed); mutated++; }
        }
        const fail = await playwright(out, baseURL);
        entry.mutationFails = mutated === specFiles.length && fail.status !== 0 && !/ERR_ABORTED|net::ERR/.test(fail.stdout + fail.stderr);
      }
      report.files.push(entry);
    }
  } finally {
    await new Promise((r) => server.close(r));
    await fs.promises.rm(work, { recursive: true, force: true });
  }
  const f = report.files;
  report.totals = {
    files: f.length,
    filesFullyImported: f.filter((x) => x.strict?.imported).length,
    filesWithImportedTests: f.filter((x) => x.testsImported?.length).length,
    testsImported: f.reduce((n, x) => n + (x.testsImported?.length || 0), 0),
    testsNotMigrated: f.reduce((n, x) => n + (x.testsNotMigrated?.length || 0), 0),
    allSourcesUnchanged: f.every((x) => x.sourceUnchanged !== false && x.hashMatches),
    allImportedTestsTypecheckRoundTripAndRun: f.filter((x) => x.testsImported?.length).every((x) => x.typecheck && x.roundTrip && x.localRunPassed && x.mutationFails),
  };
  return report;
}

async function main(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i += 2) a[argv[i].replace(/^--/, "")] = argv[i + 1];
  if (!a.manifest || !a.dir || !a.fixture || !a.out) { process.stderr.write("usage: compat-run.js --manifest <file> --dir <dir> --fixture <dir> --out <report.json>\n"); return 2; }
  const report = await compatRun({ manifestPath: path.resolve(a.manifest), dir: path.resolve(a.dir), fixtureDir: path.resolve(a.fixture) });
  await fs.promises.writeFile(path.resolve(a.out), JSON.stringify(report, null, 2) + "\n");
  process.stdout.write(`${JSON.stringify(report.totals)}\n`);
  return report.totals.allSourcesUnchanged && report.totals.allImportedTestsTypecheckRoundTripAndRun ? 0 : 1;
}

if (require.main === module) main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { process.stderr.write(`ERR: ${e.message}\n`); process.exit(1); });

module.exports = { compatRun };
