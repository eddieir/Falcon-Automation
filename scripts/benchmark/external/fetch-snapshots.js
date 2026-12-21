"use strict";
/**
 * Re-creates tests/fixtures/external-benchmark/snapshots/*.html from the pinned
 * commits in subjects.json. Markup only: scripts, styles, links and comments are
 * stripped so the snapshot is a static page the benchmark can load offline.
 *
 *   node scripts/benchmark/external/fetch-snapshots.js
 */
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { chromium } = require("playwright");

const root = path.join(__dirname, "..", "..", "..");
const dir = path.join(root, "tests", "fixtures", "external-benchmark");
const { subjects } = JSON.parse(fs.readFileSync(path.join(dir, "subjects.json"), "utf8"));

const raw = (s, p) => `${s.repo.replace("github.com", "raw.githubusercontent.com")}/${s.sha}/${p}`;
async function get(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

function strip(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<link\b[^>]*>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "");
}

async function todomvc(s, browser) {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "todomvc-"));
  for (const f of ["index.html", "app.bundle.js", "app.css", "base.js"]) {
    await fsp.writeFile(path.join(tmp, f), await get(raw(s, `examples/javascript-es6/dist/${f}`)));
  }
  const server = http.createServer((req, res) => {
    const f = path.join(tmp, req.url === "/" ? "index.html" : path.basename(req.url.split("?")[0]));
    fs.readFile(f, (e, b) => { if (e) { res.writeHead(404); res.end(); } else { res.writeHead(200, { "content-type": f.endsWith(".js") ? "text/javascript" : f.endsWith(".css") ? "text/css" : "text/html" }); res.end(b); } });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  for (const t of ["Buy milk", "Walk the dog", "Write report", "Call the bank"]) {
    await page.fill(".new-todo", t);
    await page.press(".new-todo", "Enter");
  }
  await page.click(".todo-list li:nth-child(2) .toggle");
  const html = await page.evaluate(() => document.documentElement.outerHTML);
  await page.close();
  server.close();
  return html;
}

(async () => {
  const browser = await chromium.launch();
  try {
    for (const s of subjects) {
      let html;
      if (s.id === "todomvc") html = await todomvc(s, browser);
      else if (s.id === "sb-admin-2") html = (await get(raw(s, "index.html"))).toString("utf8");
      else html = (await get(raw(s, "web/viewer.html"))).toString("utf8");
      const out = `<!doctype html>\n${strip(html).replace(/^\s*<!doctype html>/i, "")}`;
      await fsp.writeFile(path.join(dir, "snapshots", `${s.id}.html`), out);
      console.log(`${s.id}: ${out.length} bytes`);
    }
  } finally {
    await browser.close();
  }
})().catch((e) => { console.error(e.message); process.exit(1); });
