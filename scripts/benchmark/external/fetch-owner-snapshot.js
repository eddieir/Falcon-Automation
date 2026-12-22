"use strict";
/**
 * Owner-authored row: a markup-only snapshot of the owner's own deployed site
 * (eddieir/AI-agency). The live page changes over time, so the committed
 * snapshot, not the site, is the frozen artifact.
 *   node scripts/benchmark/external/fetch-owner-snapshot.js
 */
const fs = require("node:fs");
const path = require("node:path");
const { strip } = require("./strip-markup.js");
const dir = path.join(__dirname, "..", "..", "..", "tests", "fixtures", "external-benchmark");
const { url } = JSON.parse(fs.readFileSync(path.join(dir, "owner-subject.json"), "utf8")).subject;
(async () => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const html = strip(await res.text());
  fs.writeFileSync(path.join(dir, "snapshots-owner", "axon-radar.html"), html);
  console.log(`axon-radar: ${html.length} bytes`);
})().catch((e) => { console.error(e.message); process.exit(1); });
