"use strict";

/**
 * src/core/parallel/Impact.js — deterministic change-impact test selection (#89).
 *
 * Shape contract (feeds `selection` of falcon.run-summary v1, design 3.3):
 *   selectImpacted(...) -> {
 *     mode: "selected" | "full",
 *     selected: string[]        // sorted, unique test ids that must run
 *     skipped: [{ id, reason: "NOT_TESTED" }]   // only in "selected" mode
 *     fullReason: string|null   // reason code when mode === "full"
 *     provenance: {
 *       baseRevision, headRevision, mapVersion, mapDigest,
 *       changedPaths: string[]  // normalized, sorted, unique, renames split
 *       selected: string[], skipped: [{id, reason}],
 *       fullReason: string|null,
 *       selectionDigest: string // sha256 over the fields above (order/dup proof)
 *     }
 *   }
 *
 * selectImpacted() is pure given its inputs; `getChangedPaths()` is the only
 * function that touches Git, via execFile (no shell), with SHA validation.
 * Full fallback is fail-closed: any ambiguity, staleness, or unmapped/global
 * change yields mode:"full" with a distinct fullReason, never a silent skip.
 */

const crypto = require("crypto");
const { canonicalJson } = require("./Planning");
const Logger = require("../../../utils/Logger");

const IMPACT_MAX_BYTES = 256 * 1024;
const IMPACT_MAX_DEPTH = 6;
const IMPACT_MAX_ENTRIES = 1000;
const IMPACT_MAX_PATH_LEN = 2048;
const SHA40 = /^[0-9a-f]{40}$/;

const MANDATORY_GLOBAL_GLOBS = [
    /^package-lock\.json$/,
    /^package\.json$/,
    /^falcon\.config\.js$/,
    /^\.github\//,
];

function digest(value) {
    return crypto.createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function depthOf(value, seen = new Set()) {
    if (value === null || typeof value !== "object") return 0;
    if (seen.has(value)) return Infinity; // cyclic -> reject
    seen.add(value);
    const vals = Array.isArray(value) ? value : Object.values(value);
    let max = 0;
    for (const v of vals) max = Math.max(max, depthOf(v, seen));
    return 1 + max;
}

const GLOB_MAX_LEN = 512;
const GLOB_MAX_STARS = 32;

// Sentinel paths used only to detect a "catch-all" glob at map-validation
// time (#91 follow-up / #89 item 1a): a pattern that would match every one
// of these structurally distinct shapes (root file, nested, dotfile, deep
// path, config-like name) cannot meaningfully narrow selection, so it is
// rejected as an invalid map entry rather than silently selecting nothing
// (or everything) for every future change.
const CATCHALL_SENTINELS = [
    "a",
    "a/b",
    "a/b/c/d/e",
    ".dotfile",
    "package.json",
    "very/deeply/nested/path/to/a/file.ext",
    "x".repeat(40),
];

/**
 * glob-lite, kept for compatibility but no longer used for matching (see
 * `pathMatches`): '*' matches within a segment, '**' matches across
 * segments. Retained only so callers that import it directly still get a
 * regex back for display/debugging; `pathMatches` never calls this.
 */
function globToRegExp(glob) {
    const escaped = String(glob).replace(/[.+^${}()|[\]\\]/g, "\\$&");
    const pattern = escaped
        .replace(/\*\*/g, "\u0000DOUBLESTAR\u0000")
        .replace(/\*/g, "[^/]*")
        .replace(/\u0000DOUBLESTAR\u0000/g, ".*");
    return new RegExp(`^${pattern}$`);
}

/**
 * Tokenize a glob into alternating literal / wildcard tokens. Returns
 * {ok:false} for a structurally invalid glob (too many stars, two adjacent
 * wildcard tokens with nothing literal between them) so callers can reject
 * the whole map entry rather than silently mismatching.
 */
function tokenizeGlob(glob) {
    const tokens = [];
    let i = 0;
    let starCount = 0;
    let lit = "";
    while (i < glob.length) {
        if (glob[i] === "*") {
            if (lit.length > 0) {
                tokens.push({ type: "lit", value: lit });
                lit = "";
            }
            if (glob[i + 1] === "*") {
                tokens.push({ type: "globstar" });
                i += 2;
            } else {
                tokens.push({ type: "star" });
                i += 1;
            }
            starCount++;
            if (starCount > GLOB_MAX_STARS) return { ok: false };
        } else {
            lit += glob[i];
            i += 1;
        }
    }
    if (lit.length > 0) tokens.push({ type: "lit", value: lit });
    // Two wildcard tokens in a row (e.g. "*foo**bar" tokenizing to
    // [star, lit, globstar, lit] is fine; back-to-back wildcard tokens with
    // nothing literal between them, e.g. "**" followed immediately by "*"
    // via "***", are ambiguous) are rejected as invalid.
    for (let t = 0; t < tokens.length - 1; t++) {
        if (tokens[t].type !== "lit" && tokens[t + 1].type !== "lit") return { ok: false };
    }
    return { ok: true, tokens };
}

/**
 * Non-backtracking (DP, memoized) glob matcher. Tokenizes the glob into
 * literal/wildcard tokens and matches against the path with a memoized
 * recursion over (tokenIndex, pathPosition): for a wildcard token the
 * recurrence is "stop consuming now" OR "consume one more allowed char and
 * stay on the same wildcard token", which is the standard O(1)-transition
 * DP form for `.*`-style matching — no re-scanning of a span once a state
 * is memoized, so the whole match is bounded by
 * O(tokens * path.length) <= O(GLOB_MAX_STARS * GLOB_MAX_LEN), independent
 * of input content (no catastrophic backtracking). This also fixes two
 * correctness bugs in the earlier single-pass indexOf matcher: a trailing
 * wildcard's "next literal" could match an earlier, incorrect occurrence
 * of that literal (e.g. "src/" + star + ".js" failing to match
 * "src/app.json.js" because the first ".js"-shaped substring found
 * belongs to "json", not the real extension), and a leading globstar
 * followed by "/util" + star + ".js" failing to match
 * "lib/util/utils.js" because the greedy first-match for "/util" picked
 * the wrong boundary. A single star never matches a slash; a double star
 * (globstar) may.
 */
function globMatchBounded(glob, filePath) {
    if (glob.length > GLOB_MAX_LEN || filePath.length > GLOB_MAX_LEN) return { ok: false, invalid: true };
    const tokenized = tokenizeGlob(glob);
    if (!tokenized.ok) return { ok: false, invalid: true };
    const tokens = tokenized.tokens;

    // Literal-only fast path.
    if (tokens.every((t) => t.type === "lit")) {
        return { ok: true, matched: glob === filePath, invalid: false };
    }

    const pathLen = filePath.length;
    const memo = new Map();
    function matchFrom(tIdx, pos) {
        const key = tIdx * (pathLen + 1) + pos;
        const cached = memo.get(key);
        if (cached !== undefined) return cached;
        let result;
        if (tIdx === tokens.length) {
            result = pos === pathLen;
        } else {
            const tok = tokens[tIdx];
            if (tok.type === "lit") {
                result = filePath.startsWith(tok.value, pos) && matchFrom(tIdx + 1, pos + tok.value.length);
            } else {
                // star/globstar: stop here, or consume one more char and
                // stay on this same wildcard token.
                result = matchFrom(tIdx + 1, pos);
                if (!result && pos < pathLen) {
                    const ch = filePath[pos];
                    if (tok.type === "globstar" || ch !== "/") {
                        result = matchFrom(tIdx, pos + 1);
                    }
                }
            }
        }
        memo.set(key, result);
        return result;
    }
    return { ok: true, matched: matchFrom(0, 0), invalid: false };
}

/**
 * A glob is "catch-all" when it matches every one of CATCHALL_SENTINELS, a
 * deliberately heterogeneous set of path shapes. Such a pattern (two stars,
 * one star, "two stars slash star", or any equivalent) cannot narrow
 * selection, so callers reject it as an invalid entry rather than letting
 * it stand in as the only coverage for a path.
 */
const LITERAL_CATCHALL_GLOBS = new Set(["**", "*", "**/*"]);

// Any pattern consisting only of '*' and '/' (e.g. "**/**", "**/**/*",
// "*/*") can never narrow a selection and is always treated as catch-all,
// regardless of how the sentinel probe below would score it.
const ONLY_STAR_SLASH = /^[*/]+$/;

function isCatchAllGlob(glob) {
    if (typeof glob !== "string" || !glob.includes("*")) return false;
    // These three are always treated as catch-all even though a bare '*'
    // technically only matches within one path segment: as a whole map
    // entry it is still never a meaningful narrowing choice, so it is
    // rejected outright rather than relying solely on the sentinel probe.
    if (LITERAL_CATCHALL_GLOBS.has(glob)) return true;
    if (ONLY_STAR_SLASH.test(glob)) return true;
    for (const sentinel of CATCHALL_SENTINELS) {
        const result = globMatchBounded(glob, sentinel);
        if (!result.ok || !result.matched) return false;
    }
    return true;
}

const GLOB_VARIANT_MAX_OCCURRENCES = 8; // 2^8 = 256 combinations, bounded

/**
 * A double-star segment may independently match zero directories wherever
 * it is bounded by slashes (or the string start/end): "src" + globstar +
 * "/x.js" must match "src/x.js", a leading globstar + "/x.js" must match
 * "x.js", and "x" + globstar at the end must match "x". Each such
 * occurrence collapses or is removed independently of the others, so a
 * pattern with multiple globstar segments (e.g. "a" + globstar + "b" +
 * globstar + "c" with "/" separators) must be checked against every
 * combination of "this one matched zero directories" / "this one matched
 * one-or-more" -- collapsing all of them at once (the previous
 * implementation) misses the mixed case where only some are zero-width.
 * Bounded at 2^GLOB_VARIANT_MAX_OCCURRENCES combinations so this stays O(1)
 * relative to adversarial input; beyond that bound only the exact
 * (non-zero-directory) match is attempted, which is conservative (never
 * over-matches, only risks under-matching an unrealistic pattern with many
 * globstars).
 */
/**
 * Locate every independent zero-directory-collapsible occurrence in
 * `pattern` (leading "**\/", trailing "/**", or an interior "/**\/"). Shared
 * by globZeroDirVariants (which needs the full occurrence list to generate
 * variants) and countGlobZeroDirOccurrences (which only needs the count, to
 * validate a glob before it is ever matched against a path).
 */
function findGlobZeroDirOccurrences(pattern) {
    const occurrences = [];
    if (pattern.startsWith("**/")) occurrences.push({ start: 0, end: 3, collapse: "" });
    if (pattern.endsWith("/**") && !(pattern.length === 3 && pattern === "/**")) {
        occurrences.push({ start: pattern.length - 3, end: pattern.length, collapse: "" });
    }
    let idx = 0;
    for (;;) {
        const found = pattern.indexOf("/**/", idx);
        if (found === -1) break;
        occurrences.push({ start: found, end: found + 4, collapse: "/" });
        idx = found + 4;
    }
    occurrences.sort((a, b) => a.start - b.start);
    return occurrences;
}

/**
 * Count of independent zero-directory-collapsible "**\/" occurrences in
 * `pattern` (see findGlobZeroDirOccurrences/globZeroDirVariants). Used by
 * validateImpactMap (#89 item 2) to reject, at map-validation time, any glob
 * whose occurrence count exceeds GLOB_VARIANT_MAX_OCCURRENCES -- beyond that
 * bound globZeroDirVariants only attempts the exact (non-zero-directory)
 * match, which silently under-matches real changes rather than erroring, so
 * the map itself must be rejected (triggering the existing full-run
 * fallback) instead of letting pathMatches quietly under-select.
 */
function countGlobZeroDirOccurrences(pattern) {
    return findGlobZeroDirOccurrences(pattern).length;
}

function globZeroDirVariants(pattern) {
    const occurrences = findGlobZeroDirOccurrences(pattern);
    const n = occurrences.length;
    if (n === 0 || n > GLOB_VARIANT_MAX_OCCURRENCES) return [pattern];
    const variants = [];
    for (let mask = 0; mask < (1 << n); mask++) {
        let result = "";
        let last = 0;
        for (let i = 0; i < n; i++) {
            const occ = occurrences[i];
            result += pattern.slice(last, occ.start);
            result += mask & (1 << i) ? occ.collapse : pattern.slice(occ.start, occ.end);
            last = occ.end;
        }
        result += pattern.slice(last);
        variants.push(result);
    }
    return variants;
}

function pathMatches(pattern, filePath) {
    if (pattern === filePath) return true;
    if (!pattern.includes("*")) return false;
    const result = globMatchBounded(pattern, filePath);
    if (!result.ok) return false; // invalid/over-bound glob never matches
    if (result.matched) return true;
    for (const variant of globZeroDirVariants(pattern)) {
        if (variant === pattern || variant.length === 0) continue;
        const alt = globMatchBounded(variant, filePath);
        if (alt.ok && alt.matched) return true;
    }
    return false;
}

/**
 * Validate a `falcon.impact-map` v1 document. Returns {ok:true, map} or
 * {ok:false, reason} with a typed reason (never throws on untrusted input).
 */
function validateImpactMap(raw) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        return { ok: false, reason: "malformed-map" };
    }
    let size;
    try {
        size = Buffer.byteLength(JSON.stringify(raw), "utf8");
    } catch {
        return { ok: false, reason: "malformed-map" };
    }
    if (size > IMPACT_MAX_BYTES) return { ok: false, reason: "map-too-large" };
    if (depthOf(raw) > IMPACT_MAX_DEPTH) return { ok: false, reason: "map-too-deep" };
    if (raw.schema !== "falcon.impact-map" || raw.version !== 1) {
        return { ok: false, reason: "malformed-map" };
    }
    if (typeof raw.project !== "string" || !raw.project) return { ok: false, reason: "malformed-map" };
    if (typeof raw.baseRevision !== "string" || !SHA40.test(raw.baseRevision)) {
        return { ok: false, reason: "malformed-map" };
    }
    if (!Array.isArray(raw.entries) || raw.entries.length > IMPACT_MAX_ENTRIES) {
        return { ok: false, reason: "malformed-map" };
    }
    if (raw.global !== undefined) {
        if (!Array.isArray(raw.global)) return { ok: false, reason: "malformed-map" };
        for (const g of raw.global) {
            if (typeof g !== "string" || g.length === 0 || g.length > GLOB_MAX_LEN) return { ok: false, reason: "invalid-glob" };
            if ((g.match(/\*/g) || []).length > GLOB_MAX_STARS) return { ok: false, reason: "invalid-glob" };
            // #89 item 1c: a structurally invalid global glob must reject
            // the whole map rather than silently stop being global (it
            // would otherwise just never match via pathMatches).
            if (g.includes("*") && !tokenizeGlob(g).ok) return { ok: false, reason: "invalid-glob" };
            // #89 item 2: a glob exceeding the globZeroDirVariants complexity
            // bound must reject the whole map (-> full-run fallback), not
            // silently under-match via the single-variant escape hatch.
            if (countGlobZeroDirOccurrences(g) > GLOB_VARIANT_MAX_OCCURRENCES) return { ok: false, reason: "invalid-glob" };
            if (isCatchAllGlob(g)) return { ok: false, reason: "catch-all-glob" };
        }
    }
    for (const e of raw.entries) {
        if (!e || typeof e !== "object") return { ok: false, reason: "malformed-map" };
        const hasPath = typeof e.path === "string" && e.path.length > 0 && e.path.length <= IMPACT_MAX_PATH_LEN;
        const hasGlob = typeof e.glob === "string" && e.glob.length > 0 && e.glob.length <= IMPACT_MAX_PATH_LEN;
        if (!hasPath && !hasGlob) return { ok: false, reason: "malformed-map" };
        if (hasGlob && (e.glob.length > GLOB_MAX_LEN || (e.glob.match(/\*/g) || []).length > GLOB_MAX_STARS)) {
            return { ok: false, reason: "invalid-glob" };
        }
        if (hasGlob && e.glob.includes("*") && !tokenizeGlob(e.glob).ok) return { ok: false, reason: "invalid-glob" };
        if (hasGlob && countGlobZeroDirOccurrences(e.glob) > GLOB_VARIANT_MAX_OCCURRENCES) {
            return { ok: false, reason: "invalid-glob" };
        }
        if (hasGlob && isCatchAllGlob(e.glob)) return { ok: false, reason: "catch-all-glob" };
        if (!Array.isArray(e.tests)) return { ok: false, reason: "malformed-map" };
        if (e.journeys !== undefined && !Array.isArray(e.journeys)) return { ok: false, reason: "malformed-map" };
        if (e.risk !== undefined && e.risk !== "high" && e.risk !== "normal") return { ok: false, reason: "malformed-map" };
        // #91 item 1a: an entry with neither tests nor journeys selects
        // nothing for whatever it matches, which is indistinguishable from
        // a silently-dropped path; treat it as invalid rather than letting
        // it stand in as coverage.
        const hasJourneys = Array.isArray(e.journeys) && e.journeys.length > 0;
        if (e.tests.length === 0 && !hasJourneys) return { ok: false, reason: "empty-entry" };
    }
    if (typeof raw.mapDigest !== "string" || !/^[0-9a-f]{64}$/.test(raw.mapDigest)) {
        return { ok: false, reason: "malformed-map" };
    }
    const { mapDigest, ...rest } = raw;
    const expected = digest(rest);
    if (expected !== mapDigest) return { ok: false, reason: "digest-mismatch" };
    return { ok: true, map: raw };
}

/**
 * Parse `git diff --name-status -z -M` NUL-delimited output. Renames are
 * split into delete(old)+add(new); deletions are kept in the changed set.
 */
function parseNameStatusZ(buf) {
    const tokens = buf.toString("utf8").split("\u0000").filter((t) => t.length > 0);
    const out = [];
    let i = 0;
    while (i < tokens.length) {
        const status = tokens[i];
        if (/^[RC]/.test(status)) {
            const from = tokens[i + 1];
            const to = tokens[i + 2];
            if (from === undefined || to === undefined) break;
            out.push(from, to);
            i += 3;
        } else {
            const p = tokens[i + 1];
            if (p === undefined) break;
            out.push(p);
            i += 2;
        }
    }
    return out;
}

function normalizeChangedPaths(paths) {
    const bounded = paths.filter((p) => typeof p === "string" && p.length > 0 && p.length <= IMPACT_MAX_PATH_LEN);
    return [...new Set(bounded)].sort();
}

/**
 * Safely obtain changed paths between two 40-hex SHAs via execFile (no
 * shell). `execFileImpl` is an injectable seam: (file, args, opts, cb) or a
 * promise-returning function; defaults to child_process.execFile.
 */
async function getChangedPaths({ base, head, cwd, execFileImpl } = {}) {
    if (!SHA40.test(base) || !SHA40.test(head)) {
        return { ok: false, reason: "invalid-revision" };
    }
    const run = execFileImpl || require("child_process").execFile;
    try {
        const { stdout } = await new Promise((resolve, reject) => {
            run("git", ["diff", "--name-status", "-z", "-M", base, head], { cwd, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" }, (err, stdout, stderr) => {
                if (err) reject(err);
                else resolve({ stdout, stderr });
            });
        });
        const parsed = parseNameStatusZ(Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout), "utf8"));
        if (parsed.length > IMPACT_MAX_ENTRIES * 2) return { ok: false, reason: "too-many-changes" };
        return { ok: true, changed: normalizeChangedPaths(parsed) };
    } catch (err) {
        Logger.warning(`Impact: git diff failed, falling back to full run (${err && err.code ? err.code : "git-error"})`);
        return { ok: false, reason: "git-failure" };
    }
}

const REL_PATH_SAFE = /^[A-Za-z0-9._/-]+$/;

/**
 * Safely read the TRUSTED impact map from the base revision (#91 item 1d),
 * never from the proposed working tree: a PR could otherwise edit the map
 * file itself to widen its own selection. `base` must be a validated 40-hex
 * SHA and `relPath` a bounded, traversal-free relative path; the read goes
 * through `git show <base>:<relPath>` via execFile (no shell) and is
 * size-capped. Absent/unreadable/oversized => {ok:false}, which callers
 * must treat the same as "no map" (full fallback) — this function never
 * throws on untrusted input. A PR that changes the map file at `relPath`
 * itself is NOT reflected here (this reads only the base copy); such a
 * change must trigger a full run via the normal "map file changed"
 * unmapped/global-change path over `changedPaths`, which callers evaluate
 * separately from this read.
 */
async function getMapAtRevision({ base, relPath, cwd, execFileImpl } = {}) {
    if (!SHA40.test(base)) return { ok: false, reason: "invalid-revision" };
    if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > IMPACT_MAX_PATH_LEN) {
        return { ok: false, reason: "invalid-path" };
    }
    if (relPath.startsWith("/") || relPath.split("/").includes("..") || !REL_PATH_SAFE.test(relPath)) {
        return { ok: false, reason: "invalid-path" };
    }
    const run = execFileImpl || require("child_process").execFile;
    try {
        const { stdout } = await new Promise((resolve, reject) => {
            run("git", ["show", `${base}:${relPath}`], { cwd, maxBuffer: IMPACT_MAX_BYTES + 1024, encoding: "buffer" }, (err, stdout, stderr) => {
                if (err) reject(err);
                else resolve({ stdout, stderr });
            });
        });
        const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout), "utf8");
        if (buf.length > IMPACT_MAX_BYTES) return { ok: false, reason: "map-too-large" };
        return { ok: true, raw: buf.toString("utf8") };
    } catch (err) {
        Logger.warning(`Impact: could not read impact map from base revision, falling back to full run (${err && err.code ? err.code : "git-error"})`);
        return { ok: false, reason: "map-read-failed" };
    }
}

/**
 * True iff `ancestor` is an ancestor of, or equal to, `descendant` in the
 * git history (`git merge-base --is-ancestor`, execFile, no shell). Both
 * inputs must already be validated 40-hex SHAs; this never resolves an
 * arbitrary ref so a malicious/garbage string can't be smuggled in as a
 * revision. Any git error (unknown object, not-an-ancestor, non-repo, etc.)
 * resolves to `false` — callers must treat that as "freshness unverified"
 * and fall back to full, never throw.
 */
async function isAncestorOrEqual({ ancestor, descendant, cwd, execFileImpl } = {}) {
    if (!SHA40.test(ancestor) || !SHA40.test(descendant)) return false;
    if (ancestor === descendant) return true;
    const run = execFileImpl || require("child_process").execFile;
    try {
        await new Promise((resolve, reject) => {
            run("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd }, (err) => {
                if (err) reject(err);
                else resolve();
            });
        });
        return true;
    } catch {
        return false;
    }
}

/**
 * Detect unsafe "dirty tree" input (#89 item 1b): tracked uncommitted
 * changes or untracked files in the working tree that `git status
 * --porcelain=v1 -z` reports. Their existence means the files Falcon is
 * about to analyze/run are not the ones recorded at `head`, so selection
 * computed purely from committed diffs could miss a real change. Returns
 * the bounded, normalized list of such paths (empty when the tree is
 * clean); callers fold this into `changedPaths` or fall back to full.
 * Never throws on git failure — resolves to `{ ok:false }` instead, which
 * callers must also treat as unsafe (fall back to full).
 */
async function getDirtyTreePaths({ cwd, execFileImpl } = {}) {
    const run = execFileImpl || require("child_process").execFile;
    try {
        const { stdout } = await new Promise((resolve, reject) => {
            run("git", ["status", "--porcelain=v1", "-z"], { cwd, maxBuffer: 16 * 1024 * 1024, encoding: "buffer" }, (err, stdout, stderr) => {
                if (err) reject(err);
                else resolve({ stdout, stderr });
            });
        });
        const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout), "utf8");
        const tokens = buf.toString("utf8").split("\u0000").filter((t) => t.length > 0);
        const paths = [];
        // Each entry is "XY <path>". For a staged rename/copy (status code
        // starting with R or C), git emits the *current* path in that token
        // and the *original* path as the very next NUL-delimited token, with
        // NO "XY " status prefix on that second token (it must be taken
        // verbatim, not sliced) — both the original and the new path are
        // treated as changed, since Falcon's selection must still pick up
        // tests mapped to the path that stopped existing.
        let i = 0;
        while (i < tokens.length) {
            const tok = tokens[i];
            const status = tok.slice(0, 2);
            const currentPath = tok.length > 3 ? tok.slice(3) : "";
            if (currentPath) paths.push(currentPath);
            if (/^[RC]/.test(status)) {
                const origPath = tokens[i + 1];
                if (typeof origPath === "string" && origPath.length > 0) paths.push(origPath);
                i += 2;
            } else {
                i += 1;
            }
        }
        return { ok: true, paths: normalizeChangedPaths(paths) };
    } catch (err) {
        Logger.warning(`Impact: git status failed, treating as unsafe dirty tree (${err && err.code ? err.code : "git-error"})`);
        return { ok: false, paths: [] };
    }
}

function isGlobalChange(filePath, globalGlobs) {
    for (const re of MANDATORY_GLOBAL_GLOBS) if (re.test(filePath)) return true;
    for (const g of globalGlobs || []) if (pathMatches(g, filePath)) return true;
    return false;
}

function selectionDigestOf(fields) {
    return digest({
        baseRevision: fields.baseRevision,
        headRevision: fields.headRevision,
        mapDigest: fields.mapDigest,
        changedPaths: fields.changedPaths,
        selected: fields.selected,
        skipped: fields.skipped,
        fullReason: fields.fullReason,
    });
}

function buildFull({ allIds, baseRevision, headRevision, mapVersion, mapDigest, changedPaths, fullReason }) {
    const selected = [...new Set(allIds)].sort();
    const provenance = {
        baseRevision: baseRevision || null,
        headRevision: headRevision || null,
        mapVersion: mapVersion || null,
        mapDigest: mapDigest || null,
        changedPaths,
        selected,
        skipped: [],
        fullReason,
    };
    provenance.selectionDigest = selectionDigestOf(provenance);
    Logger.warning(`Impact: falling back to full run (${fullReason})`);
    return { mode: "full", selected, skipped: [], fullReason, provenance };
}

/**
 * Pure selector. `optIn` must be true to attempt selection at all (A8/A12 —
 * default full-run is unchanged); `changed` must already be the normalized
 * path list (e.g. from getChangedPaths over map.baseRevision..head, per
 * #89 item 1a); `allIds` is the full known test id set; `mandatoryIds`
 * (optional) are gate ids that can never be skipped.
 *
 * `ancestryVerified` (optional tri-state) replaces the old self-referential
 * "map.baseRevision === --base" equality check, which always failed because
 * the trusted map is read via `git show <base>:path` and so can never
 * contain --base's own SHA. The real freshness check — "is map.baseRevision
 * a 40-hex SHA that is an ancestor-or-equal of both --base and head" — needs
 * git and is done by the caller (falcon.js) via `isAncestorOrEqual`; the
 * caller passes the boolean result here so this function stays pure.
 *   - true  -> caller verified ancestry; skip the legacy equality check.
 *   - false -> caller found map.baseRevision is NOT an ancestor/valid SHA
 *              -> stale-map.
 *   - undefined -> no git-verified ancestry available (e.g. direct/unit
 *     callers); fall back to the legacy `baseRevision` equality check so
 *     pure callers keep working without git.
 * `mapChanged` (optional boolean) is true when the map file itself differs
 * between the trusted `--base` commit and `head` (computed by the caller,
 * since the map's own historical introduction between map.baseRevision and
 * `--base` is expected and must NOT trip this check) — a PR that edits the
 * map file after it was trusted at `--base` cannot be allowed to widen its
 * own selection, so this forces a full run.
 */
function selectImpacted({ map, changed, allIds, optIn, headRevision, baseRevision, project, mandatoryIds = [], ancestryVerified, mapChanged } = {}) {
    const allIdList = Array.isArray(allIds) ? allIds : [];
    const allIdSet = new Set(allIdList);
    const changedPaths = normalizeChangedPaths(Array.isArray(changed) ? changed : []);

    if (!optIn) {
        return buildFull({ allIds, headRevision, changedPaths, fullReason: "not-opted-in" });
    }
    if (map === null || map === undefined) {
        return buildFull({ allIds, headRevision, changedPaths, fullReason: "no-map" });
    }
    if (allIdList.length !== allIdSet.size) {
        return buildFull({ allIds, headRevision, changedPaths, fullReason: "duplicate-test-id" });
    }
    const validated = validateImpactMap(map);
    if (!validated.ok) {
        return buildFull({ allIds, headRevision, changedPaths, fullReason: validated.reason });
    }
    const m = validated.map;
    if (project !== undefined && m.project !== project) {
        return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "project-mismatch" });
    }
    if (ancestryVerified === false) {
        return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "stale-map" });
    }
    if (ancestryVerified === undefined && baseRevision !== undefined && m.baseRevision !== baseRevision) {
        return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "stale-map" });
    }
    if (mapChanged === true) {
        return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "map-changed" });
    }

    // Unknown or duplicate test ids referenced anywhere in the map are
    // ambiguous/unsafe.
    for (const e of m.entries) {
        const seen = new Set();
        for (const id of e.tests) {
            if (typeof id !== "string" || !allIdSet.has(id)) {
                return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "ambiguous-map" });
            }
            if (seen.has(id)) {
                return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "duplicate-test-id" });
            }
            seen.add(id);
        }
    }

    if (changedPaths.length === 0) {
        return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "empty-diff" });
    }

    const selectedSet = new Set();
    for (const filePath of changedPaths) {
        if (isGlobalChange(filePath, m.global)) {
            return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "global-change" });
        }
        let matchedAny = false;
        for (const e of m.entries) {
            const pattern = e.path !== undefined ? e.path : e.glob;
            if (!pathMatches(pattern, filePath)) continue;
            matchedAny = true;
            if (e.risk === "high") {
                return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "high-risk-change" });
            }
            for (const id of e.tests) selectedSet.add(id);
        }
        if (!matchedAny) {
            return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "unmapped-path" });
        }
    }

    for (const id of mandatoryIds) if (allIdSet.has(id)) selectedSet.add(id);

    const selected = [...selectedSet].sort();
    const skipped = [...allIdSet]
        .filter((id) => !selectedSet.has(id))
        .sort()
        .map((id) => ({ id, reason: "NOT_TESTED" }));

    const provenance = {
        baseRevision: m.baseRevision,
        headRevision: headRevision || null,
        mapVersion: m.version,
        mapDigest: m.mapDigest,
        changedPaths,
        selected,
        skipped,
        fullReason: null,
    };
    provenance.selectionDigest = selectionDigestOf(provenance);
    return { mode: "selected", selected, skipped, fullReason: null, provenance };
}

module.exports = {
    selectImpacted,
    validateImpactMap,
    getChangedPaths,
    getMapAtRevision,
    isAncestorOrEqual,
    getDirtyTreePaths,
    parseNameStatusZ,
    normalizeChangedPaths,
    globToRegExp,
    pathMatches,
    isCatchAllGlob,
    countGlobZeroDirOccurrences,
    IMPACT_MAX_BYTES,
    IMPACT_MAX_DEPTH,
    IMPACT_MAX_ENTRIES,
};
