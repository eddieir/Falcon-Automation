"use strict";

/**
 * Card B3 (Falcon 1.3.0): stages a minimal, known allowlisted copy of CI
 * evidence into a fresh directory before it is uploaded as a GitHub Actions
 * artifact, so every uploaded artifact has a known, minimal content list
 * instead of "whatever happens to be in reports/" (which can include canary
 * state, raw Playwright traces, request bodies, or secret-named files).
 *
 * CLI: --out DIR --src DIR --allow GLOB... [--require FILE]... [--manifest NAME]
 *
 * Security posture:
 *  - Strict ALLOWLIST only: a file is staged only if it matches at least one
 *    --allow glob. There is no general denylist. A glob prefixed with "!" is
 *    an exclusion *within* the allow set (e.g. "allure-report/**" plus
 *    "!allure-report/data/attachments/**"), not a separate denylist of named
 *    files elsewhere.
 *  - Regular files only: directories are walked without following symlinks
 *    (a symlinked directory is never recursed into), and each candidate file
 *    is lstat'd and rejected unless it is a real regular file. Every path
 *    segment is resolved through SafeFs.resolveUnder, which refuses
 *    traversal and realpath escapes out of --src / --out.
 *  - Names are restricted to [A-Za-z0-9._/-]; anything else (including
 *    control characters) is skipped before any glob matching runs.
 *  - Only counts are logged -- never staged file paths or content.
 *  - --require FILE (repeatable) is validated with SafeFs.readBoundedJson:
 *    missing, unreadable, non-JSON, oversized or structurally unsafe (deep
 *    nesting / forbidden keys) required evidence exits 2 and nothing is
 *    written to --out, so a broken required artifact blocks its own export
 *    without touching the exit code of whatever test step produced it.
 *
 * Exit codes: 0 success; 1 usage error; 2 a required artifact is
 * missing/unreadable/unparseable.
 */

const fs = require("fs");
const path = require("path");
const SafeFs = require("../../src/core/parallel/SafeFs");

const MAX_FILE_BYTES = 64 * 1024 * 1024;
const REQUIRE_MAX_BYTES = 32 * 1024 * 1024;
const REQUIRE_MAX_DEPTH = 64;
const NAME_CHARSET = /^[A-Za-z0-9._/-]+$/;

function parseArgs(argv) {
    const out = { allow: [], require: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const m = /^--([a-zA-Z-]+)=(.*)$/.exec(a);
        if (!m) continue;
        const [, key, val] = m;
        if (key === "allow") out.allow.push(val);
        else if (key === "require") out.require.push(val);
        else out[key] = val;
    }
    return out;
}

// No RegExp here: patterns come from the command line.
/** "*" matches within one path segment. */
function segmentMatch(pattern, name) {
    const parts = pattern.split("*");
    if (parts.length === 1) return pattern === name;
    const first = parts.shift();
    const last = parts.pop();
    if (!name.startsWith(first) || !name.endsWith(last)) return false;
    let at = first.length;
    for (const part of parts) {
        const found = name.indexOf(part, at);
        if (found === -1) return false;
        at = found + part.length;
    }
    return at <= name.length - last.length;
}

/** "**" as a whole segment spans directories: zero or more before more pattern, one or more at the end. */
function globMatch(glob, relPath) {
    const match = (pat, segs) => {
        if (!pat.length) return !segs.length;
        if (pat[0] === "**") {
            if (pat.length === 1) return segs.length > 0;
            return segs.some((_, n) => match(pat.slice(1), segs.slice(n)));
        }
        return segs.length > 0 && segmentMatch(pat[0], segs[0]) && match(pat.slice(1), segs.slice(1));
    };
    return match(glob.split("/"), relPath.split("/"));
}

function compileAllowList(patterns) {
    const include = [];
    const exclude = [];
    for (const p of patterns) {
        if (typeof p !== "string" || p.length === 0) continue;
        if (p.startsWith("!")) exclude.push(p.slice(1));
        else include.push(p);
    }
    return { include, exclude };
}

/** Never staged, whatever the globs say: hidden files, keys and browser state. */
function isSecretName(relPath) {
    return relPath.toLowerCase().split("/").some((seg) =>
        seg.startsWith(".") || /^(id_(rsa|ed25519|ecdsa|dsa)|storage[-_]?state|(credentials|auth|secrets)\.json|kubeconfig)/.test(seg)
        || /\.(pem|key|p12|pfx|jks|p8|ppk)$/.test(seg));
}

function isAllowed(relPath, allowList) {
    if (isSecretName(relPath)) return false;
    if (!allowList.include.some((glob) => globMatch(glob, relPath))) return false;
    // Exclusions ignore case, so "Attachments/" cannot slip past "attachments/".
    return !allowList.exclude.some((glob) => globMatch(glob.toLowerCase(), relPath.toLowerCase()));
}

/** Recursively lists regular files under root, never following symlinked directories. */
async function listRegularFiles(root, unreadable = []) {
    const files = [];
    async function walk(dir, relParts) {
        let entries;
        try {
            entries = await fs.promises.readdir(dir, { withFileTypes: true });
        } catch {
            unreadable.push(1); // counted, so a partial artifact is visible
            return;
        }
        for (const ent of entries) {
            const rel = [...relParts, ent.name];
            const relPath = rel.join("/");
            let st;
            try {
                st = await fs.promises.lstat(path.join(dir, ent.name));
            } catch {
                continue;
            }
            if (st.isSymbolicLink()) continue;
            if (st.isDirectory()) {
                await walk(path.join(dir, ent.name), rel);
            } else if (st.isFile()) {
                files.push(relPath);
            }
        }
    }
    await walk(root, []);
    return files;
}

async function copyFileSafely(srcRoot, outRoot, relPath) {
    const segs = relPath.split("/");
    const srcFile = SafeFs.resolveUnder(srcRoot, ...segs);
    const lst = await fs.promises.lstat(srcFile);
    if (lst.isSymbolicLink() || !lst.isFile()) return { ok: false, reason: "NOT_REGULAR" };
    if (lst.size > MAX_FILE_BYTES) return { ok: false, reason: "TOO_LARGE" };
    const outFile = SafeFs.resolveUnder(outRoot, ...segs);
    await fs.promises.mkdir(path.dirname(outFile), { recursive: true, mode: 0o700 });
    const buf = await fs.promises.readFile(srcFile);
    const tmp = path.join(path.dirname(outFile), `.${path.basename(outFile)}.${process.pid}.tmp`);
    await fs.promises.writeFile(tmp, buf, { mode: 0o600 });
    await fs.promises.rename(tmp, outFile);
    return { ok: true };
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const { out, src, manifest } = args;
    if (!out || !src || args.allow.length === 0) {
        process.stderr.write("usage: stage-evidence.js --out=DIR --src=DIR --allow=GLOB [--allow=GLOB ...] [--require=FILE ...] [--manifest=NAME]\n");
        process.exit(1);
        return;
    }
    const manifestName = manifest || "stage-manifest.json";
    if (!NAME_CHARSET.test(manifestName) || manifestName.includes("/") || /^\.+$/.test(manifestName)) {
        process.stderr.write("usage: --manifest must be a bare file name\n");
        process.exit(1);
        return;
    }

    let srcReal;
    try {
        srcReal = fs.realpathSync(src);
    } catch {
        if (args.require.length) {
            process.stderr.write("stage-evidence: required artifact unreadable (SRC_NOT_FOUND)\n");
            process.exit(2);
            return;
        }
        process.stdout.write("stage-evidence: src not found; nothing to stage\n");
        process.stdout.write(`staged=0 skipped=0 required_ok=0 required_failed=0\n`);
        await fs.promises.mkdir(out, { recursive: true, mode: 0o700 });
        return;
    }
    await fs.promises.mkdir(out, { recursive: true, mode: 0o700 });
    // Never merge into leftovers: whatever is in --out gets uploaded.
    if ((await fs.promises.readdir(out)).length) {
        process.stderr.write("usage: --out must be empty or absent\n");
        process.exit(1);
        return;
    }
    const outReal = fs.realpathSync(out);

    // ── Required evidence: validated before anything is staged. ────────────
    for (const rel of args.require) {
        const segs = typeof rel === "string" ? rel.split("/") : [];
        let resolved;
        try {
            resolved = SafeFs.resolveUnder(srcReal, ...segs);
        } catch (e) {
            process.stderr.write(`stage-evidence: required artifact unreadable (${e.code || "PATH_INVALID"})\n`);
            process.exit(2);
            return;
        }
        const r = await SafeFs.readBoundedJson(resolved, { maxBytes: REQUIRE_MAX_BYTES, maxDepth: REQUIRE_MAX_DEPTH });
        if (!r.ok) {
            process.stderr.write(`stage-evidence: required artifact unreadable (${r.code})\n`);
            process.exit(2);
            return;
        }
    }

    const allowList = compileAllowList(args.allow);
    const unreadableDirs = [];
    const candidates = await listRegularFiles(srcReal, unreadableDirs);

    let staged = 0;
    const files = [];
    let skippedCharset = 0;
    let skippedNotAllowed = 0;
    let skippedNotRegular = 0;
    let skippedTooLarge = 0;

    for (const relPath of candidates) {
        if (!NAME_CHARSET.test(relPath)) {
            skippedCharset++;
            continue;
        }
        if (!isAllowed(relPath, allowList)) {
            skippedNotAllowed++;
            continue;
        }
        let res;
        try {
            res = await copyFileSafely(srcReal, outReal, relPath);
        } catch {
            skippedNotRegular++;
            continue;
        }
        if (!res.ok) {
            if (res.reason === "TOO_LARGE") skippedTooLarge++;
            else skippedNotRegular++;
            continue;
        }
        staged++;
        files.push(relPath);
    }

    // A required file that did not reach --out (not on the allowlist, or it failed to copy) blocks the export.
    if (args.require.some((rel) => !files.includes(rel))) {
        await fs.promises.rm(outReal, { recursive: true, force: true });
        process.stderr.write("stage-evidence: required artifact not staged\n");
        process.exit(2);
        return;
    }

    // The manifest must never replace a staged evidence file.
    if (files.includes(manifestName)) {
        await fs.promises.rm(outReal, { recursive: true, force: true });
        process.stderr.write("stage-evidence: manifest name collides with a staged file\n");
        process.exit(2);
        return;
    }

    const manifestObj = {
        schema: "falcon.stage-manifest",
        v: 1,
        staged,
        files: files.sort(), // names already limited to NAME_CHARSET
        skipped: {
            charset: skippedCharset,
            notAllowed: skippedNotAllowed,
            notRegular: skippedNotRegular,
            tooLarge: skippedTooLarge,
            unreadableDirs: unreadableDirs.length,
        },
    };
    const manifestFile = SafeFs.resolveUnder(outReal, manifestName);
    const w = await SafeFs.writeAtomicPrivate(manifestFile, JSON.stringify(manifestObj));
    if (!w.ok) {
        process.stderr.write(`stage-evidence: failed to write manifest (${w.error})\n`);
        process.exit(1);
        return;
    }

    process.stdout.write(
        `stage-evidence: staged=${staged} skipped_charset=${skippedCharset} skipped_not_allowed=${skippedNotAllowed} ` +
            `skipped_not_regular=${skippedNotRegular} skipped_too_large=${skippedTooLarge} required_checked=${args.require.length} unreadable_dirs=${unreadableDirs.length}\n`
    );
}

if (require.main === module) {
    main().catch((e) => {
        process.stderr.write(`stage-evidence: unexpected failure (${(e && (e.code || e.name)) || "Error"})\n`);
        process.exit(1);
    });
}

module.exports = { parseArgs, globMatch, compileAllowList, isAllowed, listRegularFiles, MAX_FILE_BYTES, NAME_CHARSET };
