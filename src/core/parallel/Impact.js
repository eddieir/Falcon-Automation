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
 * Linear-time, non-backtracking glob matcher. Splits both the glob and the
 * path into literal segments on `*`/`**` boundaries and walks them with two
 * indices (classic wildcard-matching DP collapsed to O(n*m) with no regex
 * backtracking, so no glob/path pair can exhibit catastrophic backtracking
 * regardless of content). Globs over GLOB_MAX_LEN chars or with more than
 * GLOB_MAX_STARS wildcard tokens are rejected as invalid (caller treats
 * that as a map-validation failure -> full fallback), bounding the work
 * per call independent of input shape.
 */
function globMatchBounded(glob, filePath) {
    if (glob.length > GLOB_MAX_LEN || filePath.length > GLOB_MAX_LEN) return { ok: false, invalid: true };
    // Tokenize the glob into alternating literal / wildcard tokens.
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
            if (starCount > GLOB_MAX_STARS) return { ok: false, invalid: true };
        } else {
            lit += glob[i];
            i += 1;
        }
    }
    if (lit.length > 0) tokens.push({ type: "lit", value: lit });

    // Literal-only fast path.
    if (tokens.every((t) => t.type === "lit")) {
        return { ok: true, matched: glob === filePath, invalid: false };
    }

    // Walk literal tokens against the path left-to-right; '*' consumes up
    // to the next '/' (or end), '**' consumes any run including '/'. Each
    // token is matched with indexOf (linear scan), and we never re-scan a
    // span once consumed, so total work is O(tokens * remaining length).
    let pos = 0;
    for (let t = 0; t < tokens.length; t++) {
        const tok = tokens[t];
        const isLast = t === tokens.length - 1;
        if (tok.type === "lit") {
            if (!filePath.startsWith(tok.value, pos)) return { ok: true, matched: false, invalid: false };
            pos += tok.value.length;
        } else if (tok.type === "star" || tok.type === "globstar") {
            const nextLit = isLast ? null : tokens[t + 1];
            if (nextLit === null) {
                // Trailing wildcard: '*' must not cross a '/', '**' may.
                if (tok.type === "star" && filePath.indexOf("/", pos) !== -1) return { ok: true, matched: false, invalid: false };
                pos = filePath.length;
                continue;
            }
            if (nextLit.type !== "lit") return { ok: false, invalid: true }; // two wildcards in a row: reject as invalid
            const searchFrom = pos;
            const idx = filePath.indexOf(nextLit.value, searchFrom);
            if (idx === -1) return { ok: true, matched: false, invalid: false };
            if (tok.type === "star" && filePath.slice(pos, idx).includes("/")) return { ok: true, matched: false, invalid: false };
            pos = idx + nextLit.value.length;
            t++; // consumed the following literal too
        }
    }
    return { ok: true, matched: pos === filePath.length, invalid: false };
}

/**
 * A glob is "catch-all" when it matches every one of CATCHALL_SENTINELS, a
 * deliberately heterogeneous set of path shapes. Such a pattern (two stars,
 * one star, "two stars slash star", or any equivalent) cannot narrow
 * selection, so callers reject it as an invalid entry rather than letting
 * it stand in as the only coverage for a path.
 */
const LITERAL_CATCHALL_GLOBS = new Set(["**", "*", "**/*"]);

function isCatchAllGlob(glob) {
    if (typeof glob !== "string" || !glob.includes("*")) return false;
    // These three are always treated as catch-all even though a bare '*'
    // technically only matches within one path segment: as a whole map
    // entry it is still never a meaningful narrowing choice, so it is
    // rejected outright rather than relying solely on the sentinel probe.
    if (LITERAL_CATCHALL_GLOBS.has(glob)) return true;
    for (const sentinel of CATCHALL_SENTINELS) {
        const result = globMatchBounded(glob, sentinel);
        if (!result.ok || !result.matched) return false;
    }
    return true;
}

function pathMatches(pattern, filePath) {
    if (pattern === filePath) return true;
    if (!pattern.includes("*")) return false;
    const result = globMatchBounded(pattern, filePath);
    if (!result.ok) return false; // invalid/over-bound glob never matches
    return result.matched;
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
 * path list (e.g. from getChangedPaths); `allIds` is the full known test id
 * set; `mandatoryIds` (optional) are gate ids that can never be skipped.
 */
function selectImpacted({ map, changed, allIds, optIn, headRevision, baseRevision, project, mandatoryIds = [] } = {}) {
    const allIdSet = new Set(allIds || []);
    const changedPaths = normalizeChangedPaths(Array.isArray(changed) ? changed : []);

    if (!optIn) {
        return buildFull({ allIds, headRevision, changedPaths, fullReason: "not-opted-in" });
    }
    if (map === null || map === undefined) {
        return buildFull({ allIds, headRevision, changedPaths, fullReason: "no-map" });
    }
    const validated = validateImpactMap(map);
    if (!validated.ok) {
        return buildFull({ allIds, headRevision, changedPaths, fullReason: validated.reason });
    }
    const m = validated.map;
    if (project !== undefined && m.project !== project) {
        return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "project-mismatch" });
    }
    if (baseRevision !== undefined && m.baseRevision !== baseRevision) {
        return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "stale-map" });
    }

    // Unknown test ids referenced anywhere in the map are ambiguous.
    for (const e of m.entries) {
        for (const id of e.tests) {
            if (typeof id !== "string" || !allIdSet.has(id)) {
                return buildFull({ allIds, headRevision, changedPaths, mapVersion: m.version, mapDigest: m.mapDigest, fullReason: "ambiguous-map" });
            }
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
    parseNameStatusZ,
    normalizeChangedPaths,
    globToRegExp,
    pathMatches,
    isCatchAllGlob,
    IMPACT_MAX_BYTES,
    IMPACT_MAX_DEPTH,
    IMPACT_MAX_ENTRIES,
};
