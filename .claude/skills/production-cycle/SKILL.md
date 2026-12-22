---
name: production-cycle
description: Run Falcon work through a risk-scaled production workflow from intake to release decision. Use for features, non-trivial bugs, incidents, refactors, CI changes, and releases.
argument-hint: "[issue, feature, bug, or release objective]"
disable-model-invocation: true
---

# Falcon Production Cycle

Run this workflow for: $ARGUMENTS

The main session is the Sonnet 5.5 Production Director and sole coordinator. Model routing is defined once, in the table in `CLAUDE.md`; each agent's front matter must match it exactly. Before dispatch, confirm session model `claude-sonnet-5-5` at medium effort; check global subagent model/effort overrides, alias remapping, fallback settings, or other settings that could defeat specialist model choices. Fable is prohibited in every assignment and fallback. At each role's first real dispatch, read the effective model from runtime metadata and record requested label, resolved ID, and observed model in the ledger; if the model is unsupported, remapped, or unverifiable, stop before accepting that output and report the exact error. Activate only roles needed by task risk and acceptance evidence; do not invoke every role by default. The coordinator dispatches and relays all work through the main session; do not assume agents can message one another or spawn nested agents.

## Coordination contract

At intake, set a run ID and create a durable coordinator-owned ledger under `.git/production-cycle/<run-id>/`. Resolve the actual Git directory with `git rev-parse --git-path production-cycle` so worktrees use the right location. Keep the brief, task dispatches, returned evidence, revision, decisions, open risks, actual model per dispatch, and dispatch/resume counts there. Define revision as HEAD plus working-tree diff identity, including relevant untracked files; do not identify work only by HEAD. Only the coordinator updates this ledger. Workers return findings and edit only explicitly allowlisted deliverable paths.

Every dispatch states: unique task ID; target revision; specific task; applicable acceptance criteria (AC IDs); allowlisted paths; inputs/evidence; intended consumer; and effort bound. Give one independent task per dispatch. Never allow concurrent edits to overlapping paths.

Require a concise return of at most 200 words with these fields: `TASK_ID`, `REVISION`, `STATUS`, `INPUTS`, `EVIDENCE_PATHS`, `RECIPIENT`, `DELTA`, `OPEN_RISKS`. `INPUTS` lists consumed packet IDs; `STATUS` is `DONE`, `BLOCKED`, `PARTIAL`, or `NEEDS_INPUT`. If task ID or revision is unknown, require `UNKNOWN`; include commands/results in evidence where relevant. Reject ungrounded claims and ask for missing evidence within the task’s retry allowance.

Bound coordination: at most 2 concurrent tasks. Dispatch ceilings, including retries and resumed tasks: fast work 4, standard work 8, full work 16. Classify scope and risk at intake. These are soft coordination ceilings, not claimed model-token usage or guaranteed hard token caps. Never fabricate token or cost measurements. Allow at most one retry per blocked task; then replan within the remaining ceiling or report the blocker. Do not automatically escalate to a more expensive model. Do not skip a required risk gate to fit a budget; surface the constraint and obtain a human decision if the gate cannot be completed.

## Resume from a checkpoint

At each approved milestone, generate a checkpoint with `node scripts/production-cycle/checkpoint.js --run-id=<id>` (or `npm run production:checkpoint -- --run-id=<id>`). To continue in a fresh Claude Code session, invoke `/production-cycle resume <run-id>`; the skill receives the text after its name as `$ARGUMENTS`.
- First run the same command with `--verify`; stop if it fails. Exit 6 means outdated: re-verify from the ledger and git, then regenerate.
- Read only `checkpoint.md`, the ledger events after its `lastSeq`, and narrowly cited evidence, not old transcripts.
- Treat UNVERIFIED items as unknown and re-verify them from the ledger and git. Stale verdicts must be re-run for the current revision.
- Never replay writes, merges, or dispatches. A resumed session does not restore running tasks or hidden context.
- Only the coordinator writes the ledger. An OVER_TARGET packet is used in full.

## Waiting on CI

To block on a single Actions run without polling forever, use `node scripts/production-cycle/ci-wait.js --repo=<owner/name> --run-id=<id> --sha=<40-hex>` (or `npm run production:ci-wait -- ...`). It polls `gh run view` up to a hard, pre-computed ceiling (`floor(timeout/interval)+1`, default 1200s/30s) and exits 0 only on a genuine `success` conclusion; every other outcome (failure, cancelled, skipped/neutral, timeout, run-not-found/sha-mismatch, a `gh` CLI error, or bad input) gets its own documented exit code — see the header comment in that file. A single run's success is printed as "this run only — not PR readiness". `--pr=<n> --require=<comma-separated exact check names>` (instead of `--run-id`) polls `gh pr view` and succeeds only once every listed check name is present with a SUCCESS conclusion on the expected `--sha`; that means "the listed checks are green on this SHA", nothing more. It does not check branch protection, reviews, other required checks or mergeability, and checks are matched by name only.

## Packet-first review dispatch

For QA, Code Review and Release Manager gates, build one self-contained packet instead of sending a reviewer to rediscover the repository: `npm run production:packet -- --base=<rev> --head=<rev> --out=<file> --role=qa|code-review|release [--test=<focused test file>]... [--max-diff-bytes=<n>] [--force]` (`--force` is required to overwrite an existing packet). It records the exact revisions, changed files, a size-capped diff, the result of any focused test file the coordinator ran, and the reviewer's response contract. It refuses a diff containing a known credential shape (exit 4) and never prints the value. Give the reviewer the packet content and require one structured answer. Keep tool access for gates that must execute something (Developer, and QA when execution is required by the acceptance criteria); a packet-only verdict is recorded as an evidence-based review, never as independent test execution. A reviewer that returns no handoff leaves the gate pending; do not resume or re-dispatch it automatically.

## Decision router (27-role catalog)

Two independent choices. **Task class** (MICRO, STANDARD, ARCHITECTURAL, STRATEGIC) decides the accountable owner and likely specialists; `docs/governance/organization/AGENT-ROUTING.md` is the class-to-role map. **Cycle tier** (FAST, STANDARD, FULL) decides the dispatch budget and applies only once work enters /production-cycle.

| Task class | Handling |
|---|---|
| MICRO | Eligible read-only work, typos, and mechanical edits stay outside the cycle with the coordinator alone where governance permits. If such work does enter a cycle, pick the tier by risk. |
| STANDARD | Ordinary feature or fix. Developer, then independent QA and Code Reviewer; add Security and DevOps when triggered. |
| ARCHITECTURAL | Solution Architect owns cross-module design. Use the FULL tier when risk or impact warrants it (broad, high-impact, security-sensitive, operational, or release-critical); contained architectural work may use a lower tier, with required review slots reserved. |
| STRATEGIC | Chief of Staff briefs the CTO, who decides. Classify any resulting implementation separately. |

| Cycle tier | Use for | Dispatch ceiling |
|---|---|---|
| FAST | Bounded, low-risk work. Docs: Technical Writer and Code Reviewer per the documentation-only short path. Small bugs: Developer plus the applicable independent verification. | 4 |
| STANDARD | Ordinary feature or fix, including a bounded security fix with contained impact. | 8 |
| FULL | Broad or high-impact work, including security-sensitive, operational, or release-critical changes beyond a contained fix. | 16 |

Every cycle, at any tier, ends with Release Manager.

The catalog in `docs/governance/organization/` is opt-in; dispatch ceilings and the single routing table in `CLAUDE.md` are unchanged. Per task: (1) classify as MICRO, STANDARD, ARCHITECTURAL or STRATEGIC, then select a FAST, STANDARD or FULL tier if a cycle runs; (2) name the accountable owner (`docs/governance/organization/DECISION-RIGHTS.md`); (3) pick only the specialists the risk needs (`docs/governance/organization/AGENT-ROUTING.md`); (4) keep Developer, QA and Code Reviewer independent, plus Security/DevOps when triggered; (5) reuse existing evidence for the same revision; (6) check the dispatch budget; (7) delegate only necessary work and collect compact handoffs; (8) validate evidence against the exact revision; (9) classify material decisions DELEGATED, RECOMMENDATION, CTO_APPROVAL_REQUIRED or BLOCKED and escalate the latter two to the human CTO, optionally via a Chief of Staff brief; (10) stop at authorization boundaries. The Chief of Staff, Chief Architect, Solution Designer, Benchmark Engineer and other strategic or specialist roles are not called for ordinary source changes. Advisor consultation follows `docs/governance/organization/ADVISOR-POLICY.md` and never replaces a gate.

## Phase 0 — Intake and risk

Read `CLAUDE.md`, relevant repository files, user-supplied context, and current Git status. Record objective, source, affected users, urgency, constraints, non-goals, success definition, unknowns, risk class, and decision owner in the ledger. Ask the human only when an unknown materially affects scope, safety, cost, public API, or data handling; otherwise state a reversible assumption.

Choose a tier using the Decision router above. Use FULL for security-sensitive, operational, or release-critical changes beyond a contained fix. Reserve dispatch capacity for required independent gates, including Release Manager on every cycle. Reassess the tier if scope or risk changes. If the remaining budget cannot cover a required gate, checkpoint the run, mark the gate pending, and surface the constraint to the human. Keep a live status summary in the conversation or task plan. The exit gate is a clear objective, decision owner, and risk tier.

## Phase 1 — Product and acceptance (when needed)

Use Product Manager when user problem, evidence, outcomes, or product tradeoffs are unclear. Return problem/users, evidence versus assumptions, success measure, options/recommendation, and non-goals. Use Product Owner when scope or acceptance is material or ambiguous; return prioritized stories, observable AC-IDs, non-functional and edge/error criteria, evidence, out-of-scope, and open decisions. Have QA review testability when criteria are needed. Skip these roles for an unambiguous narrow fix or docs-only change. Exit when scope and observable success are clear enough to implement.

## Phase 2 — Plan and design (risk-triggered)

Use Project Manager when dependencies, parallel work, milestones, or cross-team sequencing matter. Use Solution Architect for cross-boundary changes, new interfaces, migrations, non-obvious failure modes, or architectural tradeoffs. Use Security Engineer for prompts/AI healing, authentication, network exposure, persistence, filesystem, databases, secrets, CI permissions, or dependencies. Use DevOps Engineer for workflows, runtime, configuration, services, artifacts, or deployment. Each returns only its relevant decision and evidence. Plan independent tasks and path ownership before dispatching. Exit when required design and controls satisfy the ACs.

## Phase 3 — Implementation

Dispatch Developer with approved AC IDs, selected design, repository constraints, exact allowlisted paths, required verification, inputs, consumer, and effort bound. Ask for the smallest coherent change, focused tests where appropriate, diff inspection, and command/result evidence. Parallelize only independent modules with disjoint paths. Exit when implementation is complete and each AC has candidate evidence.

## Phase 4 — Independent verification

Select reviewers based on impact. QA checks AC traceability, regression/negative cases, and execution evidence when applicable; docs-only work uses the docs accuracy review path and does not require QA. Code Reviewer independently inspects the diff read-only. Security and DevOps review final changes when their triggers apply. The implementer cannot approve their own work. On a blocker, return a bounded repair task, then rerun every affected review. Any changed revision invalidates reviews of affected content; record the revision each verdict covers.

Minimum validation by impact: docs-only, links/commands and repository consistency; isolated logic, focused unit/regression checks; core framework, `npm run test:unit`, `npm run test:regression`, and relevant browser tests; browser/selector behavior, regression plus `npm run test:browser`; CI/DB/runtime, relevant local checks plus hosted GitHub Actions evidence; broad/release candidate, `npm test`, relevant scenario suites, autonomous pipeline, and CI. Preserve all required risk gates. Exit only when each applicable gate passes: QA accepts when required, review has no blocker or unresolved major finding, and required Security/DevOps verdicts are non-blocking.

## Phase 5 — Documentation and release decision

Use Technical Writer when user-facing behavior, configuration, limitations, or upgrade/release notes changed. After writing, have Code Reviewer inspect the final documentation diff for accuracy and scope; refresh any verdict affected by that revision. Always use Release Manager for `/production-cycle`, including every short path. Supply the brief/ACs, exact revision and diff, test/CI evidence, applicable QA/review/security/DevOps verdicts, final docs review, risks, and rollout/rollback plan. Record GO, CONDITIONAL GO, or NO-GO with rationale.

## Phase 6 — Human handoff

Report outcome, changed files, AC traceability, test/CI evidence, review verdicts and reviewed revision, known risks/conditions, rollout/rollback, and explicit next action. Never merge, deploy, publish, delete, rotate credentials, or accept security risk unless the human explicitly authorized that action.

## Common short paths

- Small bug: Product Owner only if ACs are unclear → Developer → applicable independent QA and Code Reviewer → Release Manager.
- Security incident: Production Director → Security triage → containment recommendation → existing or new human authorization for containment/remediation → Developer/DevOps → QA and Security retest + Code Reviewer → Release Manager. Never disclose secret values.
- Documentation-only (including documentation plus a focused regression test that touches no production code): Technical Writer → Code Reviewer for final accuracy; Product Owner only if behavior/scope is ambiguous → Release Manager. QA is not required unless risk or acceptance criteria call for it.
- Release-only: collect required DevOps, QA, and Security evidence → Technical Writer when notes changed → Release Manager.
