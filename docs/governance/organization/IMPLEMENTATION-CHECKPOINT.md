# Implementation checkpoint

| Field | Value |
|---|---|
| Baseline | `origin/main` `1801421f817d046f7f2865f5468ae3570e729ef9` |
| Branch / PR | `feat/ai-organization-27-roles`, Draft PR #120 (not merged) |
| Owner's local work | `.claude/settings.json` (modified) and `falcon-operating-policy.md` (untracked) in the main checkout, untouched |
| Scope | `.claude/`, `docs/governance/organization/`, `CLAUDE.md`, `THIRD_PARTY_NOTICES.md`, `.gitignore`, `package.json` (`test:unit` only), two unit checks. No change to `src/`, `falcon.js`, `scripts/`, `.github/`, `package-lock.json` or M1 work |
| Runtime model check | Historical, superseded by the 2026-12-10 routing change: 27 of 27 matched the then-current table (2026-10-27, `claude -p --agent <name>`, `modelUsage`) |

## Review trail (agent reviews, not independent human review)
| Gate | Reviewed revision | Verdict |
|---|---|---|
| Code Review CR-A, CR-B | `80e8cfc` | ACCEPT WITH RISKS (hook false positive fixed) |
| Security SEC-A, SEC-B | `287be8e` | NON-BLOCKING, P2s fixed or documented |
| Security SEC-C, SEC-D | `c1acd94`, `da2dccd` | NON-BLOCKING |
| Code Review CR-E1 (all 27 agent files) | `21f7f32` | ACCEPT WITH RISKS (minor wording, fixed) |
| Code Review CR-E2 (docs, CLAUDE.md, production-cycle, Falcon skills, licensing) | `21f7f32` | ACCEPT WITH RISKS (minor, fixed) |
| Security SEC-E (hook, allowlist, licensing, secrets) | `21f7f32` | NON-BLOCKING, P2s fixed |
| Code Review CR-E3 (hook, validator, delta) | `d192e37` | ACCEPT |
| Security SEC-F | `d192e37` | NON-BLOCKING, P2s fixed |
| Code Review CR-F, Security SEC-G | `ce5c54b` | ACCEPT WITH RISKS (range over-block fixed), NON-BLOCKING (P3s fixed or accepted) |
| Code Review CR-G, Security SEC-H (last hook revision; all code and agent files final) | `890a41c` | ACCEPT WITH RISKS (no findings of substance); NON-BLOCKING (no P0-P2; N1, N2 resolved, N3, N4 documented) |

| Caller-identity fix (SEC-H P3): payload shapes verified live; Security SEC-I, Code Review CR-H | `b323846` | NON-BLOCKING (SEC-H P3 resolved; two new P3s); ACCEPT WITH RISKS |
| Delta closing SEC-I's P3s (whitespace `agent_type`, `--agent` caveat): Security SEC-J, Code Review CR-I | `6efc0aa` | NON-BLOCKING; ACCEPT |

The commit after `6efc0aa` changes only this record. Every code, agent and skill file is as reviewed at `6efc0aa` (agent and skill files as at `890a41c`/`21f7f32`, unchanged since).

Never covered by a single reviewer: a one-pass review of the whole diff at the final SHA. Coverage is the union of the rows above.

## Accepted residual risks, for CTO confirmation
- The `Skill` tool has no per-skill scope; the matrix lists intended skills only.
- The denylist for other subagents is advisory; the allowlist covers only the three Bash roles and only calls routed through `Bash`.
- Fail-closed needs Claude Code >= 2.1.295; older versions ignore `onFailure`.
- `claude --agent <role>` run by a human is the main session, so the per-role allowlist does not apply to it.
- If Claude Code changes the main-session payload shape (a present but null/empty `agent_id`), the hook blocks the coordinator's Bash until updated (fail-safe, loud). SEC-H P3 (non-string `agent_id` trusted as main) is fixed.
- Allowlisted roles can reach any local port, read committed secrets with `git show`, and run repo scripts that may write files.
- Bash is still held by Developer, QA, Code Reviewer, Security, DevOps, Release Manager, Solution Architect, Technical Writer and Production Director (pre-existing), plus Benchmark, Developer Experience and Performance & Reliability (new, allowlisted).
- `differential-review` stays CC BY-SA 4.0 (see `THIRD_PARTY_NOTICES.md`); counsel should confirm before redistribution.
- Two local regression tests fail only because the main checkout's `node_modules` has Playwright 1.64.0 against the pinned 1.64.1; CI is the authority.
- One CI `regression` job was canceled at its 10-minute limit once and passed on re-run.

## Deferred
See SKILLS-REGISTRY (skill-creator, insecure-defaults, supply-chain-risk-auditor, mutation-testing, property-based-testing, web-design-guidelines, others).

## Resume
Read this file and the PR; run `npm run test:unit`; no further work without CTO authorization.
