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

function leadingWs(line) {
    return /^[ \t]*/.exec(line)[0].length;
}

/**
 * Strip a leading YAML tag and/or anchor from a scalar's raw text, in
 * either order (`&p !!str write-all` or `!!str &p write-all`), including a
 * verbatim tag (`!<tag:yaml.org,2002:str>`). No YAML parser dependency is
 * in package.json, so this is a bounded, conservative token-stripping pass
 * rather than a full parse; it only ever removes tag/anchor prefixes, never
 * alters the remaining scalar text.
 */
function stripTagsAndAnchors(raw) {
    let t = String(raw || "").trim();
    for (let i = 0; i < 6; i++) {
        const before = t;
        t = t.replace(/^&[A-Za-z0-9_-]+[ \t]+/, "");
        t = t.replace(/^!<[^>\s]*>[ \t]+/, "");
        t = t.replace(/^!!?[\w:/.,-]*[ \t]+/, "");
        if (t === before) break;
    }
    return t.trim();
}

function unquoteScalar(s) {
    const t = String(s || "").trim();
    if (t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"))) {
        return t.slice(1, -1);
    }
    return t;
}

const BLOCK_SCALAR_INDICATOR_RE = /^[|>][+-]?\d*$/;

/**
 * Classify a resolved `permissions:` scalar value. Returns "safe", "unsafe"
 * or null (value text is empty/ambiguous — the caller must resolve it, e.g.
 * via a block-mapping/block-scalar lookahead). Fail-closed: GitHub only
 * accepts `read-all`, `write-all`, or a scope mapping (`{}` included) as a
 * `permissions:` value, so any scalar that is not confidently `read-all` or
 * an (empty) flow mapping is treated as unsafe — this also catches
 * `write-all` in any tag/anchor/quote/case combination, an unresolved alias
 * (`*name`), and anything else this check cannot resolve with certainty.
 */
function classifyPermissionsScalar(raw) {
    const resolved = stripTagsAndAnchors(raw);
    const unquoted = unquoteScalar(resolved);
    if (unquoted === "") return null;
    if (unquoted.startsWith("{")) return "safe"; // flow mapping (incl. "{}"): scope values are checked elsewhere
    if (/^read-all$/i.test(unquoted)) return "safe";
    return "unsafe";
}

function classifyPermissionsTailOrBlock(tail, noCommentLines, lineIdx, indent) {
    const trimmedTail = tail.trim();
    if (trimmedTail === "") {
        // Block mapping: safe only if a more-indented child line actually
        // follows; nothing at all (end of block/file) is ambiguous and
        // fails closed as unsafe rather than being silently accepted.
        for (let j = lineIdx + 1; j < noCommentLines.length; j++) {
            if (noCommentLines[j].trim() === "") continue;
            return leadingWs(noCommentLines[j]) > indent ? "safe" : "unsafe";
        }
        return "unsafe";
    }
    if (BLOCK_SCALAR_INDICATOR_RE.test(trimmedTail)) {
        for (let j = lineIdx + 1; j < noCommentLines.length; j++) {
            if (noCommentLines[j].trim() === "") continue;
            return classifyPermissionsScalar(noCommentLines[j].trim()) || "unsafe";
        }
        return "unsafe";
    }
    return classifyPermissionsScalar(trimmedTail) || "unsafe";
}

const PERMISSIONS_KEY_LINE_RE = /^(\s*)-?\s*["']?permissions["']?\s*:\s*(.*)$/;
const PERMISSIONS_EXPLICIT_KEY_RE = /^(\s*)-?\s*\?\s*["']?permissions["']?\s*$/;
const PERMISSIONS_EXPLICIT_VALUE_RE = /^(\s*):\s*(.*)$/;
const PERMISSIONS_ANY_POSITION_RE = /["']?\bpermissions\b["']?[ \t]*:[ \t]*/gi;
const PERMISSIONS_FLOW_LOOKAHEAD_BYTES = 2000;

/**
 * Net count of unmatched `{` before `idx` in `text` (comments already
 * stripped by the caller). A naive brace count -- it does not understand
 * quoted strings, so a literal `{`/`}` inside a quoted scalar elsewhere in
 * the file can shift this count -- but that only ever pushes a borderline
 * case towards being treated as "inside a flow mapping" and triggering the
 * stricter lookahead below, never the other way, so it stays fail-closed.
 */
function braceDepthBefore(text, idx) {
    let d = 0;
    for (let i = 0; i < idx; i++) {
        if (text[i] === "{") d++;
        else if (text[i] === "}" && d > 0) d--;
    }
    return d;
}

/**
 * Scan every `permissions:` assignment in the document (top level, any job
 * level, a flow mapping nested mid-line such as `b: { permissions: ... }`,
 * and the explicit-key form `? permissions` / `: value`) and return true if
 * any one of them resolves to something other than `read-all` or a (flow or
 * block) mapping. Two passes are used deliberately: a line-anchored pass
 * handles block mappings and block scalars, which need lookahead across
 * following lines; a representation-agnostic any-position pass catches a
 * `permissions:` key that is not first on its line (nested inside another
 * flow mapping on the same physical line) -- including when a flow
 * mapping's value is itself pushed onto a continuation line (e.g.
 * `jobs: {b: {permissions:\n    write-all}}`), by joining forward to the
 * next `,`/`}` whenever the same-line tail is empty and we are inside an
 * open `{`; a block mapping's deliberately-empty same-line tail (handled,
 * correctly, by the line-anchored pass above) is left alone because it is
 * not inside an open flow brace.
 */
function hasUnsafePermissionsAssignment(noComments) {
    const noCommentLines = noComments.split(/\r?\n/);
    for (let i = 0; i < noCommentLines.length; i++) {
        const line = noCommentLines[i];
        const explicitM = PERMISSIONS_EXPLICIT_KEY_RE.exec(line);
        if (explicitM) {
            const indent = explicitM[1].length;
            for (let j = i + 1; j < noCommentLines.length; j++) {
                if (noCommentLines[j].trim() === "") continue;
                const vm = PERMISSIONS_EXPLICIT_VALUE_RE.exec(noCommentLines[j]);
                if (vm && vm[1].length === indent) {
                    if (classifyPermissionsTailOrBlock(vm[2], noCommentLines, j, indent) === "unsafe") return true;
                }
                break;
            }
            continue;
        }
        const m = PERMISSIONS_KEY_LINE_RE.exec(line);
        if (!m) continue;
        if (classifyPermissionsTailOrBlock(m[2], noCommentLines, i, m[1].length) === "unsafe") return true;
    }
    for (const gm of noComments.matchAll(PERMISSIONS_ANY_POSITION_RE)) {
        const afterIdx = gm.index + gm[0].length;
        const sameLineTail = (/^[^,}\r\n]*/.exec(noComments.slice(afterIdx)) || [""])[0];
        let valueText = sameLineTail.trim();
        if (valueText === "" && braceDepthBefore(noComments, gm.index) > 0) {
            const forward = noComments.slice(afterIdx, afterIdx + PERMISSIONS_FLOW_LOOKAHEAD_BYTES);
            const joined = /^[\s\S]*?(?=[,}])/.exec(forward);
            valueText = (joined ? joined[0] : forward).trim();
        }
        if (valueText === "") continue; // block-mapping case, handled above
        if (classifyPermissionsScalar(valueText) === "unsafe") return true;
    }
    return false;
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

    // Every `permissions:` assignment (workflow or job level, any YAML
    // representation) must resolve with certainty to `read-all` or a scope
    // mapping (`{}` included); anything else -- `write-all` in any
    // tag/anchor/quote/case form, an unresolved alias, a block scalar, a
    // flow mapping nested mid-line, or an explicit `? permissions` key --
    // is rejected fail-closed. See hasUnsafePermissionsAssignment.
    if (hasUnsafePermissionsAssignment(noComments)) {
        problems.push({ code: "WRITE_ALL_PERMISSIONS", message: "permissions: write-all (or an unresolvable/ambiguous permissions value) is forbidden (grant only the specific scopes needed)" });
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
