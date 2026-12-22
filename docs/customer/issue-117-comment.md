# Comment for issue #117 (draft for the owner to post)

Status: draft. Nothing is posted by this repository.

---

First external run of the healing benchmark, Falcon 1.2.1, Chromium, Tier 2.5 (CandidateMatcher) only. Full report: `docs/benchmarks/external-2026-12-21.md`.

Pooled counted subjects (todomvc, sb-admin-2, pdfjs-viewer):

- Moved, healable: n = 30, healed 0, recovery 0.0% (95% CI 0.0%–11.4%).
- Gone plus look-alike: n = 30, false passes 0, false-pass rate 0.0% (95% CI 0.0%–11.4%).
- Refusals among healable moved cases: below_threshold 12, insufficient_identity_evidence 18.

Owner-authored row (axon-radar), reported separately and not pooled: moved n = 10, healed 0.

Mutations were authored by the team and frozen before the run. Counts are mutations, not independent elements. Rates below n = 30 are indicative. Protocol: `docs/research/external-healing-accuracy-protocol.md`.

---
