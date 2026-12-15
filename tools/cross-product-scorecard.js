#!/usr/bin/env node
"use strict";

/**
 * Cross-product scorecard (#102).
 *
 * Ingests per-tool raw result JSON (tool, version, date, environment, cost,
 * outcomes — the record shape already defined by
 * `scripts/benchmark/competitive-score.js`) and renders a scorecard
 * (markdown and JSON) per
 * docs/research/competitive-benchmark-protocol.md and
 * docs/research/cross-product-benchmark-status.md.
 *
 * Rules enforced here (never silently relaxed):
 *   - A tool's provenance (version, run date, environment, fixture
 *     revision, cost) must be disclosed before its results are scored.
 *     An entry missing any of these is rejected outright — it is never
 *     scored as if the gap did not matter.
 *   - A tool with no results is reported as `NOT TESTED`, never as 0.
 *     Katalon, Testim, mabl and Healenium are listed `NOT TESTED` by
 *     default when the input does not mention them, per the status doc.
 *   - Every scored tool's `fixtureRevision` is shown next to its numbers.
 *     Tools run on different fixture revisions are never silently merged
 *     into one row; each keeps its own disclosed revision and a note
 *     flags that cross-revision rows are not directly comparable.
 *
 * Usage: node tools/cross-product-scorecard.js results.json [--out scorecard.md]
 * Exit codes: 0 scored, 2 invalid input.
 */

const fs = require("node:fs");
const path = require("node:path");
const { score, InvalidRecordError } = require("../scripts/benchmark/competitive-score");

class ScorecardError extends Error {}

const REQUIRED_TOOL_FIELDS = Object.freeze(["tool", "toolVersion", "date", "environment", "fixtureRevision", "costUsd"]);

// Tools the protocol names but that need an account/trial/credentials the
// owner has not approved. Listed NOT TESTED by default so their absence is
// never mistaken for silence; overridden only if the input itself reports
// results for one of them.
const DEFAULT_NOT_TESTED = Object.freeze([
  { tool: "Katalon", reason: "No run; needs account or trial (owner decision)" },
  { tool: "Testim", reason: "No run; needs account or trial (owner decision)" },
  { tool: "mabl", reason: "No run; needs account or trial (owner decision)" },
  { tool: "Healenium", reason: "No run; excluded by protocol" },
]);

/** Validate one `tools[]` entry's disclosure fields. Throws ScorecardError on any gap. */
function validateToolEntry(entry, index) {
  const at = `tools[${index}]`;
  if (!entry || typeof entry !== "object") throw new ScorecardError(`${at} is not an object`);
  for (const field of REQUIRED_TOOL_FIELDS) {
    if (entry[field] === undefined || entry[field] === null || entry[field] === "") {
      throw new ScorecardError(
        `${at} ("${entry.tool || "unknown tool"}") is missing required disclosure field "${field}" — ` +
        `version/date/environment/fixtureRevision/cost must be disclosed before results are scored`
      );
    }
  }
  if (typeof entry.costUsd !== "number" || entry.costUsd < 0) {
    throw new ScorecardError(`${at} ("${entry.tool}") costUsd must be a non-negative number`);
  }
  if (!Array.isArray(entry.records) || entry.records.length === 0) {
    throw new ScorecardError(`${at} ("${entry.tool}") must include at least one record, or omit the entry to report it NOT TESTED`);
  }
}

/**
 * Build the scorecard: validates every tool entry's disclosures, scores its
 * records via the existing protocol scorer, and fills in NOT TESTED rows
 * for every default tool (and any `notTested` entries the caller lists)
 * that the input does not otherwise cover.
 */
function buildScorecard(input, { weights } = {}) {
  if (!input || typeof input !== "object") throw new ScorecardError("input must be an object");
  const toolEntries = Array.isArray(input.tools) ? input.tools : [];

  toolEntries.forEach(validateToolEntry);

  const seenNames = new Set();
  for (const entry of toolEntries) {
    if (seenNames.has(entry.tool)) throw new ScorecardError(`duplicate tool entry "${entry.tool}" — one entry per tool`);
    seenNames.add(entry.tool);
  }

  const rows = toolEntries.map((entry) => {
    const records = entry.records.map((r) => ({ ...r, tool: entry.tool, toolVersion: entry.toolVersion }));
    const scored = score(records, { weights });
    // One tool/version/mode combination per input entry is expected; a
    // caller mixing modes under one entry still gets every mode back.
    return {
      tool: entry.tool,
      toolVersion: entry.toolVersion,
      date: entry.date,
      environment: entry.environment,
      fixtureRevision: entry.fixtureRevision,
      costUsd: entry.costUsd,
      status: "RUN",
      modes: scored,
    };
  });

  const explicitNotTested = Array.isArray(input.notTested) ? input.notTested : [];
  const notTestedNames = new Set([...explicitNotTested.map((e) => e.tool), ...DEFAULT_NOT_TESTED.map((e) => e.tool)]);
  const notTestedRows = [];
  for (const name of notTestedNames) {
    if (seenNames.has(name)) continue; // the input actually tested it — never override with NOT TESTED
    const fromExplicit = explicitNotTested.find((e) => e.tool === name);
    const fromDefault = DEFAULT_NOT_TESTED.find((e) => e.tool === name);
    notTestedRows.push({ tool: name, status: "NOT TESTED", reason: (fromExplicit && fromExplicit.reason) || (fromDefault && fromDefault.reason) || "No run recorded" });
  }
  notTestedRows.sort((a, b) => a.tool.localeCompare(b.tool));

  // Fixture-revision disclosure note: every distinct revision actually run,
  // sorted, so a reader can see at a glance whether every scored tool
  // shares one revision or not — never silently merged into one row.
  const fixtureRevisions = [...new Set(rows.map((r) => r.fixtureRevision))].sort();

  return {
    generatedAt: new Date().toISOString(),
    rows: [...rows].sort((a, b) => a.tool.localeCompare(b.tool)),
    notTestedRows,
    fixtureRevisions,
    comparable: fixtureRevisions.length <= 1,
  };
}

function _fmtRate(r) {
  if (!r || r.value === null || r.value === undefined) return "N/A";
  return `${r.numerator}/${r.denominator}`;
}

/** Render the scorecard as markdown. Never names a winner; every row discloses its own provenance. */
function renderMarkdown(scorecard) {
  const lines = [];
  lines.push("# Cross-product scorecard");
  lines.push("");
  lines.push(`Generated: ${scorecard.generatedAt}`);
  lines.push("");
  if (!scorecard.comparable) {
    lines.push(
      `**Note:** scored tools ran on different fixture revisions (${scorecard.fixtureRevisions.join(", ")}). ` +
      "Rows below are not directly comparable to each other; each discloses its own revision."
    );
    lines.push("");
  }
  lines.push("| Tool | Version | Mode | Date | Environment | Fixture revision | Cost (USD) | Healing precision | False green | Correct refusal | Status |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|");
  for (const row of scorecard.rows) {
    for (const group of row.modes) {
      const metrics = group.status === "SCORED" ? group : null;
      lines.push(
        `| ${row.tool} | ${row.toolVersion} | ${group.mode} | ${row.date} | ${row.environment} | ${row.fixtureRevision} | ${row.costUsd} | ` +
        `${metrics ? _fmtRate(metrics.healingPrecision) : "N/A"} | ${metrics ? _fmtRate(metrics.falseGreenRate) : "N/A"} | ` +
        `${metrics ? _fmtRate(metrics.correctRefusalRate) : "N/A"} | ${group.status} |`
      );
    }
  }
  for (const row of scorecard.notTestedRows) {
    lines.push(`| ${row.tool} | — | — | — | — | — | — | N/A | N/A | N/A | NOT TESTED (${row.reason}) |`);
  }
  lines.push("");
  return lines.join("\n");
}

function main(argv) {
  const file = argv[2];
  if (!file) {
    process.stderr.write("usage: cross-product-scorecard.js results.json [--out scorecard.md]\n");
    return 2;
  }
  const outIdx = argv.indexOf("--out");
  const outPath = outIdx !== -1 ? argv[outIdx + 1] : null;
  try {
    const input = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
    const scorecard = buildScorecard(input, { weights: input.weights });
    const markdown = renderMarkdown(scorecard);
    process.stdout.write(JSON.stringify(scorecard, null, 2) + "\n");
    if (outPath) {
      fs.writeFileSync(path.resolve(outPath), markdown, "utf8");
      process.stderr.write(`Markdown scorecard written to ${outPath}\n`);
    }
    return 0;
  } catch (err) {
    if (err instanceof ScorecardError || err instanceof InvalidRecordError) {
      process.stderr.write(`invalid scorecard input: ${err.message}\n`);
      return 2;
    }
    process.stderr.write(`invalid scorecard input: ${String(err.message).replace(/[^\x20-\x7E]/g, "?").slice(0, 200)}\n`);
    return 2;
  }
}

module.exports = { buildScorecard, renderMarkdown, validateToolEntry, ScorecardError, DEFAULT_NOT_TESTED, REQUIRED_TOOL_FIELDS };
if (require.main === module) process.exitCode = main(process.argv);
