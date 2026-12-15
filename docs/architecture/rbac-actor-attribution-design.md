# RBAC and actor-attributed review workflow (design)

Status: **DESIGN ONLY. Not implemented.** Tracks issue #92 (`[M6] Design enterprise RBAC and actor-attributed review workflow`, P2, proposed). The issue stays open until implementation, tests, and the production-cycle gates are complete.

Audience: maintainers implementing the change; reviewers (QA, Code Review, Security); operators deciding whether the current dashboard model is acceptable for their environment.

## 1. Current behaviour (implemented, verified in code)

| Area | Behaviour | Source |
|---|---|---|
| Dashboard auth | Single shared token (`DASHBOARD_TOKEN`) accepted via `Authorization: Bearer`, `X-Dashboard-Token`, or the `falcon_dashboard_token` cookie. Query `?token=` is bootstrap-only on `/`. | `src/core/Dashboard.js` (token helpers, `/` route) |
| Bind | Default `127.0.0.1`. Non-loopback bind refuses to start without a token. | `src/core/Dashboard.js` constructor and start |
| Host check | On loopback, requests with a non-local `Host` header are refused (DNS rebinding guard). | `src/core/Dashboard.js` |
| Rate limit | Auth-gated routes share `authLimiter`. | `src/core/Dashboard.js` |

There is **no per-user identity**. Every authenticated caller is the same principal.

### Review actions that change state

| Route | Method | Effect | Actor value written |
|---|---|---|---|
| `/healing/approve` | POST | Approves a pending healing entry for Tier 2 reuse | hardcoded `approvedBy: "dashboard"` |
| `/healing/reject` | POST | Rejects a pending healing entry | hardcoded `rejectedBy: "dashboard"` |
| `/locator/approve` | POST | Approves a locator proposal (`key`, `proposalId`, `expectedRevision`, optional `note`) | `actor: "dashboard"` |
| `/locator/reject` | POST | Rejects a locator proposal | `actor: "dashboard"` |
| `/locator/rollback` | POST | Rolls back a locator entry | `actor: "dashboard"` |
| `/locator/legacy/delete` | POST | Deletes a legacy locator record | token only (no actor field observed) |
| `/flakiness/quarantine` | POST | Quarantines a flaky scenario | token only (no actor field observed) |
| `/flakiness/unquarantine` | POST | Lifts quarantine | token only (no actor field observed) |
| `/emit` | POST | Emits a dashboard event | token only |

Note: `/emit` is listed because it is token-gated, not because it is a review action. Its effect should be confirmed before it is treated as a review surface.

The locator decision history (`decisionHistory` entries with `kind`, `actor`, `at`, `priorTrust`) is the closest existing decision log. It records `actor` as the string passed in, which for dashboard calls is always `"dashboard"`.

## 2. Threat model

Assets: trust state of healing and locator entries (what Tier 2 reuses); quarantine state; decision provenance; the dashboard token.

| ID | Threat | Current mitigation | Residual gap |
|---|---|---|---|
| T1 | Unauthorized remote caller approves a healing entry | Loopback bind; token; host check | Single shared token; any holder approves |
| T2 | Token leaked (log, screenshot, shared URL) | Token is not in query after bootstrap; cookie is HttpOnly | No rotation procedure documented; no per-user revocation |
| T3 | Insider approves own suggestion and reviews it | None | No separation of duties |
| T4 | Impersonation: a caller claims to be a named reviewer | Not possible to verify; `actor` is server-assigned `"dashboard"` | No authenticated individual identity |
| T5 | Privilege escalation from a read-only viewer to approve | Not applicable: no read-only role exists | Role model missing |
| T6 | Audit tampering or misattribution | Decision history is append-only in code paths reviewed | Actor is not a real identity; not signed |
| T7 | Caller-supplied `actor` or `approvedBy` in request body | Dashboard routes do not read actor from body (hardcoded) | Must be preserved as a regression test |

## 3. Proposed role and action matrix (deny by default)

Proposed roles (not implemented): `viewer`, `reviewer`, `approver`, `admin`.

Rule: any (role, action) pair not listed is **denied**. Unknown roles are denied. Missing identity is denied.

| Action | viewer | reviewer | approver | admin |
|---|---|---|---|---|
| Read pending, trend, history, locator entries | allow | allow | allow | allow |
| `healing.approve` | deny | deny | allow* | allow* |
| `healing.reject` | deny | allow | allow | allow |
| `locator.approve` | deny | deny | allow* | allow* |
| `locator.reject` | deny | allow | allow | allow |
| `locator.rollback` | deny | deny | allow* | allow* |
| `locator.legacy.delete` | deny | deny | deny | allow |
| `flakiness.quarantine` / `unquarantine` | deny | allow | allow | allow |
| `emit` | deny | deny | deny | deny (internal only) |

\* Subject to separation of duties (section 4).

These are proposals for review. They are not enforced today.

## 4. Actor identity in audit events (proposed)

Every state-changing decision must record:

- `actor`: authenticated individual identifier (not `"dashboard"`);
- `actorRole`: role at decision time;
- `action`, `target` (key or selector), `proposalId`, `expectedRevision`;
- `at` (server time);
- `authMethod` (for example `token`, `oidc`; values to be decided);
- `priorTrust` and resulting trust, as today.

Unauthenticated or token-only decisions must be marked `actor: "unattributed"` during migration so they cannot be mistaken for individual approvals.

## 5. Separation of duties (proposed)

- The identity that produced a proposal (or ran the healing) cannot approve it.
- A rollback requires a different identity from the one that approved the entry being rolled back, unless `admin` with a recorded note.
- Two-person approval for `locator.legacy.delete` is an open decision (see section 9).

## 6. Impersonation and privilege-escalation test plan

All cases below are **NOT YET IMPLEMENTED**. Names are proposed test identifiers.

| Test ID | Case | Expected result |
|---|---|---|
| RBAC-IMP-01 | Request body contains `actor: "alice"` on `/locator/approve` | Recorded actor is the authenticated identity, not `"alice"` |
| RBAC-IMP-02 | Request body contains `approvedBy` on `/healing/approve` | Ignored; server identity recorded |
| RBAC-IMP-03 | Token of identity A used with header claiming identity B | 401 or actor A recorded; never B |
| RBAC-IMP-04 | Expired or revoked token | 401; no state change |
| RBAC-ESC-01 | `viewer` calls every POST route | 403 on each; no state change |
| RBAC-ESC-02 | `reviewer` calls `locator.legacy.delete` | 403 |
| RBAC-ESC-03 | Unknown role string in identity claim | Denied |
| RBAC-ESC-04 | Missing role claim | Denied (deny by default) |
| RBAC-SOD-01 | Proposer approves own proposal | 403 with reason |
| RBAC-SOD-02 | Approver rolls back entry they approved | 403 unless admin with note |
| RBAC-NEG-01 | Valid token, action not in matrix | 403 |
| RBAC-REG-01 | Existing token-only deployment (no roles configured) | Behaviour unchanged, actor recorded as `unattributed`, exit codes and refusals unchanged |
| RBAC-BND-01 | `expectedRevision` stale | Conflict; no state change |
| RBAC-BND-02 | Empty or over-length actor string | Rejected |

Each case needs a deterministic unit or integration test with a recorded command and result before this design can move to implemented.

## 7. Staged migration

1. **Stage 0 (current):** shared token; actor `"dashboard"`. Document as known gap.
2. **Stage 1:** record `actor: "unattributed"` explicitly for token-only decisions; add tests RBAC-REG-01 and RBAC-IMP-02. No behaviour change for callers.
3. **Stage 2:** optional identity provider or per-user token mapping; roles defined in config; matrix enforced only when roles are configured. Default remains current behaviour.
4. **Stage 3:** deny-by-default enforced when roles are configured; separation of duties on.
5. **Stage 4:** make role configuration required for non-loopback binds. Decision on timing belongs to the CTO.

Each stage needs a rollback path: disable role enforcement by config and return to token-only behaviour, without deleting recorded decisions.

## 8. Known gap (implemented state)

**There is no authenticated individual attribution.** Every dashboard review decision is attributed to the string `"dashboard"`, and any holder of `DASHBOARD_TOKEN` can perform every review action. Do not describe the dashboard as having role-based access control or audit-grade reviewer identity.

## 9. Open decisions (owner: CTO)

- Identity source (none, token-to-user mapping, or external IdP).
- Whether two-person approval is required for deletions.
- Whether `/emit` should be reachable by dashboard clients at all.
- Retention and export of decision history (see `docs/security/retention-and-audit-export.md`, owned separately).

## 10. Validation status

- Route and actor facts in sections 1 and 8: verified by reading `src/core/Dashboard.js` and `src/core/locator/LocatorMemory.js` at this revision.
- Tests in section 6: **none exist yet**.
- No behaviour in this document is shipped as RBAC.
