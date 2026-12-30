# Retention, signed audit export, and secret-safe artifacts (#93)

Status: implemented for the scope below. Anything not listed as
implemented is planned/future and must not be represented as shipped.
Nothing in this document is a legal, regulatory, or compliance
determination — teams must have their own counsel assess retention periods
and data-handling obligations for their jurisdiction and contracts.

## Implemented

### Storage classes and retention policy (`src/core/history/Retention.js`)

- Records live under a single "managed root" directory, one JSON file per
  record, grouped by a named storage class: `<root>/<class>/<id>.json`.
  Falcon does not predefine classes beyond the convention that
  `run_history` is the minimal, on-by-default class; `screenshots`,
  `traces`, and `logs` are opt-in, sensitive classes a caller must
  explicitly create and add to the policy.
- A policy (`falcon.retention` v1 object) is validated (`validatePolicy`)
  before any planning: project name, per-class `maxAgeDays` (1–3650) and/or
  `maxCount`, and a `protect` list (default: `active`, `approval`, `trust`).
- `plan({ root, policy, now })` is a **pure, read-only dry run** — it makes
  zero filesystem writes and returns exactly what `apply()` would do:
  `deletions`, `kept`, `quarantineCandidates`, `unsafe`, `foreignProject`.
- `apply({ root, policy, now, apply: true })` is the only way to actually
  mutate the filesystem; calling it without `apply: true` is refused
  (`APPLY_NOT_CONFIRMED`). This makes dry-run the default behavior for any
  caller that forgets the flag.
- Deletion safety: every path is resolved through `SafeFs.resolveUnder`
  (realpath containment under the managed root — no traversal via a
  symlinked intermediate directory), and a file is `lstat`'d immediately
  before deletion; a symlink or hardlinked file (`nlink > 1`) is refused,
  never deleted. A record whose `protect` field is `active`, `approval`, or
  `trust` (per the policy's `protect` list) is never a deletion candidate.
- Per-project isolation: a record missing a `project` field is quarantined
  rather than assumed to belong to the project being planned; a record
  belonging to a different project is skipped entirely from this project's
  plan (never deleted, quarantined, or exported as part of it).
- **Known, documented limitation (not solved):** there is an unavoidable
  TOCTOU gap between the safety `lstat` and the actual `unlink`/`rename`
  call. Node exposes no atomic "unlink-if-regular-and-single-link"
  primitive. The window is narrowed (same path string, no caching,
  re-checked immediately before each write) but not eliminated.

### Corruption recovery (`Retention.js`, D6)

- A record file that is unreadable, oversized (> 64KB), fails to parse, or
  fails structural validation (depth limit, missing `id`/`timestamp`, or an
  unparseable timestamp) is **never deleted**. It is atomically moved
  (`fs.renameSync`, same filesystem) to
  `<root>/quarantine/<class>/<file>` for later manual inspection.
  The quarantine directory path itself goes through the same
  containment/symlink checks as any other write target.

### Signed, versioned audit export (`src/core/history/AuditExport.js`)

- Export shape `falcon.audit-export` v1: a `manifest` (schema, version,
  project, createdAt, file list with sha256 + byte count, and a
  `manifestDigest`), the sanitized `records` array, and a `signature` block
  (`alg`, `keyId`, `value`) that is `null` only when the caller explicitly
  requests an unsigned export.
- Signing uses only Node's built-in `crypto`: HMAC-SHA256 (shared secret
  key file) or Ed25519 (private/public key file pair). Key material is
  never embedded in the export, logged, or returned — only a one-way
  fingerprint (`keyId`) travels with the signature.
- **Export integrity verification / tamper detection**
  (`verifyExport`): rejects a tampered manifest or records array
  (`manifestDigest`/file-hash mismatch), a truncated/malformed export, an
  unknown schema version, a missing key when the export is signed, a wrong
  key, and an algorithm-confusion attempt (the algorithm used to verify is
  always derived from the provisioned key material, never trusted from the
  export's self-declared `signature.alg`).
- An export produced with no `signature` block (e.g. legacy/pre-#93 data)
  reports as `unauthenticated-legacy` — it is never silently treated as
  verified. A bare `manifestDigest` is documented and labeled as a digest
  only; it never counts as an authentication claim on its own.
- Key rotation: there is no stored "current key" state in this module. A
  caller rotates by generating a new key file and passing it to future
  `createExport` calls; old exports keep verifying only against their own
  (retired) key, and a wrong/retired key presented against either export is
  rejected.

### No credentials/PII in default artifacts (redaction)

- `AuditExport.sanitizeRecord` keeps only an explicit field allowlist
  (`id`, `timestamp`, `project`, `commit`, `runId`, `result`, and a numeric
  `summary` sub-object) — any other field (`error`, `env`, `path`, `stack`,
  etc.) is dropped outright, never passed through.
- Every retained string field is run through `sanitizeString`, which strips
  control/ANSI characters and redacts secret/PII-shaped content as defense
  in depth: AWS access-key-ID shapes, `Bearer <token>` headers,
  `password=`/`secret=`/`api_key=`/`token=`-style key-value pairs, PEM
  headers, credentials embedded in a URL (`://user:pass@`), email
  addresses, query strings, and long opaque token-like strings (24+
  alphanumeric/`-`/`_` characters, including tokens that start or end with
  a hyphen).
- These canaries are exercised directly in
  `tests/unit/AuditExport.check.js` ("D11: canaries... never appear in
  export") using synthetic, non-secret-shaped literals built at test run
  time — no real secret material is ever stored in the test file.

### CLI (`scripts/history-retention.js`)

Wraps the two modules above with no additional policy logic:
`plan` / `apply` / `export` / `verify` subcommands, distinct exit codes
(0 = success, 1 = verify found the export not authentic, 2 = usage/invalid
input), and output that never prints the `--root` path, a key file path, or
key bytes. `export` requires `FALCON_AUDIT_KEY_FILE` to point at a 0600,
non-symlink key file. Covered by `tests/unit/HistoryRetentionCli.check.js`.

### Safe log messages (DB/TLS and review ledger)

- Database and TLS errors log a fixed category, not the raw error text. Examples:
  "file not found", "permission denied", "connection refused", "authentication failed".
  Query text is not logged. The original error is still thrown to the caller unchanged,
  so an uncaught error printed by Node can still name a path or host.
- CA-only TLS (`SSL_CA_FILE` set, no key or cert) is valid and logs nothing.
- If exactly one of `SSL_KEY_FILE` or `SSL_CERT_FILE` is set, or both are set without
  `SSL_CA_FILE`, Falcon logs one warning that the setup is incomplete and is not mutual TLS.
- The review ledger logs one warning per process when the approval history is unreadable,
  not a regular file (symlink or special file), or partly malformed. A missing file on
  first use is quiet. Reads treat these cases as unavailable, not as empty.
- Limits: the ledger cannot detect deleted rows or files. The rate limit is best effort.

### CI evidence artifacts (card B3)

Each artifact is built by `scripts/ci/stage-evidence.js`. Only the files on its allowlist
are copied, as regular files, into a fresh directory before upload. Symlinks and
non-allowlisted files are never staged. The script logs counts only, never file paths or content.
Access follows the repository. The repository is public, so any signed-in GitHub user can
download these artifacts. Deletion is done in the GitHub Actions UI by anyone with write access.
The retention owner is DevOps.

| Artifact | Workflow | Staged from and allowlist (summary) | Excluded | Retention |
|---|---|---|---|---|
| `regression-reports` | `ci.yml` | `reports/`: `playwright-results.json`, `test-report.json`, `history/*` | everything else | 14 days |
| `falcon-reports` | `ci.yml` | repo root: test reports, `reports/diffs` and `reports/screenshots` PNGs, Allure results and report | `allure-report/data/attachments/**` | 14 days |
| `run-history` | `ci.yml` (main only) | `data/`: `run_history.json`, required | everything else | 90 days |
| `falcon-shard-N-of-3-<attempt>` | `ci.yml` | `reports/shards/<run>`: shard manifest, analysis, timings, fragments, journals; manifest required | everything else | 7 days |
| `falcon-merged-report-<run>-<attempt>` | `ci.yml` | `reports/`: `test-report.json`, `healing_logs.json`, exploratory results, merge receipts, `merge-output.txt` | everything else | 14 days |
| `website-test-results` | `site.yml` (on failure only) | `test-results/`: `error-context.md` and PNG screenshots | traces, videos, other files | 7 days |

- Screenshots, `error-context.md`, healing logs, run history and Allure result files can
  contain page text, selectors, URLs and test names, which may include personal data.
  `falcon-reports` also holds `healing_benchmark.json`, `visual-regression.json`,
  `run_history.json`/`.csv` and `allure-results/*-result.json`.
- The run history ledger is checked before upload. A missing or unreadable ledger is not uploaded, and the job does not fail for it.
- Caches are not changed by this work. `live-providers.yml` was not changed.

### Observer run files and the review ledger (not covered by `Retention.js`)

- `.falcon/observer/run-*.json` (the reporter) is never deleted by Falcon. Delete
  old files yourself or keep the folder out of long-lived artifacts.
- The review ledger hides rows past `RETENTION_DAYS`, but they stay on disk until
  the file is rewritten (past 8 MiB, or by `ledger-prune`). A rejection reason is
  stored as typed, so it must not contain secrets.

## Planned / not yet implemented

- Automated scheduling of `apply` runs (e.g. a cron/CI job that prunes on a
  cadence) — today a caller must invoke `plan`/`apply` explicitly.
- A built-in secrets-scanning pass over caller-supplied free-text fields
  beyond the fixed allowlist above (today: fields outside the allowlist are
  dropped entirely rather than scanned and partially kept).
- Cross-machine/cross-environment key distribution or rotation tooling
  (today: key provisioning and rotation are the caller's operational
  responsibility; the module only enforces file-mode and fingerprint
  checks).
- Legal classification of retention periods by jurisdiction or contract —
  out of scope for this engineering document; consult counsel.

## Tests

- `tests/unit/Retention.check.js` — policy validation (positive/negative/
  boundary maxAgeDays), dry-run-by-default, age/count expiry boundaries,
  protected-record exclusion, symlink/hardlink/traversal refusal,
  corruption quarantine (plan and apply), concurrent-plan safety,
  per-project isolation (including missing-project quarantine), and
  quarantine-directory containment (symlink/traversal/hardlink).
- `tests/unit/AuditExport.check.js` — manifest/signature shape, determinism,
  HMAC and Ed25519 signing/verification, key-bytes-never-exposed, key-mode
  enforcement, tamper/truncation/wrong-key/missing-key/unknown-version
  rejection, legacy-unsigned labeling, field allowlist and redaction
  canaries, cross-project exclusion, malformed-record exclusion, and key
  rotation (old export only verifies with its old key; new exports get a
  different `keyId`).
- `tests/unit/HistoryRetentionCli.check.js` — CLI subcommand behavior and
  exit codes.

All three are wired into `npm run test:unit`.
