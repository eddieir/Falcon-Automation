# RBAC and actor-attributed review workflow (design)

Status: **Implemented (Stage 2 of the migration), on by default.** Tracks issue #92 (`[M6] Design enterprise RBAC and actor-attributed review workflow`, P2). The role/action matrix, actor-identity resolution, and separation-of-duties checks below are wired into `src/core/Dashboard.js` behind `DASHBOARD_RBAC_MODE` (`enforce` by default; `off` only when set explicitly). Identities are config-supplied (`DASHBOARD_IDENTITIES`), not backed by a real identity provider or SSO — see section 9 and section 11.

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

## 3. Role and action matrix (deny by default) — IMPLEMENTED

Roles: `viewer`, `reviewer`, `approver`, `admin` — see `src/core/auth/RbacPolicy.js` (`RbacPolicy.ROLES`). This module is pure (no HTTP/storage dependency) and is unit-tested directly in `tests/unit/RbacPolicy.check.js`.

Rule: any (role, action) pair not listed is **denied**. Unknown roles are denied. Missing identity is denied. `RbacPolicy.can(role, action)` implements exactly this lookup; `RbacPolicy.evaluate(...)` adds the separation-of-duties checks in section 5.

| Action | viewer | reviewer | approver | admin |
|---|---|---|---|---|
| Read pending, trend, history, locator entries | allow (unaffected by RBAC — see section 11) | allow | allow | allow |
| `healing.approve` | deny | deny | allow* | allow* |
| `healing.reject` | deny | allow | allow | allow |
| `locator.approve` | deny | deny | allow* | allow* |
| `locator.reject` | deny | allow | allow | allow |
| `locator.rollback` | deny | deny | allow* | allow* |
| `locator.legacy.delete` | deny | deny | deny | allow |
| `flakiness.quarantine` / `unquarantine` | deny | allow | allow | allow |
| `emit` | not RBAC-gated (see section 11) | | | |

\* Subject to separation of duties (section 5).

This matrix is enforced in `src/core/Dashboard.js` (`_authorizeAction`) only when `DASHBOARD_RBAC_MODE` is `audit` or `enforce`. With the default `off`, the matrix is not consulted at all — every route behaves exactly as it did before this feature.

## 4. Actor identity in audit events — IMPLEMENTED (with a scope note)

Every state-changing decision wired into Dashboard (healing approve/reject, locator approve/reject/rollback, locator legacy delete, flakiness quarantine/unquarantine) now records the authenticated actor's `id` in place of the hardcoded `"dashboard"` string, resolved server-side (`Dashboard._resolveActor`) — never from the request body or a client-controlled header. Locator decisions additionally emit `actor` and `actorRole` on the `locatorDecision` dashboard event.

Not implemented as originally scoped: a separate `actorRole`/`authMethod` field persisted inside `HealingTrust`'s and `LocatorMemory`'s own decision records. Those modules' schemas only ever supported a single actor-identifier string (e.g. `approvedBy`, `decisionHistory[].actor`); widening them was treated as out of scope to avoid touching validated, append-only storage formats outside this issue's file scope. The role is attached at the Dashboard layer (logs, `locatorDecision` event) rather than inside the persisted entry. `at` (server time) and `priorTrust` were already recorded; those are unchanged.

When RBAC is off, the actor is recorded as the literal string `"dashboard"` (unchanged legacy value — kept rather than renamed to `"unattributed"`, to avoid a breaking change for any existing consumer of `decidedBy`/`actor` fields; `Dashboard._resolveActor` internally flags this case as `unattributed: true`).

## 5. Separation of duties — IMPLEMENTED (locator.rollback); policy-only (proposer/approval)

- `RbacPolicy.evaluate` denies when `context.proposedBy === actorId` (the identity that produced a proposal cannot approve it). **Not wired into the Dashboard locator-approve route**: Tier 2.5 proposals (`pendingCandidate`) are produced by the automated healing engine, not by a recorded human identity, so there is no real `proposedBy` actor to pass in today. This rule is proven directly against the pure policy function (`tests/unit/RbacPolicy.check.js`, cases RBAC-SOD-01) rather than over HTTP, and is ready to wire in the moment a human-attributable proposal flow exists.
- `locator.rollback` IS wired end to end: `Dashboard` peeks the entry's `approvedAlternative.actor` (the identity that approved what is being rolled back) before authorizing, and `RbacPolicy.evaluate` denies when that equals the requesting actor, unless `role === "admin"` and a non-empty `note` was supplied. Proven over real HTTP in `tests/regression/rbac-actor-attribution.check.cjs` (RBAC-SOD-02 cases).
- Two-person approval for `locator.legacy.delete` remains an open decision (section 9) — not implemented.

## 6. Impersonation and privilege-escalation test plan — IMPLEMENTED

| Test ID | Case | Result | Evidence |
|---|---|---|---|
| RBAC-IMP-01 | Request body contains `actor: "alice"` on `/locator/approve` | Recorded actor is the authenticated identity, not `"alice"` | rbac-actor-attribution.check.cjs |
| RBAC-IMP-02 | Request body contains `approvedBy` on `/healing/approve` | Ignored; server identity recorded | rbac-actor-attribution.check.cjs |
| RBAC-ESC-01 | `viewer` calls every POST review route | 403 on each; no state change | rbac-actor-attribution.check.cjs |
| RBAC-ESC-02 | `reviewer` calls `locator.legacy.delete` | 403 | rbac-actor-attribution.check.cjs |
| RBAC-ESC-03 | Unknown role string in `DASHBOARD_IDENTITIES` | Dropped at config parse time; its token never resolves to an actor (401) | rbac-actor-attribution.check.cjs |
| RBAC-ESC-04 | Body-supplied role claim (role self-promotion / body role injection) | Ignored — identity resolves from the server-side token map only | rbac-actor-attribution.check.cjs |
| RBAC-SOD-01 | Proposer approves own proposal | Denied by the pure policy function | RbacPolicy.check.js (not wired into an HTTP route — see section 5) |
| RBAC-SOD-02 | Approver rolls back entry they approved | 403 unless admin with note | RbacPolicy.check.js + rbac-actor-attribution.check.cjs |
| RBAC-NEG-01 | Valid identity, action not in matrix for that role | 403 | rbac-actor-attribution.check.cjs |
| RBAC-REG-01 | `DASHBOARD_RBAC_MODE=off` set explicitly (legacy deployment) | Behaviour unchanged; actor recorded as `"dashboard"` | rbac-actor-attribution.check.cjs |
| RBAC-REG safety | `enforce` mode configured with no/invalid `DASHBOARD_IDENTITIES` | Deny-by-default (401 for everyone), not fail-open | rbac-actor-attribution.check.cjs |
| audit mode | Would-be denial in `audit` mode | Not blocked (200, state changes), but logged and attributed to the real actor | rbac-actor-attribution.check.cjs |
| tamper | Client sends a forged `decisionHistory`/`actor` alongside a real request | Recorded `decisionHistory` entry reflects the real authenticated actor, not the forged one | rbac-actor-attribution.check.cjs |

Not implemented: RBAC-IMP-03/04 (token-to-identity-B impersonation, token expiry/revocation) — there is no token expiry or revocation mechanism in this stage; every `DASHBOARD_IDENTITIES` token is a static, config-supplied bearer credential for the process lifetime, same as the legacy `DASHBOARD_TOKEN`. RBAC-BND-01/02 (stale `expectedRevision`, empty/over-length actor string) were already covered by pre-existing `LocatorMemory` validation (`V.string(actor,128)`, revision conflict → 409) before this issue and are unchanged.

## 7. Staged migration

1. **Stage 0 (superseded):** shared token; actor `"dashboard"`.
2. **Stage 1 (superseded):** this stage's "unattributed" relabeling was folded into Stage 2 below rather than shipped separately.
3. **Stage 2 (IMPLEMENTED):** RBAC is on by default: with the mode unset the mode is `enforce`. With no `DASHBOARD_IDENTITIES` configured, every review action (approve, reject, roll back, delete, quarantine) is refused with 401 and the dashboard logs why at start. `DASHBOARD_RBAC_MODE=off` must be set explicitly (logged as a warning) and gives Stage 0 behaviour (shared token only). An unrecognised mode value fails closed to `enforce`. `audit` or `enforce` with `DASHBOARD_IDENTITIES` configured turns on per-identity resolution and the matrix in section 3; `audit` logs would-be denials without blocking, `enforce` blocks with 403 and no state change.
4. **Stage 3 (IMPLEMENTED via `enforce`):** deny-by-default is enforced once `DASHBOARD_RBAC_MODE=enforce` and identities are configured; separation of duties is on for `locator.rollback` (section 5).
5. **Stage 4 (NOT IMPLEMENTED):** making role configuration mandatory for non-loopback binds is still an open decision for the CTO; today a non-loopback bind only requires `DASHBOARD_TOKEN` (pre-existing), RBAC is independently optional.

Rollback path: set `DASHBOARD_RBAC_MODE=off` to return to token-only behaviour immediately; no recorded decision history is ever deleted or rewritten by a mode change.

## 8. Known gap (current implemented state)

There is still no real identity provider: `DASHBOARD_IDENTITIES` is a static, config-supplied JSON array of `{ token, id, role }` rows, not SSO/OIDC, and carries the same secret-management properties as `DASHBOARD_TOKEN` (a leaked identity token grants that identity's permissions for the process lifetime; there is no rotation or revocation). When `DASHBOARD_RBAC_MODE` is explicitly `off`, the dashboard behaves exactly as before issue #92: a single shared token, no per-user identity, every review action attributed to `"dashboard"`. Do not describe the dashboard as having enterprise-grade or audit-grade reviewer identity — it has a deny-by-default role matrix and real per-configured-identity attribution, on by default, and it needs identities the operator defines.

## 9. Open decisions (owner: CTO)

- Identity source beyond static config (token-to-user mapping via an external IdP/SSO) — not implemented.
- Whether two-person approval is required for deletions (`locator.legacy.delete`) — not implemented.
- Whether `/emit` should be RBAC-gated at all — left out of scope; it remains governed by the legacy token check only (see section 11).
- Retention and export of decision history (see `docs/security/retention-and-audit-export.md`, owned separately).
- Wiring proposer/approver separation of duties (section 5) once proposals carry a real human-attributable identity.

## 10. Validation status

- Route and actor facts in sections 1 and 8: verified by reading `src/core/Dashboard.js` and `src/core/locator/LocatorMemory.js` at this revision.
- Policy unit tests: `tests/unit/RbacPolicy.check.js` — `node tests/unit/RbacPolicy.check.js` (25 cases, all passing).
- Wiring/integration tests: `tests/regression/rbac-actor-attribution.check.cjs` — `node --test tests/regression/rbac-actor-attribution.check.cjs` (12 cases, all passing).
- `npm run test:unit` passes with `RbacPolicy.check.js` included in the chain.

## 11. Implementation scope notes (read before relying on this as "RBAC everywhere")

- Only the state-changing review routes listed in section 1 are RBAC-gated: `/healing/approve`, `/healing/reject`, `/locator/approve`, `/locator/reject`, `/locator/rollback`, `/locator/legacy/delete`, `/flakiness/quarantine`, `/flakiness/unquarantine`.
- Every `GET` route (`/locator/entries`, `/healing/pending`, `/events`, `/coverage`, `/history`, etc.) and `POST /emit` are **unchanged** — they still use the single legacy `DASHBOARD_TOKEN` check regardless of `DASHBOARD_RBAC_MODE`. This means that with RBAC on, a configured identity's token authorizes writes per the matrix, but reads are still gated by whatever `DASHBOARD_TOKEN` is set to (which may be a different, unrelated credential, or unset on loopback). This is a known asymmetry, acceptable for Stage 2 because no read route exposes an action the matrix would deny (every role in section 3 can read), but it means read access itself is not role-scoped.
- `DASHBOARD_IDENTITIES` identities are validated at construction time only (process start); there is no hot-reload.
