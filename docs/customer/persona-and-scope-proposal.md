# Persona and scope proposal

Status: **Proposal, owner decides.** Not a roadmap commitment.

**Persona:** QA engineer with an existing Playwright suite whose selectors keep breaking after UI changes.

**Job:** fewer red builds after a UI refactor, without silent wrong fixes.

Evidence limit: the first external benchmark (`docs/benchmarks/external-2026-12-21.md`) healed 0 of 30 healable mutations. Refusals were the outcome, not repairs. Any claim about repair value must wait for further evidence.

| Feature | Proposed class | Evidence of use |
|---|---|---|
| Retry, then scoped approved replay (CAP-05) | Keep core | `tests/regression/healing.check.cjs`, `tests/regression/p14-memory.check.cjs` |
| Local evidence matching that refuses weak or ambiguous matches (CAP-06) | Keep core | `tests/regression/p14-matcher.check.cjs`, `tests/regression/p14-tier25.check.cjs` |
| Published healing benchmark (CAP-24) | Keep core (evidence) | `tests/regression/p14-benchmark.check.cjs`, `tests/regression/external-benchmark.check.cjs`, `docs/benchmarks/external-2026-12-21.md` |
| Bounded site discovery (CAP-03) | Opt-in | `tests/regression/sitesweep.check.cjs` |
| Generated interaction scenarios and DOM scanning (CAP-04) | Opt-in | `tests/regression/core.check.cjs`; partial, structural checks only |
| Firefox and WebKit (CAP-02) | Opt-in | `tests/engines/browser-engines.check.cjs`; non-gating CI job |
| Dashboard review roles via `DASHBOARD_IDENTITIES` (CAP-29) | Opt-in | `src/core/auth/RbacPolicy.js`, `tests/unit/RbacPolicy.check.js` |
| Team control plane, SSO, identity service | Separate package (not built) | `docs/governance/PHASE-PLANS.md`; CAP-29 states none ships |
| Design-partner evaluation kit | Keep docs only | `docs/customer/design-partner-evaluation-kit.md`; 0 evaluations run |

Open question for the owner: whether to keep the pilot focused on Chromium-only selector repair before any multi-browser claim.
