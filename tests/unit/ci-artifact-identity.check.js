"use strict";

const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { makeIdentity, resolveArtifactPath, isIsolated, ArtifactIdentityError } = require("../../scripts/ci/artifact-identity");
const { SafeFsError } = require("../../src/core/parallel/SafeFs");

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    process.stdout.write(`ok - ${name}\n`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-ci-artifact-"));

test("valid identity resolves under root", () => {
    const id = makeIdentity({ project: "proj-a", run: "run-1", commit: "deadbeef", shard: "shard-1" });
    const p = resolveArtifactPath(root, id);
    assert.ok(p.startsWith(fs.realpathSync(root)));
    assert.ok(p.endsWith(path.join("proj-a", "run-1", "deadbeef", "shard-1")));
});

test("missing identity fields are rejected", () => {
    assert.throws(() => makeIdentity({ project: "p", run: "r", commit: "c" }), ArtifactIdentityError);
    assert.throws(() => makeIdentity({}), ArtifactIdentityError);
});

test("adversarial traversal in any field is rejected", () => {
    const traversalCases = [
        { project: "../etc", run: "r", commit: "c", shard: "s" },
        { project: "p", run: "../../escape", commit: "c", shard: "s" },
        { project: "p", run: "r", commit: "..", shard: "s" },
        { project: "p", run: "r", commit: "c", shard: "../../../../etc/passwd" },
        { project: "p/with/slash", run: "r", commit: "c", shard: "s" },
    ];
    for (const bad of traversalCases) {
        assert.throws(() => resolveArtifactPath(root, bad), (err) => err instanceof ArtifactIdentityError);
    }
});

test("null-byte and forbidden-character names are rejected", () => {
    assert.throws(() => resolveArtifactPath(root, { project: "p\0x", run: "r", commit: "c", shard: "s" }));
    assert.throws(() => resolveArtifactPath(root, { project: "p", run: "r", commit: "c", shard: "s;rm -rf" }));
});

test("dot-only names are rejected", () => {
    for (const dotName of [".", "..", "...", "...."]) {
        assert.throws(() => resolveArtifactPath(root, { project: dotName, run: "r", commit: "c", shard: "s" }));
    }
});

test("two disposable projects never collide: same run/commit/shard, different project ids", () => {
    const a = { project: "project-alpha", run: "run-9", commit: "cafef00d", shard: "shard-1" };
    const b = { project: "project-beta", run: "run-9", commit: "cafef00d", shard: "shard-1" };
    const pa = resolveArtifactPath(root, a);
    const pb = resolveArtifactPath(root, b);
    assert.notStrictEqual(pa, pb);
    assert.ok(isIsolated(root, a, b), "distinct projects must resolve to isolated (non-nested) paths");
});

test("collision attempt: identical identity fields produce identical path (expected, not a bug) but distinct identities never collide", () => {
    const id = { project: "p1", run: "r1", commit: "c1", shard: "s1" };
    const p1 = resolveArtifactPath(root, id);
    const p2 = resolveArtifactPath(root, { ...id });
    assert.strictEqual(p1, p2, "same identity deterministically resolves to the same path");

    const different = { project: "p1", run: "r1", commit: "c1", shard: "s2" };
    assert.ok(isIsolated(root, id, different));
});

test("SafeFs still enforces symlink-escape protection beneath resolveArtifactPath", () => {
    // Construct the project/run/commit dir, then symlink the shard name to
    // somewhere outside root; resolveArtifactPath must refuse to treat it
    // as inside root once it exists as an escaping symlink.
    const id = { project: "esc-proj", run: "esc-run", commit: "esc-commit", shard: "esc-shard" };
    const dir = path.join(fs.realpathSync(root), id.project, id.run, id.commit);
    fs.mkdirSync(dir, { recursive: true });
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-ci-outside-"));
    const linkPath = path.join(dir, id.shard);
    fs.symlinkSync(outside, linkPath);
    try {
        assert.throws(() => resolveArtifactPath(root, id), (err) => err instanceof SafeFsError || err instanceof ArtifactIdentityError);
    } finally {
        fs.rmSync(linkPath, { force: true });
    }
});

process.stdout.write(`\n${passed} passing\n`);
