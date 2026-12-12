# Phase 18 remediation map (issue #80)

Status: map only. Nothing listed as open is implemented, accepted or waived by this document.

Source of truth for the detail: `phase-18-implementation-readiness.md` (sections 3, 5, 6 and 7) and revisions 42 and 43. Where this page and those documents differ, they control.

## Owner decision recorded

The repository owner chose to defer Phase 18 and close issue #80 as not planned. The owner also waived independent human review as a condition for merging pull request #163, as recorded in that pull request's description. That waiver is not an approval: C2 independence remains **UNMET**, and no Phase 18 claim may rely on it.

No customer pilot may start while any item below is open.

## Controls C1 to C5

| Control | State | Next step | Needs |
|---|---|---|---|
| C1 behavioral export check | Specified, not implemented or measured | Decide whether to accept limits L1 to L9 or extend; then implement | Owner decision; Linux and Node 24 `execve` check |
| C2 package and executed-tree integrity | Specified, not implemented; independence UNMET | Name a second person with write access, add `CODEOWNERS` and required review, then implement the baseline-loaded verifier | A human reviewer; owner approval of repository settings |
| C3 supervisor and process integrity | Reference code only | Ship it and measure on Linux x64 and the hosted runner | `TZ` and `LC_*` decisions; `setsid` grandchild residual |
| C4 runtime refusal (`gate37`) | Reference text only | Implement; keep refusing while state is unmeasured | Parity evidence |
| C5 Scope B isolation | Partly specified, not implemented | PID and cgroup containment, wss controls (MG-15) | Linux x64 and runner parity |

## Residual risks

All are **OPEN and not accepted**.

| Risk | Summary | Controls that reduce it | Next step |
|---|---|---|---|
| T1 | An authorised first-party change exposes gate construction by a route the C1 check does not detect | C1 (limited) and C2 | Accept as review-carried under Scope A, or require a stronger control |
| T2 | An authorised change forges or reuses the private gate identity | C1 and C2 | Same decision as T1 |
| T3 | Shipped code loads dynamic code or disallowed builtins | Scope A trust assumption, C2; C5 for untrusted code | Same decision as T1; build C5 before running untrusted code |

## Open findings and gates

| Item | Next step |
|---|---|
| m-143 to m-146 | Security review of the text corrections |
| m-134 | Resolve with C1 |
| MG-1 (partial), MG-4, MG-8, MG-9 to MG-17 | Close each with evidence during implementation |
| FW2-C6 (C6-O1 to O7), OPEN-BID-27 | Close during implementation |
| OWNER-24 supported browser posture | Owner decision. On the pinned Chromium build measured for Phase 18, execute mode cannot be armed |
| OWNER-25 exception process | Owner decision |
| Platform evidence | Measure C1 to C5 on Linux x64, the hosted runner and Windows |

## Order of work when Phase 18 resumes

1. Owner decisions: OWNER-24, OWNER-25, T1 to T3, C1 limits.
2. Name the independent reviewer and apply the C2 repository controls.
3. Implement C2, then C1, C4 and C3, each in its own pull request with tests.
4. Implement C5 before any workflow runs untrusted executable code.
5. Security, QA and release review on the exact revision.
