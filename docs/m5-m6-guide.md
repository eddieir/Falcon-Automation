# M5/M6 guide: opt-in impact selection, run budgets, failure clusters, retention and audit export

Status: **partially implemented, opt-in**. Baseline `f01e901`. Design record: [docs/architecture/m5-m6-design.md](architecture/m5-m6-design.md) (a proposed ADR). Every capability below is off unless you pass its flag or run its script. Default runs, exit codes and report keys are unchanged.

Status labels used here follow [the capability truth table](CAPABILITY-TRUTH-TABLE.md): `PARTIAL` means implemented with unit-level tests, with a stated limit. `UNVERIFIED` means no executable evidence yet. `PLANNED` means no implementation.

## Who this is for

- **Test engineers** who want to run a subset of journeys for a diff, or cap a run's time and AI spend.
- **CI owners** who copy the CI templates and need the gate and artifact rules.
- **Operators** who manage the history directory, retention and audit export keys.

## 1. Impact selection (`PARTIAL`, opt-in)

Flags, parsed by `parseImpactArgs` in `src/core/parallel/Args.js`:

| Flag | Meaning |
| --- | --- |
| `--select-impacted=<map file>` | Run only journeys the impact map selects for the diff. Requires `--base`. |
| `--base=<40-hex sha>` | Git base revision to diff against. Must be a full lowercase SHA. Valid only with `--select-impacted`. |
| `--mandatory=<id,id,...>` | Gate IDs that selection can never skip, even if the map does not mention them. Valid only with `--select-impacted`; otherwise exit 2. At most 200 IDs. |
| `--full-run` | Run everything. Always wins over a selection. |

Example (replace the SHA and map path with your own):

```bash
node falcon.js --select-impacted=config/impact-map.json --base=<40-hex-sha>
```

### Impact-map format

`falcon.impact-map` v1, JSON, at most 256 KiB, nesting depth at most 6, at most 1000 entries. Keys are strict.

```json
{
  "schema": "falcon.impact-map",
  "version": 1,
  "project": "my-project",
  "baseRevision": "<40-hex-sha>",
  "entries": [
    { "path": "src/checkout/**", "tests": ["checkout-flow"], "journeys": ["checkout"], "risk": "high" }
  ],
  "global": ["config/**"],
  "mapDigest": "<sha256 of the canonical map without mapDigest>"
}
```

`mapDigest` is a plain SHA-256 integrity check over the canonical map. It detects accidental edits. It is not a signature.

### When selection falls back to a full run

Any of these yields `mode: "full"` with a reason code, and a warning is logged. The run is never silently reduced:

- no map, unreadable map, malformed map, or digest mismatch (`invalid`);
- a map entry with no tests and no journeys (`empty-entry`), or a catch-all glob such as `**`, `*`, `**/*`, `**/**` or `*/**` (any pattern made only of `*` and `/`) that cannot narrow the selection (`catch-all-glob`);
- `project` does not match the run (`project-mismatch`), or the map's `baseRevision` is not a Git ancestor of both `--base` and the current head (`stale-map`). The map is read only from the `--base` commit (`git show <base>:<path>`), so it can never contain that commit's own SHA: `baseRevision` names the earlier commit the map was computed against, and changed paths are computed from `baseRevision` to head so every change since the map was computed is considered;
- the map file itself changed between `baseRevision` and head, an entry lists the same test id twice, or the working tree has uncommitted or untracked files (they are treated as changed paths, or the run falls back to full when they cannot be enumerated);
- a changed path matches no entry;
- a changed path matches a global, config, lockfile or `package.json` glob;
- (overlapping globs are allowed: when several entries match a path their test sets are unioned; there is no ambiguity fallback for overlap);
- Git fails, or a changed path or ID is unknown.

Mandatory gates are never skippable. A skipped test is reported as `NOT_TESTED`, not as passed, and any run with a `NOT_TESTED` outcome is reported `verification: "UNVERIFIED"` and `completion: "PARTIAL"`, never VERIFIED.

**Trusted map:** the map is read from the base revision (`git show <base>:<path>`, no shell, validated SHA, size-capped at 256 KB), never from the working tree, so a change cannot widen its own selection by editing the map it ships. If the base revision has no such file the run falls back to full. A change to the map file itself is caught only because that path appears in the changed paths and is unmapped or global; its content is not diffed. Glob matching is linear-time and bounded in length and wildcard count.

Changed paths come from `git diff --name-status -z -M <base> <head>` run through `execFile` with no shell. Renames are split into delete and add. The shard plan digest covers the selected set.

**Verification status:** unit and process-level tests exist (`tests/unit/Impact.check.js`, `ImpactBudgetCli.check.js`, `ImpactBenchmark.check.js`). The detection benchmark is on a synthetic fixture only. A hermetic end-to-end browser run of these flags is listed under limitations until it is evidenced.

## 2. Run budgets (`PARTIAL`, opt-in)

| Flag | Limit |
| --- | --- |
| `--max-wall-ms=N` | Wall-clock time |
| `--max-pages=N` | Pages visited |
| `--max-browsers=N` | Browser instances |
| `--max-provider-attempts=N` | AI provider calls |
| `--max-tokens-per-step=N` | Tokens per step |
| `--max-tokens-run=N` | Tokens per run |
| `--max-retries-per-step=N` | Retries per step |
| `--budget-global-cap` | Single shared cap across shard processes. Refused with `--shard` (exit 2). |

Each value must be a strictly positive integer. Zero, negative, decimal and non-numeric values are rejected. An unset limit is unlimited, which is today's behavior.

Accounting semantics:

- **Estimated:** the amount reserved before a step starts. It is charged up front.
- **Observed:** the amount reported after the step settles. It replaces the estimate.
- **Unknown:** the provider or step returned no usage, or reported a malformed value (NaN, infinite, negative or non-numeric). The estimate stays charged, and the run counts `unknownUsage`. Unknown is never treated as zero.
- **Exhausted:** no new step starts after the limit is reached. The run is marked `verification: "UNVERIFIED"` and `completion: "PARTIAL"`, and exits non-zero. Real failures are kept.
- **Shards:** the parent divides each limit across shards (floor split, remainder to the lowest shard). The merge rejects shard sums above the global limit.

Cost is reported in the currency-less units the run uses. Falcon does not convert to money and makes no savings claim. The `pricing` field is `currency: null`.

**Verification status:** `tests/unit/RunBudget.check.js` and `tests/unit/SchedulerBudget.check.js` cover the contract, including malformed observed values. End-to-end CLI proof is limited as described above.

## 3. Failure clusters (`PARTIAL`)

`clusterFailures` in `src/core/FailureClusters.js` is pure and deterministic. It uses no LLM and makes no repairs.

Output: `falcon.failure-clusters` v1, with `clusters`, `unresolved` and `overflow`. Each cluster has:

- `signature`: SHA-256 of a normalized error shape, class, project and journey, with `action` included. Timestamps, UUIDs, hex, numbers, quoted values, URL queries and paths are stripped before hashing.
- `class`: one of `locator`, `network`, `infrastructure`, `timeout`, `assertion`, `business`, `unknown`. Rules are applied in order, first match wins. `unknown` is never merged into another class.
- `count`, `ids` (at most 50, with a truncation flag), `exemplar`, and `evidenceIds` that exist in the input.
- `confidence`: `exact-signature` (same normalized shape), `class-only` (class rule matched, shape differs), or `unclassified`.
- `triage`: the rule text that matched. It is guidance, not a diagnosis.

Limits: at most 200 clusters; the rest are counted in `overflow`. Original outcomes are not modified.

**Measured result, synthetic only:** on a 500-failure fixture with 25 causes, precision, recall and purity were 1.0. That fixture was written by Falcon's authors. It does **not** show that clustering generalizes to real suites or to other applications.

## 4. Retention and audit export (`PARTIAL`)

Script: `scripts/history-retention.js`. Its header documents usage and exit codes. Run it with `node`; this guide does not add an npm script.

```bash
node scripts/history-retention.js plan   --root=<history-dir> --policy=<policy.json>
node scripts/history-retention.js apply  --root=<history-dir> --policy=<policy.json> --apply
node scripts/history-retention.js export --root=<history-dir> --project=<name> --out=<export.json> --alg=ed25519
node scripts/history-retention.js verify --export=<export.json>
```

Exit codes:

- `0`: success. For `verify`, the export is authentic.
- `1`: `verify` only. The export is tampered, has a wrong or missing key, has a malformed shape, or is unsigned legacy data.
- `2`: usage or invalid input. This includes `apply` without `--apply`, an invalid `--alg`, and `export` without `FALCON_AUDIT_KEY_FILE`.

### Storage-class inventory

| Class | Default | Notes |
| --- | --- | --- |
| `run_history.json` | On, minimal | Run outcomes and identifiers. |
| Reports | Per run | Generated by the run. |
| Healing and locator memory | Per project | Locator decisions. |
| Screenshots, traces, logs | **Opt-in, sensitive, excluded by default** | Only if you explicitly create the class and policy entry. |

### Retention policy

`falcon.retention` v1, per project. `maxAgeDays` must be 1 to 3650. Records with `active`, `approval` or `trust` protection are never deleted. `plan` is a dry run and writes nothing. `apply` deletes only with `--apply`. Deletion stays under the managed root, refuses symlinks and hard links, and re-checks before removal. Corrupt records move to `quarantine/`; they are never silently dropped.

### Audit export and key handling

- The export carries a manifest with per-file SHA-256 digests, sanitized allowlisted records, and a `signature` block (`ed25519` or `hmac-sha256`).
- Set `FALCON_AUDIT_KEY_FILE` to a key file you provision yourself. It must be a regular file, not a symlink, with mode `0600`. Falcon never creates, exports, prints or logs key bytes. Only a key fingerprint (`keyId`) is written to the export.
- `verify` rejects tampered, truncated, unknown-version or wrong-key exports. Unsigned history is reported as `unauthenticated-legacy`, not as verified. A plain digest is labelled "digest" and is not a signature.
- **Key rotation and revocation are not defined.** Operators must manage them outside Falcon.

### Limits, stated verbatim

Retention settings support internal data minimization. They are not compliance certification and do not by themselves meet any statutory deletion duty. Deletion is confined to managed roots and is best-effort under the documented TOCTOU limit. Audit exports give integrity and authenticity only for operator-provisioned keys. No RBAC is provided.

Further limits:

- **TOCTOU:** Node cannot unlink atomically after a check. A writer with access to the managed root could swap a file between the check and the unlink. The window is narrowed, not closed.
- Records are assumed to contain no regulated personal data. This has not been verified.

## 5. CI templates and CodeQL status

- `docs/ci/README.md` describes the GitHub reusable workflow and the GitLab template. Neither is active until copied to the correct location. GitHub runs only `.github/workflows/`; GitLab runs only `.gitlab-ci.yml` at the project root.
- Local checks: `scripts/ci/workflow-lint.js`, `scripts/ci/ci-aggregate-gate.js`, `scripts/ci/artifact-identity.js`, and unit tests `tests/unit/ci-*.check.js`.
- **GitLab: `UNVERIFIED`.** No hosted GitLab run has been observed. Do not describe it as working.
- **CodeQL and Dependabot (#137): still open.** `scripts/ci/codeql-gate.js` classifies check results. Neutral and skipped results count as failures. The classifier is advisory: the repository ruleset has no required status checks, so it cannot block a merge. Closing the issue needs either a real Dependabot PR with both analyses completing, or CTO approval of the policy in [docs/security/codeql-dependabot-policy.md](security/codeql-dependabot-policy.md). The CTO holds final authority.
- No hosted CI evidence exists yet for this revision.

## 6. Upgrade and rollback

- Nothing changes unless you pass the new flags or run the new script. Existing history stays readable and is marked legacy on export.
- **Rollback:** omit the flags. To revert the code, revert the commits. No data migration is involved. Schemas are additive: old readers ignore new optional sections.
- New schema versions are explicit. An unknown version is rejected.

## 7. Limitations summary

- Impact selection is only as good as the map. Unmapped changes fall back to a full run, but a wrong map entry can still skip a relevant test.
- Budgets are enforced per process. Cross-shard global caps are refused, not approximated.
- Clustering results are measured on synthetic data only.
- Retention is best-effort and is not a compliance control.
- Audit export is authenticity for keys you provision. It is not identity attribution. No RBAC.
- GitLab is unverified. CodeQL on Dependabot PRs remains an open decision.
