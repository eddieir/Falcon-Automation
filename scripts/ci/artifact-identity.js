"use strict";

/**
 * CI artifact identity + multi-project isolation helpers (#95, E3/E4/E7).
 *
 * Every CI artifact must be addressable by an explicit
 * {project, run, commit, shard} identity, and must be written/read under a
 * root keyed by project id so two projects' artifacts can never collide or
 * cross over, even with adversarial (traversal / collision) names.
 *
 * Path resolution is delegated to the existing SafeFs.resolveUnder, which
 * already rejects traversal, forbidden characters, and symlink escapes
 * (Limits.NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/). This module adds no new
 * filesystem primitive; it only builds identity-keyed paths and validates
 * the identity fields themselves before handing names to SafeFs.
 */

const path = require("path");
const SafeFs = require("../../src/core/parallel/SafeFs");
const Limits = require("../../src/core/parallel/Limits");

class ArtifactIdentityError extends Error {
    constructor(code, message) {
        super(String(message || code).slice(0, 200));
        this.name = "ArtifactIdentityError";
        this.code = code;
    }
}

function _validateField(name, value) {
    if (typeof value !== "string" || !Limits.NAME_PATTERN.test(value) || /^\.+$/.test(value)) {
        throw new ArtifactIdentityError("IDENTITY_FIELD_INVALID", `invalid ${name}`);
    }
    return value;
}

/**
 * Build and validate a full artifact identity. Throws ArtifactIdentityError
 * on any missing/invalid/adversarial field (traversal sequences, path
 * separators, null bytes, forbidden chars all rejected by NAME_PATTERN).
 */
function makeIdentity({ project, run, commit, shard }) {
    return {
        project: _validateField("project", project),
        run: _validateField("run", run),
        commit: _validateField("commit", commit),
        shard: _validateField("shard", shard),
    };
}

/**
 * Resolve the on-disk artifact path for an identity under a per-project
 * artifactsRoot. Layout: <artifactsRoot>/<project>/<run>/<commit>/<shard>
 * Each path segment is independently validated and re-validated by
 * SafeFs.resolveUnder against the real root, so a crafted shard/commit name
 * cannot escape its project directory nor collide with another project's.
 */
function resolveArtifactPath(artifactsRoot, identity) {
    const id = makeIdentity(identity);
    return SafeFs.resolveUnder(artifactsRoot, id.project, id.run, id.commit, id.shard);
}

/**
 * True if two identities would resolve to disjoint directories (no
 * collision) under the same artifactsRoot. Used by the isolation tests to
 * assert that two disposable "projects" never share a path.
 */
function isIsolated(artifactsRoot, identityA, identityB) {
    const a = resolveArtifactPath(artifactsRoot, identityA);
    const b = resolveArtifactPath(artifactsRoot, identityB);
    if (a === b) return false;
    const relAtoB = path.relative(a, b);
    const relBtoA = path.relative(b, a);
    // Disjoint means neither is an ancestor directory of the other.
    const aIsAncestorOfB = relAtoB !== "" && !relAtoB.startsWith("..") && !path.isAbsolute(relAtoB);
    const bIsAncestorOfA = relBtoA !== "" && !relBtoA.startsWith("..") && !path.isAbsolute(relBtoA);
    return !aIsAncestorOfB && !bIsAncestorOfA;
}

module.exports = { makeIdentity, resolveArtifactPath, isIsolated, ArtifactIdentityError };
