"use strict";

/**
 * Builds and checks the release record for the publish boundary (card R1).
 * Never contacts a registry. Node built-ins plus the system `tar` binary
 * (already required to read a .tgz; no new dependency).
 *
 * Usage:
 *   node verify-package.js record --tgz <path> --tag <tag> --repo <owner/repo> --sha <commitSha> --out <candidate.json>
 *   node verify-package.js check --tgz <path> --candidate <candidate.json> --approved <approved-candidates.json> --pack-digest <sha512hex>
 *
 * Exit codes: 0 ok, 1 rejected (one-line reason code on stderr), 2 usage error.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");

function fail(code, message) {
  process.stderr.write(`${code}${message ? `: ${message}` : ""}\n`);
  process.exit(1);
}

function usage(message) {
  process.stderr.write(`USAGE${message ? `: ${message}` : ""}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!key || !key.startsWith("--")) usage(`bad flag ${key}`);
    out[key.slice(2)] = argv[i + 1];
  }
  return out;
}

function sha512(filePath) {
  const data = fs.readFileSync(filePath);
  return crypto.createHash("sha512").update(data).digest("hex");
}

function inventory(tgzPath) {
  // System tar can list a gzip tarball without extracting it anywhere.
  const out = execFileSync("tar", ["-tzf", tgzPath], { encoding: "utf8" });
  return out.split("\n").filter(Boolean).sort();
}

function readPackageJsonFromTgz(tgzPath) {
  const tmp = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "falcon-verify-"));
  try {
    execFileSync("tar", ["-xzf", tgzPath, "-C", tmp, "package/package.json"]);
    return JSON.parse(fs.readFileSync(path.join(tmp, "package", "package.json"), "utf8"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Read the tarball's bytes exactly once, write them to a private temp copy,
// and run every check (digest, package.json extraction, inventory listing)
// against that snapshot. This closes a TOCTOU gap where the file on disk
// could change between separate reads.
function withTarballSnapshot(tgzPath, fn) {
  const tmp = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "falcon-verify-snap-"));
  try {
    const data = fs.readFileSync(tgzPath);
    const snapshot = path.join(tmp, "snapshot.tgz");
    fs.writeFileSync(snapshot, data);
    return fn(snapshot, data);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function readRecord(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) || {};
  } catch {
    return fail("MALFORMED", `${path.basename(file)} is not readable JSON`);
  }
}

function record(args) {
  const { tgz, tag, repo, sha, out } = args;
  if (!tgz || !tag || !repo || !sha || !out) usage("record needs --tgz --tag --repo --sha --out");
  if (!fs.existsSync(tgz)) fail("MISSING_FILE", tgz);
  const candidate = withTarballSnapshot(tgz, (snapshot, data) => {
    const pkg = readPackageJsonFromTgz(snapshot);
    const files = inventory(snapshot);
    if (files.some((f) => f === "package/release/approved-candidates.json")) {
      fail("INVENTORY", "approved-candidates.json must not be packaged");
    }
    return {
      sha,
      repo,
      name: pkg.name,
      version: pkg.version,
      tag,
      sha512: crypto.createHash("sha512").update(data).digest("hex"),
      inventory: files,
    };
  });
  fs.writeFileSync(out, `${JSON.stringify(candidate, null, 2)}\n`);
  process.stdout.write(`${candidate.sha512}\n`);
  return candidate;
}

function check(args) {
  const { tgz, candidate: candidatePath, approved: approvedPath, "pack-digest": packDigest } = args;
  if (!tgz || !candidatePath || !approvedPath || !packDigest) {
    usage("check needs --tgz --candidate --approved --pack-digest");
  }
  if (!fs.existsSync(tgz)) fail("MISSING_FILE", tgz);
  if (!fs.existsSync(candidatePath)) fail("MISSING_FILE", candidatePath);
  if (!fs.existsSync(approvedPath)) fail("MISSING_FILE", approvedPath);

  const candidate = readRecord(candidatePath);
  const approvedData = readRecord(approvedPath);
  const approvedList = Array.isArray(approvedData.candidates) ? approvedData.candidates : [];
  if (approvedList.length === 0) fail("APPROVAL", "approved-candidates.json has no approved candidates");

  withTarballSnapshot(tgz, (snapshot, data) => {
    const actualDigest = crypto.createHash("sha512").update(data).digest("hex");
    if (actualDigest !== packDigest) fail("DIGEST", "artifact digest does not match the pack job output");
    if (actualDigest !== candidate.sha512) fail("DIGEST", "artifact digest does not match the recorded candidate");

    const pkg = readPackageJsonFromTgz(snapshot);
    if (pkg.name !== candidate.name || pkg.version !== candidate.version) {
      fail("METADATA", "tarball package.json does not match the candidate record");
    }

    const approved = approvedList.find((c) => c && c.version === candidate.version);
    if (!approved) fail("APPROVAL", `no approved candidate for version ${candidate.version}`);
    if (approved.sha512 !== actualDigest) fail("DIGEST", "artifact digest does not match the approved candidate");
    if (approved.tag !== candidate.tag) fail("TAG", "tag does not match the approved candidate");
    if (approved.repo !== candidate.repo) fail("REPO", "repo does not match the approved candidate");
    // No commit sha here: the entry is read from the tagged commit, which cannot name itself. The digest binds the content.
    if (approved.name !== pkg.name) fail("METADATA", "package name does not match the approved candidate");

    const files = inventory(snapshot);
    if (files.some((f) => f === "package/release/approved-candidates.json")) {
      fail("INVENTORY", "approved-candidates.json must not be packaged");
    }
    if (JSON.stringify(files) !== JSON.stringify(candidate.inventory)) {
      fail("INVENTORY", "tarball contents do not match the candidate record");
    }
  });

  process.stdout.write("OK\n");
  return true;
}

function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  if (cmd === "record") return record(args);
  if (cmd === "check") return check(args);
  return usage(`unknown command ${cmd}`);
}

module.exports = { sha512, inventory, readPackageJsonFromTgz, record, check };

if (require.main === module) main();
