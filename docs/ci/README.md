# CI templates (#95)

Templates in this directory are not active workflows. GitHub only executes
workflows under `.github/workflows/`; GitLab only executes `.gitlab-ci.yml`
at the project root. Both templates here must be copied and reviewed before
they run anywhere.

## Files

- `github-reusable-workflow.yml` — sharded GitHub Actions template.
- `gitlab-ci.yml` — equivalent GitLab CI template.
- `../../scripts/ci/ci-aggregate-gate.js` — shared aggregate gate CLI, used
  by both templates' aggregate stage.
- `../../scripts/ci/artifact-identity.js` — identity + path-isolation
  helpers (project/run/commit/shard), built on the existing
  `src/core/parallel/SafeFs.resolveUnder` traversal/collision protection.
- `../../scripts/ci/workflow-lint.js` — structural checks (permissions,
  pinned SHAs, `pull_request` vs `pull_request_target`) used by the unit
  tests and runnable standalone.
- `../../scripts/ci/codeql-gate.js` — classifier for #137 (see
  `../security/codeql-dependabot-policy.md`).

## Hardening checklist (E1-E8)

| Property | How it's met |
|---|---|
| Pinned actions/images | Every `uses:` pinned to a 40-char commit SHA (the SHAs are the ones already pinned in this repository's `ci.yml`; re-verify them against upstream releases before adopting the template elsewhere). GitLab template pins `node:24`. |
| Least privilege | `permissions: contents: read` at the workflow top level; no job requests write. |
| No `pull_request_target` | Templates use `pull_request` / GitLab `merge_request_event` only. Verified by `workflow-lint.js` and by a unit test that also scans the live `.github/workflows/ci.yml`. |
| No secrets to forks | No step references `secrets.*`; `pull_request`/MR pipelines from forks get a secrets-free token/variable set by platform default, which this template does not change. |
| No eval of PR content | No step interpolates PR title/body/branch into `run:`/`script:` shell text. |
| Project/run/commit/shard identity | `artifact-identity.js` builds and validates `{project, run, commit, shard}`; every artifact name and aggregate-gate path includes all four. |
| Safe artifact publish/import | Paths resolved via `SafeFs.resolveUnder`, which already rejects path traversal, forbidden characters, and symlink escape; `ci-aggregate-gate.js` additionally refuses to treat an unresolved/adversarial identity as present. |
| Retention | Both templates set an explicit retention (`retention-days: 14` / `expire_in: 14 days`). |
| Failure never success | `ci-aggregate-gate.js` exits 2 (non-zero) if any expected shard's evidence is missing or its identity is invalid; the aggregate job runs `if: always()` / `rules: - when: always` so a failed/cancelled shard cannot cause the aggregate job to be silently skipped. |

## GitLab status (E10)

No hosted GitLab CI run of `gitlab-ci.yml` has been observed in this
environment (GitLab-hosted runners are unavailable here). The template was
validated only by: (a) a structural lint equivalent to `workflow-lint.js`'s
GitHub checks, adapted to GitLab's keys, and (b) running
`ci-aggregate-gate.js` against local fixtures that imitate GitLab's
artifact directory layout. **E10 is BLOCKED** pending an actual hosted
GitLab run; do not report it as met without that evidence.

## Aggregate gate and `ci-gate` (1.3.0 wave, card B5)

The unit tests cover the gate logic. The hosted evidence is the check run on the
commit being merged. The GitLab template has not run on a hosted GitLab runner.

How evidence is kept apart in the reusable template:

| Identity | Carried by |
|---|---|
| Project | `FALCON_PROJECT_ID` in the artifact name and evidence path |
| Commit | `github.sha` |
| Run and attempt | `github.run_id` and `github.run_attempt` |
| Shard | shard index |
| Branch and fork | the template saves no cache and reads no secrets. In this repository's own `ci.yml`, the state, history and baseline cache keys carry the ref name, and GitHub does not let a pull request write the cache of `main` |

- `scripts/ci/ci-aggregate-gate.js` requires `test-report.json` in each expected
  shard folder. An empty or report-less shard folder fails the gate (exit 2).
- The run identity includes `github.run_attempt`. After a failure, use
  **Re-run all jobs**. Re-running only the failed jobs leaves shards from the
  new attempt missing, so the gate fails.
- The `ci-gate` job in `.github/workflows/ci.yml` passes only when every job it
  `needs` reports `success`. `shard-negative` may report `skipped` when the
  shards did not succeed.
- `consumer-rollback` and `playwright-peer` install from the npm registry and
  download browsers. An outage there fails `ci-gate` until you re-run. If it
  lasts and a merge cannot wait, only the owner can override, by removing the
  required check in branch protection and restoring it afterwards.

### Owner checklist (required status check)

This repository does not change branch protection. The repository owner must
make the change:

- [ ] Keep the existing required checks until a hosted `ci-gate` run is green.
- [ ] Then make `ci-gate` the single required status check on `main`.

## Known limitation

The action SHAs in the template are copied from this repository's `ci.yml`; they were not re-resolved against upstream during this change.