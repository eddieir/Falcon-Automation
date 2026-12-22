# Packaging and support decision (options analysis)

Status: **DECISION PENDING. No licence change is proposed.** Tracks issue #98 (`[M7] Prepare sustainable product packaging and support policies`, proposed, not yet implemented).

**Legal sign-off is required before any licence change, any new commercial terms, or any public statement about support.** This document is not legal advice and makes no legal determination.

## 1. Current facts (verified)

- `package.json` declares `"license": "Apache-2.0"`.
- `LICENSE` at the repository root is the Apache License, Version 2.0 text.
- `package.json` version is `1.2.1`. The package is published to npm as `falcon-automation`; earlier releases 1.1.0 and 1.1.2 are history only. Confirm the published npm version before quoting it.
- No paid support, SLA, or hosted offering exists in this repository. Do not describe one.

## 2. Options compared

All cost figures are **hypotheses to be validated**. No prices are set. No revenue is assumed.

| Option | Description | Licence impact | Hypothesised cost (one-time / ongoing) | Maintenance load | Main risk |
|---|---|---|---|---|---|
| A. Open source only (status quo) | Apache-2.0; community support via issues | None | Low cash; time for issue triage | Low to medium | No dedicated revenue; support expectations unclear |
| B. Open source plus paid support | Same licence; paid support contracts with response targets | Contract terms only; needs legal review | Support staffing (unknown); tooling | Medium to high | Response obligations; staff capacity |
| C. Open core | Core stays Apache-2.0; some features (for example enterprise RBAC, dashboards) under a commercial licence | **Licence change or dual licensing; legal review mandatory** | Engineering for feature gating; licence administration | High | Community trust; contributor terms (CLA) needed |
| D. Hosted service | Falcon runs as a managed service; source remains Apache-2.0 | Service terms; data processing terms; legal review | Infrastructure (unknown); security operations | High | Data-handling obligations; uptime expectations |
| E. Commercial licence for specific features | Dual-licence selected components | Licence change; legal review mandatory | Licence administration; legal fees | Medium | Same as C |

Not evaluated here: pricing tiers, revenue targets, or competitor pricing. Market research is out of scope for this document.

## 3. Proposed support expectations (no SLA promised)

Proposed for discussion, not commitments:

- **Community (all options):** issues triaged on a best-effort basis; no response time promised.
- **Paid support (option B, if pursued):** scope defined in a written contract; response targets to be decided by the CTO and reviewed by legal before any publication. This repository must not publish response times until they are contractually agreed and staffed.
- **Security reports:** continue through the repository's security policy and GitHub advisory channel. Support tiers must not change how vulnerabilities are handled.

## 4. IP and licence review checklist

Complete before any option other than A is considered for implementation:

- [ ] Confirm copyright holders for all contributions (contributor list and any CLA requirement).
- [ ] Confirm Apache-2.0 compatibility of every runtime dependency and bundled asset (run the existing dependency licence review; record output).
- [ ] Identify any code that would move to a different licence and confirm the right to relicense it.
- [ ] Check trademark use of "Falcon" and `falcon-automation` for the npm package and any hosted offering.
- [ ] Review patent grant implications of any change under Apache-2.0 section 3.
- [ ] Confirm that no third-party service terms restrict the intended offering (model providers, hosting).
- [ ] Obtain written legal sign-off from qualified counsel. **Required; not yet requested.**
- [ ] Record the CTO decision in the decision log with date and rationale.

## 5. Maintenance load (qualitative)

Estimated effort categories only; no hours are claimed.

- Issue and pull-request triage: applies to all options.
- Release and npm publishing: applies to all options.
- Commercial contract administration, licence key handling, billing: options B to E.
- Hosted operations, incident response, data-processing duties: option D.
- Dual-licence maintenance and contributor agreements: options C and E.

## 6. Recommendation status

No recommendation is made in this document. The only decision recorded is that **no licence change is proposed**. The CTO holds final authority.

## 7. Validation status

- Licence facts in section 1: verified by reading `package.json` and `LICENSE`.
- Cost figures: none verified; all are hypotheses.
- No support terms, SLAs, or prices are offered by this repository.
- Public statements about packaging must wait for legal sign-off.
