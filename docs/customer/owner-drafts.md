# Owner drafts (text for the owner to post; nothing is sent by this repository)

## 1a. Issue #96 body (design-partner evaluations)

**[M7] Run three scoped design-partner evaluations**

Goal: three informed-consent pilots that follow the two-week script in `docs/customer/design-partner-evaluation-kit.md` section 9, or a written recruitment blocker.

Acceptance criteria (each is testable):
- [ ] Entry criteria in 9.1 are checked and recorded for each partner before start (Playwright suite in CI, Node 22+, staging `BASE_URL`, signed consent on file, named reviewer, at least 14 days of CI history).
- [ ] Baseline is frozen on Day 1 for the three metrics in 9.2: selector-caused red builds per week, median minutes to fix, false heals.
- [ ] Day-14 metrics are recorded with the same definitions. Any unmeasured metric is recorded as `TBD`, not estimated.
- [ ] Every proposed repair has an approver or a refusal reason in the data sheet (9.5).
- [ ] Stop-condition log is reviewed on Day 14, with a reason for each stop.
- [ ] Exit interview (9.6, at most 8 questions) is completed for each partner.
- [ ] Results file lists partner count, Falcon revision SHA and package version, and all limitations. Partner identities are excluded unless consent allows them.
- [ ] No pricing or support commitment appears in any public text.

Out of scope: automatic merges, risk waivers, and any production URL or credential.

## 1b. Issue #117 body (external apps healing benchmark)

**Measure Tier 2.5 healing on applications Falcon's authors did not write**

Background: `docs/research/external-healing-accuracy-protocol.md` defines the method. `docs/benchmarks/external-2026-12-21.md` holds the first run (3 counted subjects, 30 mutations per bucket, pooled recovery 0/30 and false-pass 0/30, Wilson 95% intervals reported).

Acceptance criteria (each is testable):
- [ ] At least 3 open-source web apps are pinned by repository URL and commit SHA before scoring. None is authored by a Falcon contributor.
- [ ] Each app has at least 10 mutations in the `moved` bucket and at least 10 in the `gone-lookalike` bucket. Mutations and labels are frozen by content digest before the Falcon run.
- [ ] Labels are written by one person and checked by an independent reviewer. The disagreement rate is reported.
- [ ] Falcon runs with default thresholds through `npm run benchmark:external`. Any tuned run is reported separately and flagged as tuned.
- [ ] Each bucket reports n and a Wilson 95% interval. A bucket with n < 30 is labelled "indicative". A zero denominator is reported as N/A, not 0.
- [ ] The two buckets are never pooled into one accuracy figure.
- [ ] The results file lists every excluded run and its reason, and Falcon's worst misses with reasons.
- [ ] A deterministic check confirms the results file is schema-valid, that counts sum correctly, and that no README claim exceeds what the file supports.
- [ ] The external run stays manual or scheduled. It is not a PR gate, and no third-party live site is used.

## 2. Correction to the 1.2 release post

The 1.2 post says a wrong heal is "impossible to miss". That holds only when Falcon heals. A selector that still matches a look-alike is clicked without a heal unless stored evidence contradicts it. An identical look-alike is still clicked. See CAP-45 in `docs/CAPABILITY-TRUTH-TABLE.md` (status PARTIAL).

## 3. Actions only the owner can take

- Enable Dependabot alerts in the repository settings. This is not verifiable from the repository.
- Commission the independent review in issue #103.
- Decide packaging and pricing using `docs/customer/packaging-and-support-decision.md`. Legal sign-off is needed before any licence or public support statement.
- After merge, run the Live Provider Checks workflow (`.github/workflows/live-providers.yml`) on `main` and confirm it reports skipped when no provider keys are set.
