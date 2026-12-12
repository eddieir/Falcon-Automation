"use strict";

/**
 * Structural checks for GitHub Actions workflow YAML text, used to assert
 * the hardening properties required by #95 (E2, E6). Permissions and
 * `uses:` analysis are built on a real YAML parser (`yaml`, declared as a
 * devDependency) rather than a hand-written YAML-subset parser: the
 * previous line-oriented/structural-regex approach either had to
 * special-case every representation (tags, anchors, flow mappings split
 * across lines, ...) or risked silently losing its place after a block
 * sequence/scalar and missing a trailing `permissions: write-all` -- and it
 * could also reject perfectly valid, safe YAML (e.g. a compact `- uses:`
 * sequence item at the same indentation as its `steps:` key) as
 * "unsupported". Delegating the actual grammar to a real parser removes
 * both classes of bug while keeping the same fail-closed posture: any
 * parse error, parse warning, duplicate key, multiple YAML documents,
 * oversize input, excessive alias/anchor expansion, or a lone `\r` not
 * followed by `\n` makes the whole document UNSUPPORTED_YAML_CONSTRUCT (and
 * therefore also WRITE_ALL_PERMISSIONS, since an unparseable permissions
 * block cannot be proven safe). CI itself (actionlint / GitHub) validates
 * full syntax; this module only needs to be fail-closed on the specific
 * properties below.
 *
 * Checked properties:
 *  - top-level `permissions:` block exists and includes `contents: read`
 *    with no broader top-level permission also set to write (basic scan).
 *  - every `uses:` step resolves (via the YAML tree) to a value pinned to a
 *    full 40-char commit SHA (`@<sha>`), not a tag/branch/floating ref.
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

const YAML = require("yaml");

const SHA_USES_RE = /^[^\s@]+@([0-9a-fA-F]{40})$/;

/**
 * Strip a YAML line comment (an unquoted `#` preceded by start-of-line or
 * whitespace) while leaving `#` characters inside quoted strings alone.
 * Used only by the checks below that still operate on raw text (trigger
 * scanning, secrets warning); the YAML-based permissions/uses analysis
 * lets the real parser handle comments itself.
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

/**
 * --- YAML-based permissions and `uses:` analysis (#95 P2 follow-up) -------
 *
 * `yaml` is declared as a devDependency (exact version pinned) and used
 * here via `YAML.parseAllDocuments` to build a real Document/AST tree
 * (YAMLMap/YAMLSeq/Scalar/Alias/Pair nodes, with anchors and `<<` merge
 * keys preserved as structure rather than pre-resolved), which is then
 * walked to classify every `permissions:` assignment and every `uses:`
 * step in the file. Any of the following makes the WHOLE document
 * UNSUPPORTED_YAML_CONSTRUCT (default-deny, not an ever-growing exploit
 * list), independent of whether the permissions-specific heuristic below
 * could reason about the construct:
 *  - the input exceeds the byte bound (kept from the previous
 *    implementation; a cheap guard before invoking the parser at all);
 *  - a lone `\r` not followed by `\n` appears anywhere (old Mac line
 *    endings / a line-ending confusion attack);
 *  - the parser throws, reports any error (including duplicate keys --
 *    `uniqueKeys` is on), or reports any warning (warning-level ambiguity
 *    is treated as a lint problem, not merely logged);
 *  - the text contains more than one YAML document (`---` separated);
 *  - resolving the document via `toJS` with a bounded `maxAliasCount`
 *    throws (excessive alias/anchor expansion -- a billion-laughs-style
 *    resource-exhaustion attempt).
 * A parse failure or bound exceeded fails closed on permissions too: the
 * document is treated as having an unsafe permissions assignment, since an
 * unparseable file cannot be proven to grant only read access.
 */

const YAML_MAX_BYTES = 2 * 1024 * 1024;
const YAML_MAX_ALIASES = 2000;
const YAML_MAX_RESOLVE_DEPTH = 40;
// Bounds recursion depth while walking the composed tree (mapping-in-
// mapping, sequence-in-mapping, ...), independent of the parser's own
// recursion. The real parser already fails closed on pathological nesting
// (it catches its own stack-depth exhaustion and reports a parse error --
// see the 3000-nested-lines regression test), so this is defense in depth,
// not the primary bound.
const YAML_MAX_WALK_DEPTH = 500;

function isMergePair(pair) {
    const k = pair && pair.key;
    if (!YAML.isScalar(k)) return false;
    const v = k.value;
    return v === "<<" || (typeof v === "symbol" && v.description === "<<");
}

function scalarText(node) {
    return YAML.isScalar(node) ? String(node.value) : null;
}

/**
 * Resolve an alias chain down to its underlying (non-alias) node, bounded
 * by YAML_MAX_RESOLVE_DEPTH. Returns null on an unresolved anchor or if the
 * bound is exceeded -- callers treat that as unsafe/fail-closed.
 */
function resolveNode(node, doc, depth) {
    if (depth > YAML_MAX_RESOLVE_DEPTH) return null;
    if (!node) return null;
    if (!YAML.isAlias(node)) return node;
    let resolved;
    try {
        resolved = node.resolve(doc);
    } catch {
        return null;
    }
    if (!resolved) return null;
    if (YAML.isAlias(resolved)) return resolveNode(resolved, doc, depth + 1);
    return resolved;
}

/**
 * Resolve a Pair's key to its scalar text, following one alias hop if the
 * key itself is an alias (e.g. `*k: write-all` where `&k` anchors the
 * string `permissions`). Real YAML permits an alias as a mapping key; the
 * previous hand-rolled parser treated that as out of its supported subset,
 * but here it is simply resolved like any other alias use. Returns null
 * for a non-scalar (after resolution) key.
 */
function keyText(pair, doc) {
    let k = pair.key;
    if (YAML.isAlias(k)) k = resolveNode(k, doc, 0);
    return YAML.isScalar(k) ? String(k.value) : null;
}

/**
 * Case-insensitive match for a structural/policy key name (`permissions`,
 * `uses`). GitHub Actions itself only recognizes the exact lowercase key,
 * but this lint stays fail-closed/over-inclusive on a case variant (e.g.
 * `Permissions: write-all`) rather than assuming it is silently ignored.
 */
function keyIs(pair, doc, name) {
    const k = keyText(pair, doc);
    return k !== null && k.toLowerCase() === name;
}

/** Case-insensitive lookup of a key name in an effectiveMapEntries() map. */
function getCI(effMap, name) {
    for (const [k, v] of effMap) {
        if (k.toLowerCase() === name) return v;
    }
    return undefined;
}

/**
 * Resolve a map node's effective entries after applying any merge keys
 * (`<<`): entries from merge-sourced anchors are merged first (later merge
 * sources override earlier ones, per YAML merge-key semantics), then the
 * map's own explicit entries are applied on top (explicit always wins, per
 * real YAML precedence). Each effective entry is tagged `fromMerge: true`
 * when it arrived via any `<<` (even transitively, through a nested merge),
 * and `fromMerge: false` when it was written directly on this exact map --
 * callers use that distinction to apply stricter scrutiny to merge-sourced
 * permission scopes than to directly-authored ones (see
 * classifyPermissionsNode). Returns a Map<key, {value, fromMerge}>, or null
 * on a cycle/bounds/unresolved-merge-source failure.
 */
function effectiveMapEntries(mapNode, doc, seen, depth) {
    if (depth > YAML_MAX_RESOLVE_DEPTH) return null;
    if (seen.has(mapNode)) return null;
    seen.add(mapNode);
    const merged = new Map();
    for (const pair of mapNode.items) {
        if (!isMergePair(pair)) continue;
        const sources = YAML.isSeq(pair.value) ? pair.value.items : [pair.value];
        for (const src of sources) {
            const resolvedSrc = resolveNode(src, doc, 0);
            if (!resolvedSrc || !YAML.isMap(resolvedSrc)) return null; // unresolved/invalid merge source -> fail closed
            const effSrc = effectiveMapEntries(resolvedSrc, doc, seen, depth + 1);
            if (effSrc === null) return null;
            for (const [k, v] of effSrc) merged.set(k, { value: v.value, fromMerge: true });
        }
    }
    for (const pair of mapNode.items) {
        if (isMergePair(pair)) continue;
        const key = keyText(pair, doc);
        if (key !== null) merged.set(key, { value: pair.value, fromMerge: false });
    }
    return merged;
}

/**
 * Classify a resolved `permissions:` value node. Fail-closed: GitHub only
 * accepts `read-all`, `write-all`, or a scope mapping (`{}` included), so
 * any scalar that is not confidently `read-all` is "unsafe".
 *
 * For a scope mapping, an entry written *directly* on the exact map that is
 * itself the `permissions:` value is trusted as-is (matching existing
 * policy: an explicit, auditable `contents: write` right there at the
 * point of use is a legitimate least-privilege grant, not flagged here).
 * Any entry that arrived through indirection -- a merge key (`<<`) at any
 * depth, OR the `permissions:` value being an alias to a mapping defined
 * elsewhere -- is opaque at the point of use (a reviewer would have to go
 * find the anchor definition elsewhere in the file), so it is held to the
 * stricter `read`/`none`-only standard; anything else (a write scope,
 * `write-all`, unresolved) is "unsafe".
 */
function classifyPermissionsNode(rawNode, doc) {
    const viaAlias = YAML.isAlias(rawNode);
    const node = resolveNode(rawNode, doc, 0);
    if (!node) return "unsafe";
    if (YAML.isScalar(node)) {
        const v = (scalarText(node) || "").trim();
        return /^read-all$/i.test(v) ? "safe" : "unsafe";
    }
    if (!YAML.isMap(node)) return "unsafe";
    const eff = effectiveMapEntries(node, doc, new Set(), 0);
    if (eff === null) return "unsafe";
    for (const [, { value, fromMerge }] of eff) {
        if (!fromMerge && !viaAlias) continue; // directly-authored scope, defined right here: trusted as-is
        const resolved = resolveNode(value, doc, 0);
        if (!resolved || !YAML.isScalar(resolved)) return "unsafe";
        if (!/^(read|none)$/i.test((scalarText(resolved) || "").trim())) return "unsafe";
    }
    return "safe";
}

/**
 * Walk every mapping node in the tree. For each one: (1) if it has its own
 * explicit `permissions:` entry, classify it; (2) independently, if it has
 * a merge key, resolve every merge-sourced anchor (recursively through
 * their own merges) and, if that anchor's effective map itself carries a
 * `permissions:` entry, classify that too -- checked even when the current
 * map *also* has a safe explicit `permissions:` key, because a merge that
 * smuggles in an unsafe `permissions:` must not be hidden by an explicit
 * override placed alongside it (fail-closed, not YAML-precedence
 * accurate). Returns true on the first unsafe permissions value found, or
 * if the walk depth bound is exceeded.
 */
function walkForUnsafePermissions(node, doc, visited, depth) {
    if (depth > YAML_MAX_WALK_DEPTH) return true;
    if (!node || typeof node !== "object" || visited.has(node)) return false;
    visited.add(node);
    if (YAML.isMap(node)) {
        for (const pair of node.items) {
            if (!isMergePair(pair) && keyIs(pair, doc, "permissions")) {
                if (classifyPermissionsNode(pair.value, doc) === "unsafe") return true;
            }
            if (isMergePair(pair)) {
                const sources = YAML.isSeq(pair.value) ? pair.value.items : [pair.value];
                for (const src of sources) {
                    const resolved = resolveNode(src, doc, 0);
                    if (!resolved) return true; // unresolved merge source -> fail closed
                    if (YAML.isMap(resolved)) {
                        const eff = effectiveMapEntries(resolved, doc, new Set(), 0);
                        if (eff === null) return true;
                        const permEntry = getCI(eff, "permissions");
                        if (permEntry && classifyPermissionsNode(permEntry.value, doc) === "unsafe") {
                            return true;
                        }
                    }
                }
            }
        }
        for (const pair of node.items) {
            if (walkForUnsafePermissions(pair.value, doc, visited, depth + 1)) return true;
        }
    } else if (YAML.isSeq(node)) {
        for (const item of node.items) {
            if (walkForUnsafePermissions(item, doc, visited, depth + 1)) return true;
        }
    }
    return false;
}

/**
 * Walk every mapping node in the tree looking for `uses:` step entries
 * (any YAML representation the real parser accepts, including a compact
 * `- uses:` sequence item at the same indentation as its `steps:` key).
 * Merge-sourced maps are followed too, so a `uses:` hidden behind an
 * anchor merge is still checked. Populates `problems`/`counters` in place;
 * returns true if the walk depth bound was exceeded (fail-closed signal).
 */
function collectUsesProblems(node, doc, visited, depth, lineCounter, problems, counters) {
    if (depth > YAML_MAX_WALK_DEPTH) return true;
    if (!node || typeof node !== "object" || visited.has(node)) return false;
    visited.add(node);
    let boundsExceeded = false;
    if (YAML.isMap(node)) {
        for (const pair of node.items) {
            if (keyIs(pair, doc, "uses") && YAML.isScalar(pair.value)) {
                counters.usesCount++;
                const val = (scalarText(pair.value) || "").trim();
                if (!SHA_USES_RE.test(val)) {
                    counters.unpinnedCount++;
                    const pos = pair.key.range ? lineCounter.linePos(pair.key.range[0]) : null;
                    const lineNo = pos ? pos.line : "?";
                    problems.push({ code: "UNPINNED_ACTION", message: `line ${lineNo} not pinned to a 40-char SHA: uses: ${val}` });
                }
            }
            if (isMergePair(pair)) {
                const sources = YAML.isSeq(pair.value) ? pair.value.items : [pair.value];
                for (const src of sources) {
                    const resolved = resolveNode(src, doc, 0);
                    if (resolved && collectUsesProblems(resolved, doc, visited, depth + 1, lineCounter, problems, counters)) {
                        boundsExceeded = true;
                    }
                }
            }
        }
        for (const pair of node.items) {
            if (collectUsesProblems(pair.value, doc, visited, depth + 1, lineCounter, problems, counters)) boundsExceeded = true;
        }
    } else if (YAML.isSeq(node)) {
        for (const item of node.items) {
            if (collectUsesProblems(item, doc, visited, depth + 1, lineCounter, problems, counters)) boundsExceeded = true;
        }
    }
    return boundsExceeded;
}

/**
 * Parse `text` with the real YAML parser into a bounded structural
 * analysis. See the module-level doc comment above for exactly which
 * conditions fail closed.
 */
function analyzeYamlStructure(text) {
    const str = String(text || "");
    if (Buffer.byteLength(str, "utf8") > YAML_MAX_BYTES) {
        return { unsafe: true, unsupported: true, usesCount: 0, unpinnedCount: 0, usesProblems: [] };
    }
    if (/\r(?!\n)/.test(str)) {
        return { unsafe: true, unsupported: true, usesCount: 0, unpinnedCount: 0, usesProblems: [] };
    }
    const lineCounter = new YAML.LineCounter();
    let docs;
    try {
        docs = YAML.parseAllDocuments(str, { uniqueKeys: true, strict: true, merge: true, lineCounter });
    } catch {
        return { unsafe: true, unsupported: true, usesCount: 0, unpinnedCount: 0, usesProblems: [] };
    }
    if (docs.length !== 1) {
        return { unsafe: true, unsupported: true, usesCount: 0, unpinnedCount: 0, usesProblems: [] };
    }
    const doc = docs[0];
    if (doc.errors.length > 0 || doc.warnings.length > 0) {
        return { unsafe: true, unsupported: true, usesCount: 0, unpinnedCount: 0, usesProblems: [] };
    }
    try {
        doc.toJS({ maxAliasCount: YAML_MAX_ALIASES });
    } catch {
        return { unsafe: true, unsupported: true, usesCount: 0, unpinnedCount: 0, usesProblems: [] };
    }

    const unsafe = walkForUnsafePermissions(doc.contents, doc, new Set(), 0);
    const counters = { usesCount: 0, unpinnedCount: 0 };
    const usesProblems = [];
    const usesBoundsExceeded = collectUsesProblems(doc.contents, doc, new Set(), 0, lineCounter, usesProblems, counters);

    return {
        unsafe: unsafe || usesBoundsExceeded,
        unsupported: usesBoundsExceeded,
        usesCount: counters.usesCount,
        unpinnedCount: counters.unpinnedCount,
        usesProblems,
    };
}

function lintWorkflowText(text) {
    const problems = [];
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
    // (\x70, p) or line continuations; decode them before matching.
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
    // is rejected fail-closed. Independently, the document is rejected as a
    // whole (UNSUPPORTED_YAML_CONSTRUCT) on any parse error/warning,
    // duplicate key, multiple documents, oversize input, excessive
    // alias/anchor expansion, or a lone `\r` -- default-deny, so a form
    // that evades the permissions-specific heuristic above still fails the
    // lint. See analyzeYamlStructure. The same analysis also finds every
    // `uses:` step and checks it is pinned to a full 40-char commit SHA.
    const yamlAnalysis = analyzeYamlStructure(text);
    if (yamlAnalysis.unsafe) {
        problems.push({ code: "WRITE_ALL_PERMISSIONS", message: "permissions: write-all (or an unresolvable/ambiguous permissions value) is forbidden (grant only the specific scopes needed)" });
    }
    if (yamlAnalysis.unsupported) {
        problems.push({ code: "UNSUPPORTED_YAML_CONSTRUCT", message: "workflow YAML failed to parse safely (parse error/warning, duplicate key, multiple documents, oversize input, excessive alias expansion, or a bare \\r); rewrite as plain, well-formed YAML" });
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

    for (const p of yamlAnalysis.usesProblems) problems.push(p);
    if (yamlAnalysis.usesCount === 0) {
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
        stats: { usesCount: yamlAnalysis.usesCount, unpinnedCount: yamlAnalysis.unpinnedCount },
    };
}

module.exports = { lintWorkflowText };
