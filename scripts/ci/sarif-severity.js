"use strict";

/**
 * Pure SARIF severity evaluation for the Dependabot CodeQL gate (#137).
 *
 * A result BLOCKS when, and only when, it is not suppressed and either:
 *   - a numeric security-severity is known and >= minSecuritySeverity (default 7.0, "high"), or
 *   - no numeric severity is known and level is "error", or
 *   - neither severity nor level is known (conservative: unknown blocks).
 * "warning" and "note" without a qualifying score are reported, not blocking.
 * Suppressed results (SARIF `suppressions` with status absent or "accepted",
 * e.g. dismissed alerts) are counted separately and never block.
 * Missing/empty/malformed SARIF input is a FAIL (analysis cannot be proven).
 */

const DEFAULT_MIN = 7.0;

function num(v) {
    const n = typeof v === "string" ? parseFloat(v) : v;
    return typeof n === "number" && Number.isFinite(n) ? n : null;
}

function isSuppressed(r) {
    return Array.isArray(r.suppressions) && r.suppressions.some((s) => s && typeof s === "object" && (!s.status || s.status === "accepted"));
}

function evaluateSarif(text, opts = {}) {
    const min = num(opts.minSecuritySeverity) ?? DEFAULT_MIN;
    const empty = { blocking: 0, reported: 0, suppressed: 0, findings: [] };
    if (typeof text !== "string" || text.trim() === "") {
        return { verdict: "FAIL", reason: "MISSING_SARIF", ...empty };
    }
    let doc;
    try { doc = JSON.parse(text); } catch { return { verdict: "FAIL", reason: "MALFORMED_SARIF", ...empty }; }
    if (!doc || typeof doc !== "object" || !Array.isArray(doc.runs) || doc.runs.length === 0) {
        return { verdict: "FAIL", reason: "NO_RUNS", ...empty };
    }
    const out = { ...empty, findings: [] };
    for (const run of doc.runs) {
        const rules = new Map();
        for (const rule of (run && run.tool && run.tool.driver && run.tool.driver.rules) || []) rules.set(rule.id, rule);
        for (const r of (run && run.results) || []) {
            if (!r || typeof r !== "object") { out.findings.push({ ruleId: null, level: null, securitySeverity: null, blocking: true }); out.blocking++; continue; }
            if (isSuppressed(r)) { out.suppressed++; continue; }
            const rule = rules.get(r.ruleId) || {};
            const sev = num(r.properties && r.properties["security-severity"]) ?? num(rule.properties && rule.properties["security-severity"]);
            const level = r.level || (rule.defaultConfiguration && rule.defaultConfiguration.level) || null;
            let blocks;
            if (sev !== null) blocks = sev >= min;
            else if (level) blocks = level === "error";
            else blocks = true;
            out.findings.push({ ruleId: r.ruleId || null, level, securitySeverity: sev, blocking: blocks });
            if (blocks) out.blocking++; else out.reported++;
        }
    }
    return { verdict: out.blocking > 0 ? "FAIL" : "PASS", reason: out.blocking > 0 ? "BLOCKING_FINDINGS" : "NO_BLOCKING_FINDINGS", ...out };
}

if (require.main === module) {
    const fs = require("fs");
    const path = require("path");
    const dir = process.argv[2] || "sarif-results";
    const min = process.env.SARIF_MIN_SECURITY_SEVERITY;
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".sarif")) : [];
    if (files.length === 0) { process.stderr.write("::error::No SARIF produced; analysis did not complete\n"); process.exit(1); }
    let failed = false;
    for (const f of files) {
        const r = evaluateSarif(fs.readFileSync(path.join(dir, f), "utf8"), { minSecuritySeverity: min });
        process.stdout.write(`${f}: ${r.verdict} ${r.reason} blocking=${r.blocking} reported=${r.reported} suppressed=${r.suppressed}\n`);
        for (const x of r.findings) process.stdout.write(`  ${x.blocking ? "BLOCK" : "report"} ${x.ruleId} level=${x.level} sev=${x.securitySeverity}\n`);
        if (r.verdict !== "PASS") { failed = true; process.stderr.write(`::error::${f}: ${r.reason}\n`); }
    }
    process.exit(failed ? 1 : 0);
}

module.exports = { evaluateSarif, DEFAULT_MIN };
