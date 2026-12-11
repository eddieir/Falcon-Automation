# M5/M6 design: impact selection, budgets, clustering, retention/audit, CI templates, Dependabot CodeQL

Status: proposed ADR. Baseline: f01e901. CommonJS, Node >= 22, no new dependency or service, zero cost.

## 1. Context and constraints
- Full-run behavior, exit codes (0/1 validated, 2 rejected input, 3 state not durable), shard-merge semantics and trust/refusal paths are unchanged by default. Every new capability is opt-in.
- Fail closed: missing, stale, invalid, ambiguous or exhausted input never yields PASS. Skipped means NOT_TESTED; exhausted budget means PARTIAL/UNKNOWN with non-success exit.
- Reuse: `parallel/Planning.js` (`canonicalJson`, `digest`), `Scheduler.runBounded` (lane model, `deadline`), `Limits.js`, `Args.js` (strict parse), `SafeFs.js`, `ShardMerge.js`, `Schemas.js`, `LlmBudget` (attempt budget, in-flight), `LlmTelemetry`, `ReportManager.buildReport`, `FlakinessTracker`, `history/RunLedger` + `RunRecord`, `OutputSafe`.

## 2. Components and trust boundaries
Inputs from Git diff, impact map file, budget flags, run summaries and exports are untrusted until validated. Boundaries: (a) repo working tree/Git to selector; (b) CLI/env to budget validator; (c) failure text (hostile, may carry secrets) to signature normalizer; (d) managed history root to retention deleter (canonical-root containment); (e) export file plus key to verifier; (f) fork PR / artifact to CI workflow (no secrets, no privileged checkout).

## 3. Interfaces

### 3.1 Impact selection (#89) - new `src/core/parallel/Impact.js`
Impact map `falcon.impact-map` v1 (JSON, <= 256 KiB, depth <= 6, <= 1000 entries, strict keys):
`{ schema, version, project, baseRevision, entries:[{ path|glob, tests:[id], journeys:[id], risk:"high"|"normal" }], global:[glob], mapDigest }`.
`mapDigest = sha256(canonicalJson(map minus mapDigest))`; mismatch = invalid. `project` must match the run. The map is read only from the `--base` commit, so `baseRevision` names the (ancestor) commit the map was computed against, must be an ancestor-or-equal of both `--base` and head, and changed paths are computed from `baseRevision` to head; otherwise stale.
`selectImpacted({ map, changed, allIds, optIn })` returns `{ mode:"selected"|"full", selected:[sorted unique ids], skipped:[{id, reason:"NOT_TESTED"}], fullReason, provenance }`.
Provenance: base/head SHA, mapVersion/mapDigest, normalized sorted changed paths (renames as delete+add, deletions kept), selected/skipped ids, reasons, `selectionDigest`.
Full fallback on: no map, malformed, stale, project mismatch, unmapped changed path, global/config/lockfile/package.json change, map file changed since its baseRevision, duplicate test ids, dirty working tree that cannot be enumerated, git failure (overlapping globs are unioned, not an error), unknown ids. Mandatory gates are never in the skippable set. Changed paths via `execFile("git", ["diff","--name-status","-z","-M", base, head])` (no shell, SHA validated `^[0-9a-f]{40}$`, path count and length bounded). Opt-in flags `--select-impacted <map>` `--base <sha>`; `--full-run` always wins. Selection output feeds the existing plan (`canonicalOrder`/`assignShards`), so shard plan digest covers the selected set.

### 3.2 Run budget (#91) - new `src/core/parallel/RunBudget.js`, extend `LlmBudget`
One contract: `RunBudget.create(limits, {now})` with validated limits (integer, min/max, defaults unlimited-as-today = off): `maxWallMs, maxPages, maxBrowsers, maxProviderAttempts, maxTokensPerStep, maxTokensRun, maxRetriesPerStep`. Atomic in-process API: `reserve(kind, amount) -> {ok, token}|{ok:false, reason}` before scheduling/provider call, `settle(token, {observed|missing})`, `release(token)`, `snapshot()`.
Accounting: reserved estimate is charged up front; settlement replaces estimate with observed; missing usage stays `usage:"unknown"` and keeps the estimate charged (never zero). Single budget instance per process; `LlmBudget.reset` must not be reachable from the run path (reset-bypass test). Scheduler gains `budget` option: no new lane item starts after exhaustion or deadline; in-flight drain with cancel hook and resource close in `finally`.
Parallel/shard: the parent divides limits deterministically (floor split, remainder to lowest shard) and records per-shard `limits`; merge sums spend and rejects shard sums exceeding global. If a hard global cap cannot be shown (independent shard processes with a shared global token cap), CLI refuses `--shard` combined with a global (non-divisible) cap, exit 2.
Run-summary fields (see 3.3): `budget:{ limits, spent:{...}, estimated, observed, unknownUsage:n, pricing:{currency|null, assumption}, exhausted:[reasons], status:"WITHIN"|"EXHAUSTED"}`. Exhausted forces `verification:"UNVERIFIED"`, completion `PARTIAL`, non-success exit (1), real failures preserved.

### 3.3 Run summary `falcon.run-summary` v1 (shared contract, owner DEV-A writes producer, DEV-B consumes)
`{ schema, version:1, runId, project, commit, startedAt, endedAt, mode, verification, completion:"COMPLETE"|"PARTIAL", outcomes:[{id, status:"PASSED"|"FAILED"|"NOT_TESTED"|"UNKNOWN", failure?:{class,message(sanitized,<=300),action,journey,evidenceId}}], selection?:{provenance}, budget?:{...}, summaryDigest }`. Additive to ReportManager output (new optional section; existing report keys unchanged). Bounds reuse Limits (rows <= 2000, string <= 2048).

### 3.4 Failure clustering (#90) - new `src/core/FailureClusters.js` (pure, no I/O)
`clusterFailures(summary) -> { schema:"falcon.failure-clusters", version:1, clusters:[...] }`.
Signature v1 = `sha256(canonicalJson({v:1, class, errorShape, project, journey, action}))`. `errorShape` = message after normalization (lowercase; strip timestamps, uuids, hex, numbers, quoted values, URLs query, paths; collapse whitespace; cut 200). Class from ordered deterministic rules: locator, network, infrastructure, timeout, assertion, business, unknown (unknown is never merged into another class). Cluster: `{signature, class, count, ids sorted (<=50, truncation flag), exemplar (lowest id), confidence:"exact-signature"|"class-only"|"unclassified", triage:[rule-id text], evidenceIds (only ids present in summary)}`. Max 200 clusters, rest in `overflow` count. Output sorted by count desc, signature asc. Original outcomes untouched; sanitization via OutputSafe before normalization. No LLM, no quarantine/repair. ReportManager gets an optional `failureClusters` section.

### 3.5 Retention, privacy, audit export (#93) - new `src/core/history/Retention.js`, `AuditExport.js`
Storage inventory table (docs): run_history.json (minimal, default), reports, healing/locator memory, screenshots/traces/logs (opt-in, excluded by default).
Policy `falcon.retention` v1 per project: `{project, classes:{<class>:{maxAgeDays 1..3650, maxCount}}, protect:["active","approval","trust"]}`. `plan()` is dry-run default; `apply()` requires `--apply`. Deletion: `realpath` containment inside managed roots, `lstat` refuses symlinks, `nlink>1` hardlinks refused, re-check before unlink (documented TOCTOU limit), active run and trust/approval records skipped. Corrupt records moved to a `quarantine/` dir, never silently dropped; writes via existing atomic temp+rename.
Export `falcon.audit-export` v1: `{ manifest:{schema,version,project,createdAt,files:[{name,sha256,bytes}],manifestDigest}, records(canonical, allowlisted fields, sanitized), signature:{alg:"ed25519"|"hmac-sha256", keyId, value} }`. Sign over canonical manifest. Key is explicitly provisioned (`FALCON_AUDIT_KEY_FILE`, PEM/raw, mode check 0600, never exported or logged); verify requires key, rejects missing/wrong key, tamper, truncation, unknown version. Unsigned legacy history reported as `unauthenticated-legacy`. Plain digests are labelled "digest", not "signature". Docs state no compliance certification, no RBAC.

### 3.6 CI templates and isolation (#95) and Dependabot CodeQL (#137)
Templates under `docs/ci/` (GitHub reusable workflow + GitLab `.gitlab-ci.yml`), actions pinned by SHA, `permissions: contents: read`, `pull_request` (not `pull_request_target`) for untrusted code, no secrets on forks, artifact names include `project/run/commit/shard`. Import goes through existing ShardMerge/SafeFs validation; missing/mismatched/stale/skipped/neutral shard or job = failure. A small `scripts/ci/` gate script classifies job conclusions (success only on exact set). Project isolation: run roots keyed by project id, collision/traversal tests with two disposable projects. GitLab validated locally only (YAML lint + fixture gate script); hosted GitLab run = BLOCKED.
#137: `scripts/ci/codeql-gate` classification (success/neutral/skipped/failed/stale/partial-language) plus documented policy. An advanced CodeQL workflow conflicts with default setup, and switching is a repo setting needing separate CTO authorization, so default deliverable is classifier + documented alternative policy; full acceptance needs a real Dependabot PR or approved policy.

## 4. Alternatives
- Impact: static import-graph analysis (rejected: new tooling, heuristic) vs explicit map (chosen, auditable).
- Budget: per-worker independent limits (rejected: bypasses global cap) vs parent-divided limits + merge validation (chosen).
- Signing: Ed25519 with provisioned key (chosen; HMAC supported for symmetric setups); keyless digest rejected as not authenticated.

## 5. Failure modes, observability, rollback
Each module returns a typed reason; Logger.warning on fallback to full; reasons recorded in provenance/summary. Rollback = omit the opt-in flags (defaults unchanged); schemas are additive so old readers ignore them. Export/retention never mutate without `--apply`.

## 6. Compatibility and migration
CommonJS only. New schema versions are explicit; unknown version = reject. Existing history entries remain readable and are marked legacy on export. No ledger format break.

## 7. Test seams
Injected `now`/clock, injected `git` runner, injected `fs` roots (temp dirs), injected provider stub, pure functions for impact/cluster. Fixtures under `tests/fixtures/` synthetic only.

## 8. ADR
Decision: explicit versioned artifacts (impact map, run summary, cluster, export) each digest-bound, opt-in, fail-closed. Consequence: no savings claimed beyond measured fixture counts.
