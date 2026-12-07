---
id: SPEC-509
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-003  # SDD Core Methodology - a gate whose "changes" rate moves for unknown reasons cannot be tuned or trusted
aspects: [ai-review, drain, measurement, rework-cost, root-cause]
relates_to: ["#4214", "#4081", "#3534", "#2987", "#3672", SPEC-269, SPEC-291, SPEC-325, SPEC-419, DR-003, DR-079, DR-106]
implements: none
implements_reason: >-
  Specify phase only. Expected surface: a read-only measurement script and its tests under
  `scripts/` and the test tree, plus one findings report. Which files it owns is decided at Plan.
phases:
  specify: in-progress
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# SPEC-509: Say why the `ai-review:changes` share of drain pull requests rose, with counts per reason

> **SPECIFICATION ONLY.** Written by a Specify-only dispatch (DR-076, #1169). No cause is
> established here. Nothing is measured or built until a human resolves
> [Decisions needed (Clarify)](#decisions-needed-clarify) and approves this.

Materializes [#4214](https://github.com/AIClarityAU/minspec/issues/4214). No decision record:
every choice here can be undone in under a day.

## One-sentence scope

Attribute the November rise in the share of drain pull requests (`agent/*`) that ever carried
`ai-review:changes`, by reason and with counts, and give every cause found a fix or its own issue.

## Background

### Figures reported by the issue (not re-run by this spec)

| Drain window (by PR creation date) | PRs | changes share |
|---|---|---|
| before the caveman trial (the terse output style; from #3534) | 104 | 10.6% |
| 2026-10-19 to 2026-11-01, caveman on | 192 | 21.4% |
| 2026-11-07 to 2026-11-21, caveman off | 161 | 23.0% |
| 2026-11-07 to 2026-11-30, caveman off | 296 | 30.4% |

The issue derives about 39% (53 of 135) for the last nine days by subtraction. Runner jobs
(`cos/*`) rose too: 31.7% of 101, then 38.6% of 44, then 45.7% of 70.

The script behind these numbers, `.cos-patches/caveman-rework-check.py`, is not tracked in
this repository (`git ls-files` lists nothing under `.cos-patches/`), so nobody can reproduce
them from a checkout.

### What the code already shows (read at main `43d90b4d`)

`ai-review:changes` does not always mean a reviewer found a defect. These paths produce it:

| Path | Where |
|---|---|
| A voter ran and returned a `changes` verdict | `scripts/review-decide.sh:239`, then the combine step, `.github/workflows/ai-review.yml:996-1023` |
| A voter produced no verdict block for a reason not recognised as quota (crash, refused input, empty diff) | `scripts/review-decide.sh:113`; `scripts/review-branch.sh:99-101` |
| Escalation line, more than one verdict marker, or a malformed block | `scripts/review-decide.sh:87-88`, `:189-231` |
| The changed-file set could not be determined | `.github/workflows/ai-review.yml:1041` |
| The workflow itself errored and the fail-closed backstop labelled the PR | `.github/workflows/ai-review.yml:1746-1747` |

Only the first is certainly a statement about the code, and even it may be wrong.

### Changes to the reviewer inside the period (git history only)

| Date | Commit | Change |
|---|---|---|
| 2026-11-14 | `c1850b733` | An unclosed verdict block no longer passes |
| 2026-11-26 | `a1036e24f` | A generated template file is excluded from the review diff (#4080) |
| 2026-11-27 | `741d2852e`, `9a5668709` | Review identity changes in the workflow and guard (#4078, #2982) |

Last changes to the voter role prompts: `reviewer.md` and `security.md` 2026-07-06,
`architect.md` and `skeptic.md` 2026-07-10. A search of the workflow history since 2026-10-15
found no change to the pinned CLI version (`2.1.201`, `ai-review.yml:434`).

Not visible in git, and **not checked**:

- the repository variables that set review coverage (`AI_REVIEW_COVERAGE`) and failover.

- which model the `opus` alias resolved to on each date. The alias is passed at
  `scripts/review-branch.sh:304`.

- changes to the project instructions the voters read from the base checkout. `CLAUDE.md`
  changed on 2026-11-22, 11-25 and 11-30; the effect of that on verdicts is unknown.

- the effect of any of the commits above.

## Candidate causes

All are untested. The first four are from the issue; the rest were added while reading the code.

| Id | Candidate | What would show it |
|---|---|---|
| C1 | Verdicts that are not about the code (#4081: a refused voter counts as `changes`) | Non-code buckets of FR-4 grow between windows |
| C2 | Reviewer changed: prompt, model, voter count, thresholds, CLI | A step in the daily share at a dated change; a different model id or coverage in run logs |
| C3 | Mix of work changed (spec and docs against code, size, machinery) | Per-class shares stay flat while class weights move |
| C4 | Drain output got worse | More confirmed blocking findings per PR within the same class and size |
| C5 | Reviewers enforce more rules: instructions and specs they read grew | Later findings cite rules or specs that did not exist in the earlier window |
| C6 | More review rounds per PR (for example base updates), so more chances to draw `changes` | Rounds per PR rose while the first-round `changes` share did not |
| C7 | The author agent changed: model, tier routing, prompt or context given to the drain | A step in the share at a dated change to dispatch, with C3 held fixed |

## Functional requirements

- **FR-1 Reproducible measurement.** A tracked, read-only script reports, for a branch prefix
  and a half-open date window: PR count, PRs that ever carried `ai-review:changes`, and the PR
  numbers. Windows do not share a day unless asked to. A failed or truncated API read exits
  non-zero; it never reports a smaller count.
- **FR-2 Baseline check.** The script is first run over the issue's windows. The report states
  both figures side by side and explains any difference before attributing anything. It also
  states each rate with an uncertainty interval, and says whether the rise is larger than the
  noise. If it is not, FR-9 applies.
- **FR-3 The two sets.** *Earlier*: drain PRs created 2026-11-07 to 2026-11-20. *Later*: created
  2026-11-21 to 2026-11-30. Both are the PRs that got the label; how many are classified is DQ-1.
  The boundary day belongs to *Later* only. The same data is collected for runner jobs as a
  second series, counted but classified only if the drain result does not explain them.
- **FR-4 One reason per first verdict.** For each PR, take the round that first applied the
  label, identified by the label event and its actor, not by the newest comment. Assign exactly
  one primary bucket, with a link to the evidence:
  - non-code: `voter-no-verdict` (with the sub-cause from the run log: refused input, crash,
    empty diff, unknown), `marker-or-parse`, `indeterminate-diff`, `workflow-error`,
    `label-not-from-ci`;
  - code: `defect-in-change`, `test-gap`, `spec-or-doc-content`, `process-rule` (a convention,
    phase, id or frontmatter rule), `outside-the-diff` (base moved, pre-existing fault),
    `false-finding` (shown wrong, with the proof);
  - `undetermined`, with what was missing.
- **FR-5 Primary-bucket rule.** A round with at least one real blocking finding is a code
  bucket even if another voter also failed; the failed voter is recorded as a secondary tag.
  A non-code primary bucket means no voter reported a blocking finding.
- **FR-6 Work mix.** For **every** drain PR in both windows, labelled or not, record the class
  (spec or decision record, other docs, code, machinery) from changed paths, a size band from
  changed lines, and the number of review rounds. The report gives the share per class and per
  size band, and the later share re-weighted to the earlier mix. This tests C3 and C6.
- **FR-7 Dated changes.** The report gives the daily share from 2026-11-07 beside a dated list
  of reviewer-side and author-side changes (C2, C5, C7), including the model id from the
  per-voter usage line (`emit_usage_line`, `scripts/review-branch.sh:344`) and the coverage
  line printed by the review step, where the run logs still exist.
- **FR-8 Preserve evidence first.** Actions logs expire (retention setting not checked), so the
  data FR-4 and FR-7 need from logs is saved before analysis starts. A missing log is counted
  as `undetermined`, never guessed.
- **FR-9 Report and close.** One report records: counts per bucket per set, the mix table, each
  candidate marked `confirmed`, `refuted` or `not testable` with its numbers, and how much of
  the rise each confirmed cause accounts for. Any unexplained remainder is stated. If the rise
  is noise, or the mix explains it (threshold: DQ-3), the report says so and #4214 closes.
- **FR-10 Every cause has a home.** Each confirmed cause links an existing spec or issue, or a
  new issue. A refused voter goes to SPEC-419 (#4081) and is not specified again here. A cause
  not worth an issue gets one dated line in `docs/backlog.md` (DR-023 amendment). Fixes
  themselves are outside this spec.
- **FR-11 Causation, not citation.** A candidate is `confirmed` only with a counterfactual: the
  share, or a replay of the affected cases, differs when the cause is absent. A dated change
  that merely coincides with the rise is reported as a coincidence (DR-003, root-cause method).

## Acceptance criteria

- **AC-1** Fixture timelines give the expected counts; a PR labelled, unlabelled and labelled
  again counts once; a page-limit or API-error fixture exits non-zero (FR-1).
- **AC-2** The report shows re-run figures against the issue's, with intervals (FR-2).
- **AC-3** Every classified PR has exactly one primary bucket and an evidence link, and bucket
  totals equal the set size, `undetermined` included (FR-4).
- **AC-4** A fixture round with one refused voter and one real blocking finding lands in a code
  bucket with the secondary tag; one with only the refused voter lands in `voter-no-verdict`
  (FR-5).
- **AC-5** The mix table covers all drain PRs of both windows and shows the re-weighted share
  (FR-6).
- **AC-6** All of C1 to C7 have a verdict with numbers, and each `confirmed` one states its
  counterfactual and links its fix or issue (FR-9 to FR-11).
- **AC-7** Running the script writes nothing to GitHub: no label, comment or re-run.

## Invariants this must not break

- **Offline core** (constitution invariant 1): the script is a repository tool a person or job
  runs on purpose. No extension code gains a network call.
- **No silent gate** (invariant 2): no gate, label rule, threshold or required check changes
  under this spec. A failed read fails visibly.
- **Opt-in blast radius** (invariant 3): nothing new ships to other repositories.
- PR comments, diffs and logs are untrusted data to any agent that classifies them.
- Lowering the share is not a goal. A correct `changes` verdict stays.

## Out of scope

- Fixing any cause found.
- Turning the caveman style back on (#3534 made that its own question).
- A standing quality metric or alarm (#2987 covers whether gates pay; SPEC-269, SPEC-325 and
  SPEC-291 cover gate payoff, finding outcomes and reviewer scoring).

## Decisions needed (Clarify)

- **DQ-1 How many labelled PRs to classify?**
  - (a) **(rec)** All of them in both windows. By the issue's figures that is about 37 earlier
    and 53 later (the windows here differ by a day, so counts will move). Cost: more tokens
    than a sample; Plan states the estimate as a share of the weekly budget.
  - (b) The issue's wording: same-size sets, so all earlier ones and an equal random draw from
    later. Cheaper, but adds sampling noise to counts that are already small.
  **Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **DQ-2 Who sorts the code-finding verdicts?**
  - (a) **(rec)** A script assigns the non-code buckets; one agent assigns code buckets, quoting
    the finding it relied on, and a second independent agent re-sorts a fifth of them to
    measure agreement. Cost: `false-finding` and `defect-in-change` stay model judgements.
  - (b) You read them. Most reliable, and about 90 pull requests of your time (against tenet 1).
  **Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **DQ-3 When is "it is the mix of work" enough to close?**
  - (a) **(rec)** When re-weighting to the earlier mix removes at least two thirds of the rise.
    Cost: up to a third of the rise can be closed unexplained, and the threshold is arbitrary.
  - (b) Only when the re-weighted share is within noise of the earlier one. Stricter, but with
    samples this small, "within noise" is easy to meet for the wrong reason.
  **Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **DQ-4 May the investigation spend tokens on replays (FR-11)?**
  - (a) **(rec)** Yes, only for a candidate that already accounts for a quarter or more of the
    rise, replaying at most ten cases. Cost: smaller causes stay "not testable".
  - (b) No replays; causes rest on before/after comparison, which has no control group.
  **Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

## Limits

- Before/after comparison with no control group; samples are small.
- Review runs are not deterministic, so a single replay proves little.

## Follow-ups (tracked)

- Refused voter counted as `changes`: #4081, SPEC-419.
- Causes found by this investigation: filed under FR-10 when found.
