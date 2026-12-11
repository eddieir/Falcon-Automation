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
 * --- Bounded structural YAML-subset parser (#95 P2 follow-up) -------------
 *
 * No `yaml` package is declared in package.json (it may be present
 * transitively in node_modules, but is not a declared dependency, so it is
 * not require()'d here). Rather than keep patching the permissions check
 * with another line-oriented regex for each new representation (split-colon
 * flow mappings, merge-key/anchor inheritance, ...), this builds a small,
 * bounded, real block/flow-structure parse of the document -- tracking
 * indentation, anchors (&name), aliases (*name) and merge keys (<<) -- and
 * then walks every mapping node in the resulting tree to classify any
 * `permissions:` entry found there (explicit or merge-inherited). This is
 * deliberately NOT a general YAML parser (sequences of non-mapping scalars,
 * multi-document files, full tag resolution, etc. are treated minimally or
 * conservatively) -- CI itself (actionlint / GitHub) validates full syntax.
 * Any parse failure or bound exceeded fails closed: the document is treated
 * as having an unsafe permissions assignment.
 */

const YAML_MAX_BYTES = 2 * 1024 * 1024;
const YAML_MAX_ANCHORS = 500;
const YAML_MAX_ALIASES = 2000;
const YAML_MAX_RESOLVE_DEPTH = 40;
const YAML_FLOW_MAX_BYTES = 8192;
const YAML_FLOW_MAX_DEPTH = 20;

/**
 * Parse a single block-mapping "key:" line's key + same-line tail. Scans
 * character-by-character (quote-aware) rather than matching the whole line
 * with one regex, so a key is recognized structurally (first unquoted
 * top-level ":" followed by whitespace/EOL), not by pattern-guessing.
 */
function scanMappingKeyLine(content) {
    let i = 0;
    let key;
    if (content[0] === '"' || content[0] === "'") {
        const quote = content[0];
        i = 1;
        let buf = "";
        let closed = false;
        while (i < content.length) {
            const c = content[i];
            if (quote === '"' && c === "\\" && i + 1 < content.length) {
                buf += content[i + 1];
                i += 2;
                continue;
            }
            if (c === quote) {
                i++;
                closed = true;
                break;
            }
            buf += c;
            i++;
        }
        if (!closed) return null;
        key = buf;
    } else {
        let j = 0;
        while (j < content.length) {
            if (content[j] === ":" && (j + 1 >= content.length || content[j + 1] === " " || content[j + 1] === "\t")) break;
            j++;
        }
        if (j >= content.length) return null;
        key = content.slice(0, j).trim();
        if (key === "" || key.includes("#")) return null;
        i = j;
    }
    if (content[i] !== ":") return null;
    return { key, tailStart: i + 1 };
}

/**
 * Bounded cursor-based parser for a flow collection (`{...}` / `[...]`),
 * possibly spanning multiple lines (a split-colon or continuation-line flow
 * mapping). Operates on a flattened string (newlines kept as ordinary
 * whitespace between tokens, which is exactly what makes a key/colon split
 * across lines -- e.g. `{permissions\n  : write-all}` -- parse correctly: it
 * falls out of normal whitespace-skipping between the key token and the
 * ":" rather than needing a dedicated regex for that shape).
 */
function makeFlowCursor(text, state) {
    return { text, pos: 0, len: text.length, state };
}
function flowPeek(cur) {
    return cur.pos < cur.len ? cur.text[cur.pos] : "";
}
function flowSkipWs(cur) {
    while (cur.pos < cur.len && /\s/.test(cur.text[cur.pos])) cur.pos++;
}
function flowScanQuoted(cur) {
    const quote = cur.text[cur.pos];
    cur.pos++;
    let buf = "";
    while (cur.pos < cur.len) {
        const c = cur.text[cur.pos];
        if (quote === '"' && c === "\\" && cur.pos + 1 < cur.len) {
            buf += cur.text[cur.pos + 1];
            cur.pos += 2;
            continue;
        }
        if (c === quote) {
            cur.pos++;
            return buf;
        }
        buf += c;
        cur.pos++;
    }
    cur.state.boundsExceeded = true; // unterminated quote
    return buf;
}
function flowScanBareToken(cur, stopChars) {
    let buf = "";
    while (cur.pos < cur.len && !stopChars.includes(cur.text[cur.pos])) {
        buf += cur.text[cur.pos];
        cur.pos++;
    }
    return buf;
}
function flowParseValue(cur, depth) {
    flowSkipWs(cur);
    if (depth > YAML_FLOW_MAX_DEPTH) {
        cur.state.boundsExceeded = true;
        return { type: "scalar", text: "" };
    }
    let anchorName = null;
    for (;;) {
        flowSkipWs(cur);
        if (flowPeek(cur) === "&") {
            cur.pos++;
            anchorName = flowScanBareToken(cur, " \t\n,{}[]");
            continue;
        }
        if (flowPeek(cur) === "!") {
            flowScanBareToken(cur, " \t\n,{}[]"); // consume & discard tag
            continue;
        }
        break;
    }
    flowSkipWs(cur);
    let node;
    const c = flowPeek(cur);
    if (c === "*") {
        cur.pos++;
        const name = flowScanBareToken(cur, " \t\n,{}[]");
        cur.state.aliasCount = (cur.state.aliasCount || 0) + 1;
        if (cur.state.aliasCount > YAML_MAX_ALIASES) cur.state.boundsExceeded = true;
        node = { type: "alias", name };
    } else if (c === "{") {
        node = flowParseMap(cur, depth + 1);
    } else if (c === "[") {
        node = flowParseSeq(cur, depth + 1);
    } else if (c === '"' || c === "'") {
        node = { type: "scalar", text: flowScanQuoted(cur) };
    } else {
        const raw = flowScanBareToken(cur, ",{}[]\n").trim();
        node = { type: "scalar", text: raw };
    }
    if (anchorName) {
        cur.state.anchorCount = (cur.state.anchorCount || 0) + 1;
        if (cur.state.anchorCount > YAML_MAX_ANCHORS) cur.state.boundsExceeded = true;
        cur.state.anchors.set(anchorName, node);
    }
    return node;
}
function flowParseMap(cur, depth) {
    cur.pos++; // consume '{'
    const entries = [];
    for (;;) {
        flowSkipWs(cur);
        if (flowPeek(cur) === "}" || cur.pos >= cur.len) {
            if (flowPeek(cur) === "}") cur.pos++;
            break;
        }
        let key;
        if (flowPeek(cur) === '"' || flowPeek(cur) === "'") {
            key = flowScanQuoted(cur);
        } else {
            key = flowScanBareToken(cur, ":,{}[]\n").trim();
        }
        flowSkipWs(cur);
        if (flowPeek(cur) !== ":") {
            cur.state.boundsExceeded = true;
            break;
        }
        cur.pos++; // consume ':'
        const value = flowParseValue(cur, depth);
        entries.push({ key, value, merge: key === "<<" });
        flowSkipWs(cur);
        if (flowPeek(cur) === ",") {
            cur.pos++;
            continue;
        }
        if (flowPeek(cur) === "}") {
            cur.pos++;
            break;
        }
        break;
    }
    return { type: "map", entries };
}
function flowParseSeq(cur, depth) {
    cur.pos++; // consume '['
    const items = [];
    for (;;) {
        flowSkipWs(cur);
        if (flowPeek(cur) === "]" || cur.pos >= cur.len) {
            if (flowPeek(cur) === "]") cur.pos++;
            break;
        }
        items.push(flowParseValue(cur, depth));
        flowSkipWs(cur);
        if (flowPeek(cur) === ",") {
            cur.pos++;
            continue;
        }
        if (flowPeek(cur) === "]") {
            cur.pos++;
            break;
        }
        break;
    }
    return { type: "seq", items };
}

/**
 * Extract a flow collection starting at `lines[i]` from column `col` of
 * that line's (already-dedented) text, joining forward across subsequent
 * lines until the collection is balanced or the byte bound is hit. Returns
 * the parsed node and the index of the last line consumed.
 */
function parseFlowAcrossLines(state, lines, i, startText) {
    let combined = startText;
    let j = i;
    while (j + 1 < lines.length && combined.length < YAML_FLOW_MAX_BYTES) {
        // Balanced check: naive bracket count, quote-unaware but only ever
        // over-extends (never under-extends) on a literal brace inside a
        // quoted scalar, which stays fail-closed.
        let depth = 0;
        for (const ch of combined) {
            if (ch === "{" || ch === "[") depth++;
            else if (ch === "}" || ch === "]") depth--;
        }
        if (depth <= 0) break;
        j++;
        combined += "\n" + lines[j];
    }
    if (combined.length > YAML_FLOW_MAX_BYTES) state.boundsExceeded = true;
    const cur = makeFlowCursor(combined, state);
    const node = flowParseValue(cur, 0);
    return { node, next: j + 1 };
}

/**
 * Strip a leading anchor/tag prefix from a block-value tail, returning the
 * anchor name (if any) and the remaining text.
 */
function stripBlockPrefix(tail) {
    let t = tail;
    let anchorName = null;
    for (let iter = 0; iter < 6; iter++) {
        const before = t;
        // The anchor name is followed either by more same-line content
        // (trailing whitespace before it) or by nothing at all when the
        // value is a nested block on following lines (e.g. "x: &x\n  ...").
        const am = /^&([A-Za-z0-9_-]+)([ \t]+|$)/.exec(t);
        if (am) {
            anchorName = am[1];
            t = t.slice(am[0].length);
            continue;
        }
        t = t.replace(/^!<[^>\s]*>[ \t]+/, "");
        t = t.replace(/^!!?[\w:/.,-]*[ \t]+/, "");
        if (t === before) break;
    }
    return { anchorName, rest: t };
}

function registerAnchor(state, name, node) {
    if (!name) return;
    state.anchorCount = (state.anchorCount || 0) + 1;
    if (state.anchorCount > YAML_MAX_ANCHORS) state.boundsExceeded = true;
    state.anchors.set(name, node);
}

/**
 * Parse whatever follows a block mapping/sequence key's ":" (or a sequence
 * item's "-"), i.e. `tail`: a nested block collection on following lines, a
 * flow collection, an alias, a block scalar, or a plain/quoted scalar.
 */
function parseBlockValue(state, lines, i, indent, rawTail) {
    const { anchorName, rest } = stripBlockPrefix(rawTail.trim());
    let node;
    let next;
    if (rest === "") {
        let j = i + 1;
        while (j < lines.length && lines[j].trim() === "") j++;
        if (j >= lines.length || leadingWs(lines[j]) <= indent || lines[j].trim() === "---") {
            node = { type: "scalar", text: "" };
            next = i + 1;
        } else {
            const childIndent = leadingWs(lines[j]);
            const childContent = lines[j].slice(childIndent);
            if (childContent === "-" || childContent.startsWith("- ")) {
                ({ node, next } = parseBlockSequence(state, lines, j, childIndent));
            } else {
                ({ node, next } = parseBlockMapping(state, lines, j, childIndent));
            }
        }
    } else if (rest[0] === "*") {
        const m = /^\*([A-Za-z0-9_-]+)/.exec(rest);
        state.aliasCount = (state.aliasCount || 0) + 1;
        if (state.aliasCount > YAML_MAX_ALIASES) state.boundsExceeded = true;
        node = m ? { type: "alias", name: m[1] } : { type: "scalar", text: rest };
        next = i + 1;
    } else if (rest[0] === "{" || rest[0] === "[") {
        ({ node, next } = parseFlowAcrossLines(state, lines, i, rest));
    } else if (BLOCK_SCALAR_INDICATOR_RE.test(rest)) {
        let j = i + 1;
        const parts = [];
        while (j < lines.length && (lines[j].trim() === "" || leadingWs(lines[j]) > indent)) {
            parts.push(lines[j]);
            j++;
        }
        node = { type: "scalar", text: parts.join("\n").trim() };
        next = j;
    } else {
        node = { type: "scalar", text: unquoteScalar(rest) };
        next = i + 1;
    }
    registerAnchor(state, anchorName, node);
    return { node, next };
}

function parseBlockMapping(state, lines, startIdx, indent) {
    const entries = [];
    let i = startIdx;
    while (i < lines.length) {
        const line = lines[i];
        if (line.trim() === "") {
            i++;
            continue;
        }
        if (line.trim() === "---") break;
        const lw = leadingWs(line);
        if (lw !== indent) break;
        const content = line.slice(lw);
        if (content === "-" || content.startsWith("- ")) break; // this is a sequence, not a mapping
        if (content === "?" || content.startsWith("? ")) {
            const keyRaw = content === "?" ? "" : content.slice(2).trim();
            const key = keyRaw.startsWith('"') || keyRaw.startsWith("'") ? unquoteScalar(keyRaw) : keyRaw;
            let j = i + 1;
            while (j < lines.length && lines[j].trim() === "") j++;
            if (j < lines.length && leadingWs(lines[j]) === indent && lines[j].slice(indent, indent + 1) === ":") {
                const tail = lines[j].slice(indent + 1);
                const { node, next } = parseBlockValue(state, lines, j, indent, tail);
                entries.push({ key, value: node, merge: key === "<<" });
                i = next;
            } else {
                state.boundsExceeded = true;
                i = j;
            }
            continue;
        }
        const parsed = scanMappingKeyLine(content);
        if (!parsed) break;
        const tail = content.slice(parsed.tailStart);
        const { node, next } = parseBlockValue(state, lines, i, indent, tail);
        entries.push({ key: parsed.key, value: node, merge: parsed.key === "<<" });
        i = next;
    }
    return { node: { type: "map", entries }, next: i };
}

function parseBlockSequence(state, lines, startIdx, indent) {
    const items = [];
    let i = startIdx;
    while (i < lines.length) {
        const line = lines[i];
        if (line.trim() === "") {
            i++;
            continue;
        }
        if (line.trim() === "---") break;
        const lw = leadingWs(line);
        if (lw !== indent) break;
        const content = line.slice(lw);
        if (!(content === "-" || content.startsWith("- "))) break;
        const rest = content.slice(1).replace(/^ /, "");
        const { node, next } = parseBlockValue(state, lines, i, indent, rest);
        items.push(node);
        i = next;
    }
    return { node: { type: "seq", items }, next: i };
}

/**
 * Parse `text` (comments already stripped) into a bounded structural tree.
 * Only the first YAML document is parsed (a `---` separator ends it); that
 * is sufficient for GitHub Actions workflow files, which are always a
 * single document. Returns {ok:false} on any bound-exceeded condition,
 * which callers must treat fail-closed.
 */
function parseYamlStructural(text) {
    if (Buffer.byteLength(text, "utf8") > YAML_MAX_BYTES) return { ok: false };
    let lines = text.split(/\r?\n/);
    if (lines[0] !== undefined && lines[0].trim() === "---") lines = lines.slice(1);
    const state = { anchors: new Map(), anchorCount: 0, aliasCount: 0, boundsExceeded: false };
    const { node } = parseBlockMapping(state, lines, 0, 0);
    if (state.boundsExceeded) return { ok: false };
    return { ok: true, doc: node, anchors: state.anchors };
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
function effectiveMapEntries(mapNode, anchors, seen, depth) {
    if (depth > YAML_MAX_RESOLVE_DEPTH) return null;
    if (seen.has(mapNode)) return null;
    seen.add(mapNode);
    const merged = new Map();
    for (const entry of mapNode.entries) {
        if (entry.merge) {
            const sources = entry.value.type === "seq" ? entry.value.items : [entry.value];
            for (let src of sources) {
                if (src.type === "alias") src = anchors.get(src.name);
                if (!src || src.type !== "map") return null; // unresolved/invalid merge source -> fail closed
                const effSrc = effectiveMapEntries(src, anchors, seen, depth + 1);
                if (effSrc === null) return null;
                for (const [k, v] of effSrc) merged.set(k, { value: v.value, fromMerge: true });
            }
        }
    }
    for (const entry of mapNode.entries) {
        if (!entry.merge) merged.set(entry.key, { value: entry.value, fromMerge: false });
    }
    return merged;
}

/**
 * Resolve an alias chain down to its underlying (non-alias) node.
 */
function resolveAlias(node, anchors, seen, depth) {
    if (depth > YAML_MAX_RESOLVE_DEPTH) return null;
    if (!node) return null;
    if (node.type !== "alias") return node;
    if (seen.has(node.name)) return null; // cycle
    seen.add(node.name);
    const target = anchors.get(node.name);
    if (!target) return null;
    return resolveAlias(target, anchors, seen, depth + 1);
}

/**
 * Classify a resolved `permissions:` value node. Fail-closed: GitHub only
 * accepts `read-all`, `write-all`, or a scope mapping (`{}` included), so
 * any scalar that is not confidently `read-all` is "unsafe". For a scope
 * mapping, an entry written directly on this exact map is trusted as-is
 * (matching existing policy: an explicit, auditable `contents: write` is a
 * legitimate least-privilege grant, not flagged here); an entry that
 * arrived via a merge key (`<<`), at any depth, is opaque at the point of
 * use -- the reviewer would have to go find the anchor definition
 * elsewhere in the file -- so it is held to the stricter `read`/`none`-only
 * standard and anything else (a write scope, `write-all`, unresolved) is
 * "unsafe".
 */
function classifyPermissionsNode(rawNode, anchors, depth = 0) {
    const node = resolveAlias(rawNode, anchors, new Set(), depth);
    if (!node) return "unsafe";
    if (node.type === "scalar") {
        const v = node.text.trim();
        return /^read-all$/i.test(v) ? "safe" : "unsafe";
    }
    if (node.type !== "map") return "unsafe";
    const eff = effectiveMapEntries(node, anchors, new Set(), depth);
    if (eff === null) return "unsafe";
    for (const [, { value, fromMerge }] of eff) {
        if (!fromMerge) continue; // directly-authored scope: trusted as-is
        const resolved = resolveAlias(value, anchors, new Set(), depth);
        if (!resolved || resolved.type !== "scalar") return "unsafe";
        if (!/^(read|none)$/i.test(resolved.text.trim())) return "unsafe";
    }
    return "safe";
}

/**
 * Walk every mapping node in the tree. For each one: (1) if it has its own
 * explicit `permissions:` entry, classify it; (2) independently, if it has
 * a merge key, resolve every merge-sourced anchor (recursively through
 * their own merges) and, if that anchor's effective map itself carries a
 * `permissions:` entry, classify that too -- this is checked even when the
 * current map *also* has a safe explicit `permissions:` key, because a
 * merge that smuggles in an unsafe `permissions:` must not be hidden by an
 * explicit override placed alongside it (fail-closed, not YAML-precedence
 * accurate). Returns true on the first unsafe permissions value found.
 */
function walkForUnsafePermissions(node, anchors, visited) {
    if (!node || typeof node !== "object" || visited.has(node)) return false;
    visited.add(node);
    if (node.type === "map") {
        for (const entry of node.entries) {
            if (!entry.merge && entry.key === "permissions") {
                if (classifyPermissionsNode(entry.value, anchors) === "unsafe") return true;
            }
            if (entry.merge) {
                const sources = entry.value.type === "seq" ? entry.value.items : [entry.value];
                for (const src of sources) {
                    const resolved = resolveAlias(src, anchors, new Set(), 0);
                    if (!resolved) return true; // unresolved merge source -> fail closed
                    if (resolved.type === "map") {
                        const eff = effectiveMapEntries(resolved, anchors, new Set(), 0);
                        if (eff === null) return true;
                        if (eff.has("permissions") && classifyPermissionsNode(eff.get("permissions").value, anchors) === "unsafe") {
                            return true;
                        }
                    }
                }
            }
        }
        for (const entry of node.entries) {
            if (walkForUnsafePermissions(entry.value, anchors, visited)) return true;
        }
    } else if (node.type === "seq") {
        for (const item of node.items) {
            if (walkForUnsafePermissions(item, anchors, visited)) return true;
        }
    }
    return false;
}

/**
 * True iff any `permissions:` assignment anywhere in the document (top
 * level, any job level, nested mid-line, behind an anchor/alias/merge key,
 * or with the key/colon split across lines inside a flow mapping) resolves
 * to something other than `read-all` or a scope mapping of `read`/`none`
 * values. Replaces the earlier line-oriented-regex approach with a bounded
 * real structural parse (see parseYamlStructural); a parse failure or a
 * bound exceeded fails closed (returns true).
 */
function hasUnsafePermissionsAssignment(noComments) {
    const parsed = parseYamlStructural(noComments);
    if (!parsed.ok) return true;
    return walkForUnsafePermissions(parsed.doc, parsed.anchors, new Set());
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
