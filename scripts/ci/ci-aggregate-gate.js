"use strict";

/**
 * Aggregate-gate CLI used by the GitHub template's `aggregate` job (#95,
 * E5/E8). Walks a downloaded-artifacts directory, resolves each expected
 * shard's path through SafeFs/artifact-identity (rejecting traversal,
 * collision and adversarial names), and exits non-zero unless every
 * expected shard is present with readable evidence.
 *
 * This process never treats missing, mismatched, or stale evidence as a
 * pass: any shard whose directory is absent, unreadable, or outside the
 * identity-keyed path is a FAIL for the whole run. Partial coverage (some
 * shards present, others missing) is FAIL, not a lesser-severity "partial
 * success" — see docs/ci/README.md.
 *
 * Exit codes: 0 = all expected shards present and readable; 1 = usage
 * error; 2 = gate failed (missing/invalid shard evidence).
 */

const fs = require("fs");
const path = require("path");
const { resolveArtifactPath, ArtifactIdentityError } = require("./artifact-identity");
const { SafeFsError } = require("../../src/core/parallel/SafeFs");

// Every real shard produced by the templates copies `reports/.` into its
// identity-keyed directory, and every real falcon.js run writes this file
// (ReportManager). An empty (or otherwise evidence-less) directory is not a
// present shard -- it is indistinguishable from an upload step that ran but
// found nothing to stage, so treating the bare directory as "present" would
// let that case pass as an all-clear. Requiring this specific file closes
// that gap.
const EVIDENCE_FILE = "test-report.json";

function parseArgs(argv) {
    const out = {};
    for (const a of argv) {
        const m = /^--([a-zA-Z-]+)=(.*)$/.exec(a);
        if (m) out[m[1]] = m[2];
    }
    return out;
}

/** Pure: given identity + options, decide pass/fail per shard. Exported for tests. */
function checkShards({ artifactsRoot, project, run, commit, expectedShards, exists }) {
    const results = [];
    for (let i = 1; i <= expectedShards; i++) {
        const shard = `shard-${i}`;
        try {
            const p = resolveArtifactPath(artifactsRoot, { project, run, commit, shard });
            const evidencePath = path.join(p, EVIDENCE_FILE);
            const present = exists(evidencePath);
            results.push({ shard, path: evidencePath, ok: present, reason: present ? "OK" : "MISSING" });
        } catch (err) {
            if (err instanceof ArtifactIdentityError || err instanceof SafeFsError) {
                results.push({ shard, ok: false, reason: `IDENTITY_INVALID:${err.code}` });
            } else {
                throw err;
            }
        }
    }
    const ok = results.length > 0 && results.every((r) => r.ok);
    return { ok, results };
}

function main() {
    const args = parseArgs(process.argv.slice(2));
    const { project, run, commit, dir } = args;
    const expectedShards = Number.parseInt(args["expected-shards"], 10);

    if (!project || !run || !commit || !dir || !Number.isInteger(expectedShards) || expectedShards < 1) {
        process.stderr.write("usage: ci-aggregate-gate.js --project=P --run=R --commit=C --expected-shards=N --dir=D\n");
        process.exit(1);
        return;
    }

    const outcome = checkShards({
        artifactsRoot: dir,
        project,
        run,
        commit,
        expectedShards,
        exists: (p) => {
            try {
                return fs.statSync(p).isFile();
            } catch {
                return false;
            }
        },
    });

    for (const r of outcome.results) {
        process.stdout.write(`${r.shard}: ${r.ok ? "OK" : "FAIL"} (${r.reason})\n`);
    }

    if (!outcome.ok) {
        process.stderr.write("aggregate gate FAILED: missing or invalid shard evidence\n");
        process.exit(2);
        return;
    }
    process.stdout.write("aggregate gate PASSED\n");
    process.exit(0);
}

if (require.main === module) {
    main();
}

module.exports = { checkShards, parseArgs };
