"use strict";

// Card R1: the npm publish boundary must stay closed. The publish job must
// never run repository code with its OIDC token, every action must be
// pinned, pack/publish stay separate, and verify-package.js must fail
// closed on any mismatch without ever touching a registry.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const root = path.resolve(__dirname, "..", "..");
const workflowPath = path.join(root, ".github", "workflows", "npm-publish.yml");
const workflowText = fs.readFileSync(workflowPath, "utf8");
const verifyScript = path.join(root, "scripts", "release", "verify-package.js");

function findJobs(text) {
  // Minimal line-based parse: good enough to find job blocks without a YAML
  // dependency, since this repo pins no yaml parser for scripts.
  const lines = text.split("\n");
  const jobs = {};
  let inJobs = false;
  let currentJob = null;
  let jobIndent = null;
  for (const line of lines) {
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (!inJobs) continue;
    const jobMatch = line.match(/^  (\S+):\s*$/);
    if (jobMatch) {
      currentJob = jobMatch[1];
      jobIndent = line.length - line.trimStart().length;
      jobs[currentJob] = [];
      continue;
    }
    if (currentJob) jobs[currentJob].push(line);
  }
  return jobs;
}

const jobs = findJobs(workflowText);

test("the workflow defines the pack, test, smoke and publish jobs", () => {
  assert.ok(jobs.pack, "missing pack job");
  assert.ok(jobs.test, "missing test job");
  assert.ok(jobs.smoke, "missing smoke job");
  assert.ok(jobs.publish, "missing publish job");
});

// R1.1: a single rule function, so the real workflow and every mutation are
// checked by the exact same logic instead of separate ad hoc assertions.
function checkWorkflowRules(text) {
  const problems = [];
  const foundJobs = findJobs(text);

  for (const [name, body] of Object.entries(foundJobs)) {
    const jobText = body.join("\n");
    const hasIdToken = /id-token:\s*write/.test(jobText);
    if (name === "publish") {
      if (!hasIdToken) problems.push("publish job must request id-token: write");
      if (/npm ci\b/.test(jobText)) problems.push("publish job must not run npm ci");
      if (/npm install(?!\s+--ignore-scripts)/.test(jobText)) problems.push("publish job must not run npm install");
      if (!/if:\s*github\.event_name == 'release'/.test(jobText)) {
        problems.push("publish job must only run for a real release");
      }
      if (!/npm publish[^\n]*--ignore-scripts/.test(jobText)) {
        problems.push("publish step must keep --ignore-scripts");
      }
      if (!/needs:\s*\[[^\]]*\bpack\b[^\]]*\]/.test(jobText)) {
        problems.push("publish job must list pack in needs");
      }
    } else if (hasIdToken) {
      problems.push(`job ${name} must not request id-token: write`);
    }
  }

  const unpinned = [...text.matchAll(/uses:\s*(\S+)/g)]
    .map((m) => m[1])
    .filter((ref) => !/@[0-9a-f]{40}(\s|#|$)/.test(ref));
  if (unpinned.length > 0) problems.push(`unpinned action reference(s): ${unpinned.join(", ")}`);

  return problems;
}

test("R1.1: the real workflow passes every rule with zero problems", () => {
  assert.deepEqual(checkWorkflowRules(workflowText), []);
});

test("R1.1: negative control - id-token added to pack is flagged", () => {
  const mutated = workflowText.replace(
    /(pack:\n(?:.*\n)*?\s+permissions:\n\s+contents: read\n)/,
    "$1      id-token: write\n",
  );
  assert.notEqual(mutated, workflowText, "mutation did not apply; fixture text drifted");
  assert.notDeepEqual(checkWorkflowRules(mutated), []);
});

test("R1.1: negative control - id-token added to test is flagged", () => {
  const mutated = workflowText.replace(
    /(test:\n(?:.*\n)*?\s+permissions:\n\s+contents: read\n)/,
    "$1      id-token: write\n",
  );
  assert.notEqual(mutated, workflowText, "mutation did not apply; fixture text drifted");
  assert.notDeepEqual(checkWorkflowRules(mutated), []);
});

test("R1.1: negative control - id-token added to smoke is flagged", () => {
  const mutated = workflowText.replace(
    /(smoke:\n(?:.*\n)*?\s+permissions:\n\s+contents: read\n)/,
    "$1      id-token: write\n",
  );
  assert.notEqual(mutated, workflowText, "mutation did not apply; fixture text drifted");
  assert.notDeepEqual(checkWorkflowRules(mutated), []);
});

test("R1.1: negative control - npm ci added to publish is flagged", () => {
  const mutated = workflowText.replace(
    /(publish:\n(?:.*\n)*?)(      - name: Publish the verified tarball)/,
    "$1      - run: npm ci\n$2",
  );
  assert.notEqual(mutated, workflowText, "mutation did not apply; fixture text drifted");
  assert.notDeepEqual(checkWorkflowRules(mutated), []);
});

test("R1.1: negative control - an unpinned action reference is flagged", () => {
  const mutated = workflowText.replace(
    /uses:\s*actions\/checkout@[0-9a-f]{40}/,
    "uses: actions/checkout@v7",
  );
  assert.notEqual(mutated, workflowText);
  assert.notDeepEqual(checkWorkflowRules(mutated), []);
});

test("R1.1: negative control - if: removed from publish is flagged", () => {
  const mutated = workflowText.replace(/^ {4}if: github\.event_name == 'release'\n/m, "");
  assert.notEqual(mutated, workflowText, "mutation did not apply; fixture text drifted");
  assert.notDeepEqual(checkWorkflowRules(mutated), []);
});

test("R1.1: negative control - --ignore-scripts removed from publish is flagged", () => {
  const mutated = workflowText.replace(
    "npm publish ./npm-release-candidate/package.tgz --provenance --access public --ignore-scripts",
    "npm publish ./npm-release-candidate/package.tgz --provenance --access public",
  );
  assert.notEqual(mutated, workflowText, "mutation did not apply; fixture text drifted");
  assert.notDeepEqual(checkWorkflowRules(mutated), []);
});

test("R1.1: negative control - publish losing needs: pack is flagged", () => {
  const mutated = workflowText.replace("needs: [pack, test, smoke, f4-stress]", "needs: [test, smoke, f4-stress]");
  assert.notEqual(mutated, workflowText, "mutation did not apply; fixture text drifted");
  assert.notDeepEqual(checkWorkflowRules(mutated), []);
});

test("R1.1: test and smoke jobs never upload an artifact (only pack does, and never under the publish name reused for writes)", () => {
  for (const name of ["test", "smoke"]) {
    assert.doesNotMatch(jobs[name].join("\n"), /upload-artifact/, `${name} job must not upload artifacts`);
  }
});

test("release/approved-candidates.json is excluded from the published package", () => {
  const pkg = require(path.join(root, "package.json"));
  assert.ok(!(pkg.files || []).some((f) => f.startsWith("release")));
});

// --- R1.2 / R1.3: functional checks on verify-package.js ---------------

function makeTarball(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, "package", rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  const tgz = path.join(dir, "out.tgz");
  execFileSync("tar", ["-czf", tgz, "-C", dir, "package"]);
  return tgz;
}

function baseFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-verify-test-"));
  const tgz = makeTarball(dir, {
    "package.json": JSON.stringify({ name: "falcon-automation", version: "9.9.9" }),
    "falcon.js": "#!/usr/bin/env node\n",
  });
  return { dir, tgz };
}

function run(args) {
  try {
    const out = execFileSync("node", [verifyScript, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { code: 0, out };
  } catch (error) {
    return { code: error.status, out: error.stderr ? error.stderr.toString() : "" };
  }
}

test("R1.2: a correctly recorded and approved candidate passes check without touching a registry", (t) => {
  const { dir, tgz } = baseFixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const candidatePath = path.join(dir, "candidate.json");
  const rec = run([
    "record", "--tgz", tgz, "--tag", "v9.9.9", "--repo", "org/repo", "--sha", "a".repeat(40), "--out", candidatePath,
  ]);
  assert.equal(rec.code, 0, rec.out);
  const candidate = JSON.parse(fs.readFileSync(candidatePath, "utf8"));
  const approvedPath = path.join(dir, "approved.json");
  fs.writeFileSync(approvedPath, JSON.stringify({ candidates: [candidate] }));

  const ok = run(["check", "--tgz", tgz, "--candidate", candidatePath, "--approved", approvedPath, "--pack-digest", candidate.sha512]);
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /OK/);
});

test("R1.2: wrong tag is rejected (TAG) without a registry write", (t) => {
  const { dir, tgz } = baseFixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const candidatePath = path.join(dir, "candidate.json");
  run(["record", "--tgz", tgz, "--tag", "v9.9.9", "--repo", "org/repo", "--sha", "a".repeat(40), "--out", candidatePath]);
  const candidate = JSON.parse(fs.readFileSync(candidatePath, "utf8"));
  const approvedPath = path.join(dir, "approved.json");
  fs.writeFileSync(approvedPath, JSON.stringify({ candidates: [{ ...candidate, tag: "v0.0.1" }] }));
  const result = run(["check", "--tgz", tgz, "--candidate", candidatePath, "--approved", approvedPath, "--pack-digest", candidate.sha512]);
  assert.equal(result.code, 1);
  assert.match(result.out, /^TAG/);
});

test("R1.2: wrong repo is rejected (REPO)", (t) => {
  const { dir, tgz } = baseFixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const candidatePath = path.join(dir, "candidate.json");
  run(["record", "--tgz", tgz, "--tag", "v9.9.9", "--repo", "org/repo", "--sha", "a".repeat(40), "--out", candidatePath]);
  const candidate = JSON.parse(fs.readFileSync(candidatePath, "utf8"));
  const approvedPath = path.join(dir, "approved.json");
  fs.writeFileSync(approvedPath, JSON.stringify({ candidates: [{ ...candidate, repo: "someone-else/fork" }] }));
  const result = run(["check", "--tgz", tgz, "--candidate", candidatePath, "--approved", approvedPath, "--pack-digest", candidate.sha512]);
  assert.equal(result.code, 1);
  assert.match(result.out, /^REPO/);
});

test("R1.2: wrong digest from the pack job is rejected (DIGEST)", (t) => {
  const { dir, tgz } = baseFixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const candidatePath = path.join(dir, "candidate.json");
  run(["record", "--tgz", tgz, "--tag", "v9.9.9", "--repo", "org/repo", "--sha", "a".repeat(40), "--out", candidatePath]);
  const candidate = JSON.parse(fs.readFileSync(candidatePath, "utf8"));
  const approvedPath = path.join(dir, "approved.json");
  fs.writeFileSync(approvedPath, JSON.stringify({ candidates: [candidate] }));
  const result = run(["check", "--tgz", tgz, "--candidate", candidatePath, "--approved", approvedPath, "--pack-digest", "f".repeat(128)]);
  assert.equal(result.code, 1);
  assert.match(result.out, /^DIGEST/);
});

test("R1.2: an entry without a commit sha passes, since a commit cannot contain its own hash", (t) => {
  const { dir, tgz } = baseFixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const candidatePath = path.join(dir, "candidate.json");
  run(["record", "--tgz", tgz, "--tag", "v9.9.9", "--repo", "org/repo", "--sha", "a".repeat(40), "--out", candidatePath]);
  const candidate = JSON.parse(fs.readFileSync(candidatePath, "utf8"));
  const approvedPath = path.join(dir, "approved.json");
  fs.writeFileSync(approvedPath, JSON.stringify({ candidates: [{ name: candidate.name, version: candidate.version, tag: candidate.tag, repo: candidate.repo, sha512: candidate.sha512 }] }));
  const result = run(["check", "--tgz", tgz, "--candidate", candidatePath, "--approved", approvedPath, "--pack-digest", candidate.sha512]);
  assert.equal(result.code, 0, result.out);
});

test("R1.2: empty approved candidates list is rejected (APPROVAL)", (t) => {
  const { dir, tgz } = baseFixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const candidatePath = path.join(dir, "candidate.json");
  run(["record", "--tgz", tgz, "--tag", "v9.9.9", "--repo", "org/repo", "--sha", "a".repeat(40), "--out", candidatePath]);
  const candidate = JSON.parse(fs.readFileSync(candidatePath, "utf8"));
  const approvedPath = path.join(dir, "approved.json");
  fs.writeFileSync(approvedPath, JSON.stringify({ candidates: [] }));
  const result = run(["check", "--tgz", tgz, "--candidate", candidatePath, "--approved", approvedPath, "--pack-digest", candidate.sha512]);
  assert.equal(result.code, 1);
  assert.match(result.out, /^APPROVAL/);
});

test("R1.2: missing approved-candidates.json file is rejected (MISSING_FILE)", (t) => {
  const { dir, tgz } = baseFixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const candidatePath = path.join(dir, "candidate.json");
  run(["record", "--tgz", tgz, "--tag", "v9.9.9", "--repo", "org/repo", "--sha", "a".repeat(40), "--out", candidatePath]);
  const candidate = JSON.parse(fs.readFileSync(candidatePath, "utf8"));
  const result = run(["check", "--tgz", tgz, "--candidate", candidatePath, "--approved", path.join(dir, "nope.json"), "--pack-digest", candidate.sha512]);
  assert.equal(result.code, 1);
  assert.match(result.out, /^MISSING_FILE/);
});

test("R1.2: altered package.json metadata inside the tarball is rejected (METADATA)", (t) => {
  const { dir, tgz } = baseFixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const candidatePath = path.join(dir, "candidate.json");
  run(["record", "--tgz", tgz, "--tag", "v9.9.9", "--repo", "org/repo", "--sha", "a".repeat(40), "--out", candidatePath]);
  const candidate = JSON.parse(fs.readFileSync(candidatePath, "utf8"));
  // Tamper the recorded candidate's version so it diverges from the tarball.
  candidate.version = "1.0.0";
  fs.writeFileSync(candidatePath, JSON.stringify(candidate));
  const approvedPath = path.join(dir, "approved.json");
  fs.writeFileSync(approvedPath, JSON.stringify({ candidates: [candidate] }));
  const result = run(["check", "--tgz", tgz, "--candidate", candidatePath, "--approved", approvedPath, "--pack-digest", candidate.sha512]);
  assert.equal(result.code, 1);
  assert.match(result.out, /^METADATA/);
});

test("R1.3: a substituted artifact (different tgz bytes) fails closed even though the candidate record is unchanged", (t) => {
  const { dir, tgz } = baseFixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const candidatePath = path.join(dir, "candidate.json");
  run(["record", "--tgz", tgz, "--tag", "v9.9.9", "--repo", "org/repo", "--sha", "a".repeat(40), "--out", candidatePath]);
  const candidate = JSON.parse(fs.readFileSync(candidatePath, "utf8"));
  const approvedPath = path.join(dir, "approved.json");
  fs.writeFileSync(approvedPath, JSON.stringify({ candidates: [candidate] }));

  // Substitute: same name/version, different file contents -> different digest.
  const swapped = makeTarball(fs.mkdtempSync(path.join(os.tmpdir(), "falcon-verify-swap-")), {
    "package.json": JSON.stringify({ name: "falcon-automation", version: "9.9.9" }),
    "falcon.js": "#!/usr/bin/env node\n// tampered\n",
  });
  const result = run(["check", "--tgz", swapped, "--candidate", candidatePath, "--approved", approvedPath, "--pack-digest", candidate.sha512]);
  assert.equal(result.code, 1);
  assert.match(result.out, /^DIGEST/);
});

// --- R1.3: run the publish job's own `run:` steps, not a rewritten stand-in ---

function extractRunBlock(jobText, afterMarker) {
  const idx = jobText.indexOf(afterMarker);
  assert.notEqual(idx, -1, `marker not found: ${afterMarker}`);
  const rest = jobText.slice(idx);
  const blockMatch = rest.match(/run:\s*\|\n([\s\S]*?)(?=\n\s*- name:|\n\s*- uses:|$)/);
  if (blockMatch) {
    const lines = blockMatch[1].split("\n");
    const indents = lines.filter((l) => l.trim()).map((l) => l.match(/^(\s*)/)[1].length);
    const indent = Math.min(...indents);
    return lines.map((l) => l.slice(indent)).join("\n").trimEnd();
  }
  const inlineMatch = rest.match(/run:\s*(.+)/);
  assert.ok(inlineMatch, `no run block found after ${afterMarker}`);
  return inlineMatch[1];
}

function extractWorkingDirectory(jobText, afterMarker) {
  const idx = jobText.indexOf(afterMarker);
  const rest = jobText.slice(idx, idx + 400);
  const m = rest.match(/working-directory:\s*(\S+)/);
  return m ? m[1] : null;
}

const publishJobText = jobs.publish.join("\n");
const verifyStepScript = extractRunBlock(publishJobText, "Verify the artifact against the pack digest");
const publishStepScript = extractRunBlock(publishJobText, "Publish the verified tarball");
const publishStepCwd = extractWorkingDirectory(publishJobText, "Publish the verified tarball");
assert.equal(publishStepCwd, "..", "publish step must run outside the checkout (working-directory: ..)");

function runnerLayout() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-runner-"));
  const checkout = path.join(root, "checkout");
  fs.mkdirSync(path.join(checkout, "scripts", "release"), { recursive: true });
  fs.mkdirSync(path.join(checkout, "release"), { recursive: true });
  fs.copyFileSync(verifyScript, path.join(checkout, "scripts", "release", "verify-package.js"));
  const candidateDir = path.join(root, "npm-release-candidate");
  fs.mkdirSync(candidateDir, { recursive: true });
  return { root, checkout, candidateDir };
}

function installNpmShim() {
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-npm-shim-"));
  const shimPath = path.join(shimDir, "npm");
  const logFile = path.join(shimDir, "publish.log");
  fs.writeFileSync(
    shimPath,
    `#!/usr/bin/env bash\nif [ "$1" = "publish" ]; then echo "SIMULATED_PUBLISH $*" > "${logFile}"; exit 0; fi\nexit 1\n`,
  );
  fs.chmodSync(shimPath, 0o755);
  return { shimDir, logFile };
}

function runWorkflowStep(script, cwd, shimDir) {
  try {
    const out = execFileSync("bash", ["-c", script], {
      cwd,
      env: { ...process.env, PATH: `${shimDir}:${process.env.PATH}` },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, out };
  } catch (error) {
    return { code: error.status, out: (error.stderr || "").toString() };
  }
}

test("R1.3: the publish job's own run steps publish through the shim for a matching, approved candidate", (t) => {
  const { dir, tgz } = baseFixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const candidatePath = path.join(dir, "candidate.json");
  run(["record", "--tgz", tgz, "--tag", "v9.9.9", "--repo", "org/repo", "--sha", "a".repeat(40), "--out", candidatePath]);
  const candidate = JSON.parse(fs.readFileSync(candidatePath, "utf8"));

  const { root, checkout, candidateDir } = runnerLayout();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.copyFileSync(tgz, path.join(candidateDir, "package.tgz"));
  fs.copyFileSync(candidatePath, path.join(candidateDir, "candidate.json"));
  fs.writeFileSync(path.join(checkout, "release", "approved-candidates.json"), JSON.stringify({ candidates: [candidate] }));

  const { shimDir, logFile } = installNpmShim();
  t.after(() => fs.rmSync(shimDir, { recursive: true, force: true }));

  const verify = runWorkflowStep(
    verifyStepScript.replace("${{ needs.pack.outputs.digest }}", candidate.sha512),
    checkout,
    shimDir,
  );
  assert.equal(verify.code, 0, verify.out);

  const publish = runWorkflowStep(publishStepScript, root, shimDir);
  assert.equal(publish.code, 0, publish.out);
  assert.match(fs.readFileSync(logFile, "utf8"), /SIMULATED_PUBLISH/);
});

test("R1.3: a changed tarball leaves the publish shim uncalled", (t) => {
  const { dir, tgz } = baseFixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const candidatePath = path.join(dir, "candidate.json");
  run(["record", "--tgz", tgz, "--tag", "v9.9.9", "--repo", "org/repo", "--sha", "a".repeat(40), "--out", candidatePath]);
  const candidate = JSON.parse(fs.readFileSync(candidatePath, "utf8"));

  const { root, checkout, candidateDir } = runnerLayout();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const swapped = makeTarball(fs.mkdtempSync(path.join(os.tmpdir(), "falcon-verify-swap2-")), {
    "package.json": JSON.stringify({ name: "falcon-automation", version: "9.9.9" }),
    "falcon.js": "#!/usr/bin/env node\n// tampered\n",
  });
  fs.copyFileSync(swapped, path.join(candidateDir, "package.tgz"));
  fs.copyFileSync(candidatePath, path.join(candidateDir, "candidate.json"));
  fs.writeFileSync(path.join(checkout, "release", "approved-candidates.json"), JSON.stringify({ candidates: [candidate] }));

  const { shimDir, logFile } = installNpmShim();
  t.after(() => fs.rmSync(shimDir, { recursive: true, force: true }));

  const verify = runWorkflowStep(
    verifyStepScript.replace("${{ needs.pack.outputs.digest }}", candidate.sha512),
    checkout,
    shimDir,
  );
  assert.equal(verify.code, 1, "verify step must fail closed on a changed tarball");
  assert.equal(fs.existsSync(logFile), false, "npm publish must never be invoked when verify failed");
});

test("R1.3: a missing approval leaves the publish shim uncalled", (t) => {
  const { dir, tgz } = baseFixture();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const candidatePath = path.join(dir, "candidate.json");
  run(["record", "--tgz", tgz, "--tag", "v9.9.9", "--repo", "org/repo", "--sha", "a".repeat(40), "--out", candidatePath]);
  const candidate = JSON.parse(fs.readFileSync(candidatePath, "utf8"));

  const { root, checkout, candidateDir } = runnerLayout();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.copyFileSync(tgz, path.join(candidateDir, "package.tgz"));
  fs.copyFileSync(candidatePath, path.join(candidateDir, "candidate.json"));
  // No matching entry in approved-candidates.json.
  fs.writeFileSync(path.join(checkout, "release", "approved-candidates.json"), JSON.stringify({ candidates: [] }));

  const { shimDir, logFile } = installNpmShim();
  t.after(() => fs.rmSync(shimDir, { recursive: true, force: true }));

  const verify = runWorkflowStep(
    verifyStepScript.replace("${{ needs.pack.outputs.digest }}", candidate.sha512),
    checkout,
    shimDir,
  );
  assert.equal(verify.code, 1, "verify step must fail closed on no approval");
  assert.equal(fs.existsSync(logFile), false, "npm publish must never be invoked when verify failed");
});

test("R1: pack records an SBOM from the packed tarball, without running scripts, before upload", () => {
  const pack = jobs.pack.join("\n");
  assert.match(pack, /npm install --package-lock-only --ignore-scripts [^\n]*release-candidate\/package\.tgz/);
  const sbom = pack.indexOf("npm sbom --package-lock-only --sbom-format=cyclonedx");
  assert.ok(sbom > -1 && sbom < pack.indexOf("actions/upload-artifact"));
  assert.match(pack, /release-candidate\/sbom\.cdx\.json/);
});
