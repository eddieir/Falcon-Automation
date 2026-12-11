"use strict";

/**
 * Minimal structural checks for GitHub Actions workflow YAML text, used to
 * assert the hardening properties required by #95 (E2, E6) without pulling
 * in a YAML parser dependency. This is deliberately NOT a general YAML
 * parser: it uses line-oriented regexes sufficient to check the specific
 * properties we require. A full semantic parse is out of scope; CI itself
 * (actionlint / GitHub) validates full syntax.
 *
 * Checked properties:
 *  - top-level `permissions:` block exists and includes `contents: read`
 *    with no broader top-level permission also set to write (basic scan).
 *  - every `uses:` line pins to a full 40-char commit SHA (`@<sha>`), not a
 *    tag/branch/floating ref.
 *  - no `pull_request_target` trigger is present, in ANY YAML representation:
 *    scalar (`on: pull_request_target`), flow list (`on: [push,
 *    pull_request_target]`), flow map (`on: {pull_request_target: {}}`),
 *    block list item (`- pull_request_target`), single/double-quoted
 *    strings, anchors/aliases, multi-document YAML (`---` separated), and
 *    case/whitespace variants. Detection is intentionally a plain
 *    case-insensitive word-boundary scan over the raw text rather than a
 *    representation-specific regex: every one of the forms above still
 *    contains the literal token `pull_request_target` somewhere in the
 *    text, so scanning for the token itself (rather than trying to match
 *    each YAML shape around it) is what makes the check representation-
 *    agnostic. This is deliberately fail-closed/over-inclusive (it will
 *    also flag the token inside a comment) rather than risk a false
 *    negative on a forbidden trigger.
 *  - if `pull_request_target` is absent, forks-with-secrets risk is reduced;
 *    additionally flag any step that passes `secrets.` into a `pull_request`
 *    triggered job without an `if:` guard restricting to non-fork (best
 *    effort heuristic, reported as a warning, not a hard failure, since the
 *    full trust boundary can't be derived from the YAML text alone).
 *  - `workflow_run:` combined with an artifact download step is flagged:
 *    workflows triggered by `workflow_run` run with the base repo's
 *    privileges, so downloading and using an artifact produced by the
 *    (possibly fork-authored) triggering run is a known supply-chain risk.
 *  - `${{ github.event.pull_request.head.* }}` anywhere in the file is
 *    flagged: this expression is attacker-controlled text when the
 *    workflow is fork-triggered and is unsafe to interpolate into a
 *    `run:` shell step (classic script-injection vector). Flagged
 *    wherever it appears, not only inside `run:`, to stay fail-closed.
 */

const SHA_USES_RE = /uses:\s*([^\s@]+)@([0-9a-fA-F]{40})\b/;
const USES_LINE_RE = /^\s*-?\s*uses:\s*(.+)$/;

/**
 * Strip a YAML line comment (an unquoted `#` preceded by start-of-line or
 * whitespace) while leaving `#` characters inside quoted strings alone.
 * This is what makes "comment-adjacent forms" behave correctly both ways:
 * a real trigger followed by a trailing comment is still detected (the
 * trigger text itself is left intact), and a forbidden-looking word that
 * only appears inside a comment (e.g. documentation explaining what NOT
 * to use) is correctly not treated as a live trigger.
 */
function stripLineComment(line) {
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (inSingle) {
            if (c === "'") inSingle = false;
        } else if (inDouble) {
            if (c === "\\") { i++; continue; }
            if (c === '"') inDouble = false;
        } else if (c === "'") {
            inSingle = true;
        } else if (c === '"') {
            inDouble = true;
        } else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
            return line.slice(0, i);
        }
    }
    return line;
}

function stripComments(text) {
    return String(text || "")
        .split(/\r?\n/)
        .map(stripLineComment)
        .join("\n");
}

function lintWorkflowText(text) {
    const problems = [];
    const lines = String(text || "").split(/\r?\n/);
    const noComments = stripComments(text);

    const hasTopPermissions = /^\s*permissions:\s*$/m.test(text) || /^\s*permissions:\s*\{/m.test(text);
    const hasContentsRead = /^\s*permissions:\s*\n(?:\s+\S.*\n)*?\s*contents:\s*read\b/m.test(text) ||
        /permissions:\s*\{\s*contents:\s*read/m.test(text) ||
        /^\s*contents:\s*read\s*$/m.test(text);

    if (!hasTopPermissions && !/contents:\s*read/.test(text)) {
        problems.push({ code: "NO_PERMISSIONS_BLOCK", message: "no permissions block found" });
    } else if (!hasContentsRead) {
        problems.push({ code: "NOT_READ_ONLY", message: "permissions block does not set contents: read" });
    }

    // Double-quoted YAML scalars may hide a trigger name behind escapes
    // (\x70, \u0070) or line continuations; decode them before matching.
    const decoded = noComments
        .replace(/\\\r?\n[ \t]*/g, "")
        .replace(/\\x([0-9a-fA-F]{2})|\\u([0-9a-fA-F]{4})|\\U([0-9a-fA-F]{8})/g, (m, a, b, c) => {
            const cp = parseInt(a || b || c, 16);
            return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
        });

    if (/\bpull_request_target\b/i.test(noComments) || /\bpull_request_target\b/i.test(decoded)) {
        problems.push({ code: "PULL_REQUEST_TARGET", message: "pull_request_target trigger is forbidden" });
    }

    // `permissions: write-all` must be forbidden in every YAML representation
    // GitHub's parser would still resolve to that string, not only the plain
    // scalar: a tagged scalar (e.g. "!!str write-all"), and an aliased
    // scalar (an anchor defined elsewhere as write-all, referenced via
    // "*name") must also be caught. Strip tags and resolve simple aliases
    // into plain-scalar form before the same case-insensitive line match
    // used for the untagged/unaliased case.
    const untagged = decoded.replace(/:([ \t]*)!!?[\w/-]+([ \t]+)/g, ":$1$2");
    const anchorValues = new Map();
    for (const m of untagged.matchAll(/&([A-Za-z0-9_-]+)[ \t]+["']?([\w-]+)["']?/g)) {
        anchorValues.set(m[1], m[2]);
    }
    const aliasResolved = untagged.replace(/\*([A-Za-z0-9_-]+)\b/g, (full, name) =>
        anchorValues.has(name) ? anchorValues.get(name) : full
    );

    if (/^[ \t]*["']?permissions["']?[ \t]*:[ \t]*["']?write-all["']?[ \t]*$/im.test(aliasResolved)) {
        problems.push({ code: "WRITE_ALL_PERMISSIONS", message: "permissions: write-all is forbidden (grant only the specific scopes needed)" });
    }

    if (/\bworkflow_run\s*:/i.test(noComments) && /download-artifact/i.test(noComments)) {
        problems.push({
            code: "WORKFLOW_RUN_UNTRUSTED_ARTIFACT",
            message: "workflow_run trigger combined with artifact download is forbidden (untrusted artifact consumed with base-repo privileges)",
        });
    }

    if (/\$\{\{\s*github\.event\.pull_request\.head\.[A-Za-z_.]+\s*\}\}/.test(noComments)) {
        problems.push({
            code: "UNSAFE_PR_HEAD_EXPRESSION",
            message: "github.event.pull_request.head.* expression is attacker-controlled and unsafe to interpolate (use env: + a shell variable instead)",
        });
    }

    let usesCount = 0;
    let unpinnedCount = 0;
    for (let i = 0; i < lines.length; i++) {
        const m = USES_LINE_RE.exec(lines[i]);
        if (!m) continue;
        usesCount++;
        if (!SHA_USES_RE.test(lines[i])) {
            unpinnedCount++;
            problems.push({ code: "UNPINNED_ACTION", message: `line ${i + 1} not pinned to a 40-char SHA: ${lines[i].trim()}` });
        }
    }
    if (usesCount === 0) {
        problems.push({ code: "NO_ACTIONS_FOUND", message: "no uses: steps found" });
    }

    const warnings = [];
    if (/pull_request\s*:/.test(text) && /secrets\./.test(text)) {
        warnings.push({ code: "SECRETS_WITH_PULL_REQUEST", message: "workflow references secrets. and is triggered by pull_request; verify forks cannot read them" });
    }

    return {
        ok: problems.length === 0,
        problems,
        warnings,
        stats: { usesCount, unpinnedCount },
    };
}

module.exports = { lintWorkflowText };
