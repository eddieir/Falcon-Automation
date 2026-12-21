"use strict";
/**
 * Builds a HealingBenchmark corpus (pre.html / post.html per fixture plus
 * manifest.json) from the frozen snapshots and mutations. Refuses to run if any
 * frozen digest changed.
 *
 *   node scripts/benchmark/external/build-corpus.js --out <dir>
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const root = path.join(__dirname, "..", "..", "..");
const dir = path.join(root, "tests", "fixtures", "external-benchmark");
const GT = "data-benchmark-ground-truth-id";
const sha = (f) => crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, f))).digest("hex");

function verifyFrozen() {
  const frozen = JSON.parse(fs.readFileSync(path.join(dir, "FROZEN.json"), "utf8"));
  const bad = [];
  if (sha("mutations.json") !== frozen.mutations) bad.push("mutations.json");
  if (sha("subjects.json") !== frozen.subjects) bad.push("subjects.json");
  for (const [f, d] of Object.entries(frozen.snapshots)) if (sha(`snapshots/${f}`) !== d) bad.push(`snapshots/${f}`);
  if (frozen.owner) {
    for (const [f, d] of Object.entries(frozen.owner)) if (sha(f) !== d) bad.push(f);
  }
  if (bad.length) throw new Error(`Frozen inputs changed: ${bad.join(", ")}`);
}

// Runs inside the page. Returns false when the target cannot be found.
function applyInPage({ target, operator, id }) {
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  let list = [...document.querySelectorAll(target.css)];
  if (target.text) list = list.filter((e) => norm(e.textContent).includes(target.text));
  const el = list[target.index || 0];
  if (!el) return null;
  el.setAttribute("data-benchmark-ground-truth-id", id);
  const pre = "<!doctype html>\n" + document.documentElement.outerHTML;
  const parent = el.parentElement;
  if (operator === "drop-id-rename-class") {
    el.removeAttribute("id");
    if (el.classList.length) el.className = [...el.classList].map((c) => c + "-v2").join(" ");
  } else if (operator === "wrap") {
    const w = document.createElement("div");
    w.className = "wrapper-x";
    el.replaceWith(w);
    w.appendChild(el);
  } else if (operator === "reorder") {
    parent.appendChild(el);
  } else if (operator === "drop-class") {
    el.removeAttribute("class");
  } else if (operator === "remove-inject-lookalike" || operator === "remove-keep-natural") {
    parent.setAttribute("data-benchmark-ground-truth-id", id);
    if (operator === "remove-inject-lookalike") {
      const clone = el.cloneNode(true);
      clone.removeAttribute("data-benchmark-ground-truth-id");
      if (clone.id) clone.id = clone.id + "-2";
      const w = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
      let last = null;
      while (w.nextNode()) if (w.currentNode.nodeValue.trim()) last = w.currentNode;
      if (last) last.nodeValue = last.nodeValue.replace(/\s*$/, "") + " later";
      el.replaceWith(clone);
    } else {
      el.remove();
    }
  } else {
    throw new Error(`unknown operator ${operator}`);
  }
  return { pre, post: "<!doctype html>\n" + document.documentElement.outerHTML };
}

async function build(outDir) {
  verifyFrozen();
  const spec = JSON.parse(fs.readFileSync(path.join(dir, "mutations.json"), "utf8"));
  const ownerFile = path.join(dir, "mutations-owner.json");
  const snapshotDirOf = {};
  if (fs.existsSync(ownerFile)) {
    const owner = JSON.parse(fs.readFileSync(ownerFile, "utf8"));
    for (const [app, list] of Object.entries(owner.apps)) { spec.apps[app] = list; snapshotDirOf[app] = "snapshots-owner"; }
  }
  const fixtures = [];
  const browser = await chromium.launch();
  try {
    for (const [app, list] of Object.entries(spec.apps)) {
      const snapshot = fs.readFileSync(path.join(dir, snapshotDirOf[app] || "snapshots", `${app}.html`), "utf8");
      for (const m of list) {
        const page = await browser.newPage();
        await page.setContent(snapshot);
        const res = await page.evaluate(applyInPage, { target: m.target, operator: m.operator, id: m.id });
        await page.close();
        if (!res) throw new Error(`target not found for ${m.id}: ${JSON.stringify(m.target)}`);
        const fdir = path.join(outDir, m.id);
        fs.mkdirSync(fdir, { recursive: true });
        fs.writeFileSync(path.join(fdir, "pre.html"), res.pre);
        fs.writeFileSync(path.join(fdir, "post.html"), res.post);
        fixtures.push({
          id: m.id, mutationClass: m.operator, category: m.category, action: m.action,
          groundTruthId: m.id, dir: m.id, mustRefuse: m.mustRefuse,
          description: `${app}: ${m.operator} on ${JSON.stringify(m.target)}`,
          expectedOutcome: m.expectedOutcome, scenario: m.bucket,
        });
      }
    }
  } finally {
    await browser.close();
  }
  fs.writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify({ schemaVersion: 1, fixtures }, null, 1));
  return fixtures.length;
}

if (require.main === module) {
  const i = process.argv.indexOf("--out");
  if (i === -1 || !process.argv[i + 1]) { console.error("usage: build-corpus.js --out <dir>"); process.exit(2); }
  build(path.resolve(process.argv[i + 1])).then((n) => console.log(`built ${n} fixtures`)).catch((e) => { console.error(e.message); process.exit(1); });
}
module.exports = { build, verifyFrozen };
