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

/**
 * Serve a fixture directory. With `<dir>/<id>/routes.json` (a map of pathname to a file name or
 * `{ "redirect": "/to" }`) the pages for that manifest entry are used; otherwise `<name>.html` by the last path segment.
 */
function serve(fixtureDir) {
  const state = { id: null };
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, "http://x").pathname;
    (async () => {
      const scoped = state.id && path.join(fixtureDir, state.id);
      let routes = null;
      if (scoped) routes = await fs.promises.readFile(path.join(scoped, "routes.json"), "utf8").then(JSON.parse, () => null);
      if (routes) {
        const r = Object.hasOwn(routes, pathname) ? routes[pathname] : null;
        if (r && typeof r === "object" && typeof r.redirect === "string") { res.writeHead(302, { location: r.redirect }); return res.end(); }
        if (typeof r === "string" && path.basename(r) === r) { res.writeHead(200, { "content-type": "text/html" }); return res.end(await fs.promises.readFile(path.join(scoped, r))); }
        res.writeHead(404); return res.end("not found");
      }
      const name = path.basename(pathname) || "index";
      res.writeHead(200, { "content-type": "text/html" });
      res.end(await fs.promises.readFile(path.join(fixtureDir, `${name}.html`)));
    })().catch(() => { if (!res.headersSent) res.writeHead(404); res.end("not found"); });
  });
  server.state = state;
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// Only a path on the fixture itself: resolved like a browser would (so "/\\host" and "//host" are caught), same origin required.
const isLocalPath = (u) => { try { return new URL(u, "http://fixture.invalid").origin === "http://fixture.invalid" && u.startsWith("/"); } catch { return false; } };
// Same value, regardless of the order an object's keys were written in (the exporter sorts them).
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const stripLines = (steps) => steps.map(({ line, ...rest }) => rest);

// A failure only counts as evidence when the negated expectation itself failed: not a test timeout, a closed or crashed browser, or a network error.
const isAssertionFailure = (m) => /expect\(/.test(m) && !/Test timeout of|has been closed|crash|ERR_ABORTED|net::ERR/i.test(m);

async function playwright(dir, baseURL) {
  const config = path.join(dir, "playwright.config.js");
  // Defence in depth only: non-loopback hosts go to a dead proxy. The real guard is isLocalPath above; Chromium does not proxy loopback by default.
  const bypass = new URL(baseURL).host;
  await fs.promises.writeFile(config,
    `const { defineConfig } = require(${JSON.stringify(path.join(ROOT, "node_modules/@playwright/test"))});\n` +
    `module.exports = defineConfig({ testDir: ${JSON.stringify(dir)}, use: { baseURL: ${JSON.stringify(baseURL)}, headless: true, proxy: { server: "http://127.0.0.1:9", bypass: ${JSON.stringify(bypass)} } }, workers: 1, retries: 0, reporter: [["json"]] });\n`);
  const exec = () => run(process.execPath, [path.join(ROOT, "node_modules/@playwright/test/cli.js"), "test", "-c", config], { cwd: dir });
  const parse = (r) => { try { return JSON.parse(r.stdout); } catch { return null; } };
  let r = await exec();
  let doc = parse(r);
  // A run that left no report at all (the browser or the runner died under load) says nothing about the tests: try once more.
  if (!doc) { r = await exec(); doc = parse(r); }
  const stats = doc ? doc.stats : null;
  // The messages of tests that failed, so a failure caused by the network can be told from a failed expectation.
  const messages = [];
  const walk = (suite) => { for (const sp of suite.specs || []) for (const t of sp.tests || []) for (const res of t.results || []) if (res.status !== "passed") messages.push(String((res.error && res.error.message) || "").slice(0, 400)); for (const s of suite.suites || []) walk(s); };
  if (doc) for (const s of doc.suites || []) walk(s);
  return { ...r, messages, expected: stats ? stats.expected : 0, unexpected: stats ? stats.unexpected : 0, total: stats ? stats.expected + stats.unexpected + stats.skipped + stats.flaky : 0 };
}

async function compatRun({ manifestPath, dir, fixtureDir }) {
  const manifest = JSON.parse(await fs.promises.readFile(manifestPath, "utf8"));
  // The id names a directory under the fixture folder, so it must be a plain name.
  if (!Array.isArray(manifest) || !manifest.every((m) => m && typeof m.id === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(m.id))) throw new Error("manifest ids must be plain names (letters, digits, - and _)");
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

      server.state.id = m.id;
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
          && again.plan.every((t, i) => t.name === granular.plan[i].name && JSON.stringify(canon(stripLines(t.steps))) === JSON.stringify(canon(stripLines(granular.plan[i].steps)))
          && JSON.stringify(canon(t.use ?? null)) === JSON.stringify(canon(granular.plan[i].use ?? null)));
        const pass = await playwright(out, baseURL);
        entry.localRunPassed = pass.status === 0 && pass.expected === granular.plan.length && pass.unexpected === 0;
        // Negate the last expectation of every test in the plan and export it again: each test must now fail.
        const mutatedPlan = JSON.parse(JSON.stringify(granular));
        let mutated = 0;
        for (const t of mutatedPlan.plan) {
          for (let i = t.steps.length - 1; i >= 0; i--) if (t.steps[i].kind === "expect") { t.steps[i].negate = !t.steps[i].negate; mutated++; break; }
        }
        const mutOut = path.join(work, `${m.id}-mutated`);
        await exportSpecs(mutatedPlan, {}, { outDir: mutOut, root: work });
        const fail = await playwright(mutOut, baseURL);
        entry.mutationRun = { mutated, expected: fail.expected, unexpected: fail.unexpected, status: fail.status, firstMessage: fail.messages[0] || "", stderrTail: fail.stderr.slice(-300) };
        entry.mutationFails = mutated > 0 && mutated === granular.plan.length && fail.unexpected === granular.plan.length && fail.expected === 0 && fail.messages.length === mutated && fail.messages.every(isAssertionFailure);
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
    allImportedTestsTypecheckRoundTripAndRun: f.some((x) => x.testsImported?.length) && f.filter((x) => x.testsImported?.length).every((x) => x.typecheck && x.roundTrip && x.localRunPassed && x.mutationFails),
  };
  return report;
}

async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) { process.stdout.write("usage: compat-run.js --manifest <file> --dir <dir> --fixture <dir> --out <report.json>\n"); return 0; }
  const a = {};
  for (let i = 0; i < argv.length; i += 2) a[argv[i].replace(/^--/, "")] = argv[i + 1];
  if (!a.manifest || !a.dir || !a.fixture || !a.out) { process.stderr.write("usage: compat-run.js --manifest <file> --dir <dir> --fixture <dir> --out <report.json>\n"); return 2; }
  const report = await compatRun({ manifestPath: path.resolve(a.manifest), dir: path.resolve(a.dir), fixtureDir: path.resolve(a.fixture) });
  await fs.promises.writeFile(path.resolve(a.out), JSON.stringify(report, null, 2) + "\n");
  process.stdout.write(`${JSON.stringify(report.totals)}\n`);
  return report.totals.allSourcesUnchanged && report.totals.allImportedTestsTypecheckRoundTripAndRun ? 0 : 1;
}

if (require.main === module) main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { process.stderr.write(`ERR: ${e.message}\n`); process.exit(1); });

module.exports = { isAssertionFailure, compatRun };
