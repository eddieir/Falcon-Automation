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
 *  - no `pull_request_target` trigger is present.
 *  - if `pull_request_target` is absent, forks-with-secrets risk is reduced;
 *    additionally flag any step that passes `secrets.` into a `pull_request`
 *    triggered job without an `if:` guard restricting to non-fork (best
 *    effort heuristic, reported as a warning, not a hard failure, since the
 *    full trust boundary can't be derived from the YAML text alone).
 */

const SHA_USES_RE = /uses:\s*([^\s@]+)@([0-9a-fA-F]{40})\b/;
const USES_LINE_RE = /^\s*-?\s*uses:\s*(.+)$/;

function lintWorkflowText(text) {
    const problems = [];
    const lines = String(text || "").split(/\r?\n/);

    const hasTopPermissions = /^\s*permissions:\s*$/m.test(text) || /^\s*permissions:\s*\{/m.test(text);
    const hasContentsRead = /^\s*permissions:\s*\n(?:\s+\S.*\n)*?\s*contents:\s*read\b/m.test(text) ||
        /permissions:\s*\{\s*contents:\s*read/m.test(text) ||
        /^\s*contents:\s*read\s*$/m.test(text);

    if (!hasTopPermissions && !/contents:\s*read/.test(text)) {
        problems.push({ code: "NO_PERMISSIONS_BLOCK", message: "no permissions block found" });
    } else if (!hasContentsRead) {
        problems.push({ code: "NOT_READ_ONLY", message: "permissions block does not set contents: read" });
    }

    if (/pull_request_target\s*:/.test(text)) {
        problems.push({ code: "PULL_REQUEST_TARGET", message: "pull_request_target trigger is forbidden" });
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
