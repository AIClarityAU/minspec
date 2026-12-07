---
id: SPEC-507
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-009  # Team Readiness - guardrails a repo must carry; a merge gate whose pass witness can be borrowed from another PR or another base is not one
aspects: [ci-review, ready-to-merge, provenance, no-silent-gate, security]
depends_on: [SPEC-268]
relates_to: ["#4165", "#4079", "#4140", "#2982", "#466", "#810", "#397", "#1973", "SPEC-268", "DR-115", "DR-112"]
implements: none
implements_reason: >-
  Specify phase only. Which files this spec owns is set at Plan; the expected surface is
  .github/scripts/ai-review-guard.js (+ its test), .github/workflows/ai-review.yml,
  .github/workflows/ready-to-merge.yml, the scaffold templates generated from them, and
  SPEC-268's design.md R6 wording.
phases:
  specify: in-progress
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# SPEC-507: An ai-review pass counts only for the pull request and the base it reviewed

> **SPECIFICATION ONLY.** Nothing is built by the dispatch that produced this. A human
> reads it, answers [Decisions needed (Clarify)](#decisions-needed-clarify), and approves it
> through the normal spec-approval gate before any code changes. Specification for issue
> #4165 (found by the DR-112 second-verdict review of #4079 at `420a78ac`). It rests on the
> trust model of SPEC-268 (only the Claude secret is required) and DR-115 (accepted costs of
> the no-App arm). No DR is minted: every choice below can be reverted in under a day
> (DR-359 filter).

## In plain terms

The merge gate (`ready-to-merge`) goes green only when it finds proof that the AI review
passed. Today that proof is tied to one thing: the **head commit**. It is not tied to the
**pull request** that triggered the review, nor to the **base branch** the review diffed
against. Two consequences:

1. Two open pull requests can share a head commit. A genuine passing review of pull request
   B (against a harmless base) can be read as pull request A's proof.
2. A pull request can be pointed at a harmless base, reviewed (the diff is tiny, it passes),
   and then pointed back at `main`. Changing the base does not trigger a re-review or a
   re-check, and the old proof still matches the head commit, so the gate stays green on a
   diff nobody reviewed.

After this change, the proof names the pull request and the base it reviewed, the gate
refuses proof that names anything else, and changing a pull request's base re-checks the
gate.

## Grounding (observed at base `43d90b4d`)

- **Run-to-PR binding is `pull_requests` membership only.** `selectReviewRun`
  (`.github/scripts/ai-review-guard.js:1299-1329`) keeps a run when
  `r.pull_requests.some((p) => p.number === prNumber)` (`:1312-1313`). GitHub documents
  `pull_requests` on a workflow run as the open PRs whose head matches, "not necessarily"
  the one that triggered the run (quoted in #4165; not re-fetched here - no network on this
  dispatch). The test fixture `pull_requests: [{ number: 8 }]`
  (`.github/scripts/ai-review-guard.test.js:189`) lists only the triggering PR, so it cannot
  catch the cross-PR case.
- **The run witness carries no PR and no base.** `verifyReviewRunWitness` (`:1338-1362`)
  matches the fixed job name `runner-actions` (`REVIEW_ACTIONS_JOB`, `:1291`) and the fixed
  step name `Record the ai-review:pass witness for the merge gate (SPEC-268)`
  (`PASS_WITNESS_STEP`, `:1293`; the step is `.github/workflows/ai-review.yml:1722`).
  It checks `head_sha`, attempt and conclusions, nothing else.
- **The App-arm witnesses are head-SHA only.** `verifyHeadPassStatus` (`:1882`) reads the
  `ai-review/pass` commit status on the head; `verifyHeadPassCheckRun` (`:1952`) reads the
  `ai-review` check-run filtered by `head_sha`; `verifyHeadPassWitness` (`:2021`) accepts
  either. A commit status and a check-run belong to a commit, not a PR or a base. The
  check-run's round record (`renderRoundRecord`, `:1018`) carries `inputHash`, `panelKey`
  and `reviewedSha`, but not the base ref, and the gate does not compare it to the PR's base.
- **No workflow fires on a base change.** `ai-review.yml` triggers on
  `pull_request: [opened, synchronize, reopened]` (`:198-200`); `ready-to-merge.yml` on
  `[opened, synchronize, reopened, labeled, unlabeled]` (`:122-130`) plus the SPEC-268 FR7
  `workflow_run` trigger. Neither listens for `edited`, which is the event GitHub sends when a
  PR's base is changed.
- **The gate reads runs by head.** `ready-to-merge.yml:472-502` lists `ai-review.yml`
  `pull_request` runs with `head_sha: pr.head.sha`, then calls `selectReviewRun` and
  `verifyReviewRunWitness` with `pr.number` and `pr.head.sha` only.
- **The stated residual is wrong for these routes.** The comment at
  `ai-review-guard.js:1282-1285` and SPEC-268 `design.md` R6 (`:197-200`) say running
  ai-review.yml "against a base of their own" needs the `workflows` permission. Routes 1 and
  2 need no workflow edit: the harmless base can carry the genuine, unmodified ai-review.yml.

## Threat routes this spec closes

| Route | Arm | Needs | Today |
|---|---|---|---|
| R-PR: a genuine run for PR B (same head, harmless base) is read as PR A's witness | no-App (run witness) | a forged `ai-review:pass` label on A (any write-scoped `GITHUB_TOKEN` in a no-App repo) + a second PR sharing A's head | accepted |
| R-BASE: retarget A to a harmless base, close/reopen so A's own run reviews the sliver and passes, retarget to `main` | both arms | push to a branch + edit the PR base (ordinary contributor rights) | accepted; gate stays green |

In the App arm, R-PR collapses into R-BASE: a status or check-run is per-commit, so PR B's
App-authored pass on the shared head is read by PR A too. Same head **and** same base means
the same diff, so a cross-PR read with a matching base is not itself a defect; the defect is
the base mismatch. (Inferred from the witness shapes above, not observed on a live run.)

## Functional requirements

**FR1 - The no-App run witness names its PR and its base.** The ai-review.yml witness that
`verifyReviewRunWitness` reads (the job name, the step name, or the workflow `run-name` -
whichever field GitHub writes from the workflow file and returns through the Actions API;
Plan picks one) is rendered from `github.event.pull_request.number` and
`github.event.pull_request.base.ref` of the triggering event. The rendered value is written
only by GitHub's expression evaluation; no step script writes it.

**FR2 - The gate accepts the run witness only for this PR and this base.**
`verifyReviewRunWitness` (or its successor) is given the PR number and the PR's **current**
base ref as read by the gate, renders the expected witness from them with the same single
helper FR1 uses (one source; a test binds the workflow text to the helper, as today's
`PASS_WITNESS_STEP` test does), and reports `verified: false` with a reason naming the
mismatch for any other value. A missing, malformed or unparseable witness is not verified.

**FR3 - Run selection is per PR and per base, latest wins, never a borrowed run.**
`selectReviewRun` picks the latest completed `ai-review.yml` `pull_request` run on this head
**whose witness names this PR and this base** (FR1). Runs for another PR, or for this PR
against another base, are ignored for selection, but a later run for (this PR, this base)
that failed or did not record a pass still supersedes an earlier pass. If GitHub's
`pull_requests` membership is used at all, it is only a pre-filter, never the binding.
How to behave when another open PR shares the head is [D1](#decisions-needed-clarify).

**FR4 - The App-arm witnesses name the reviewed base.** The `ai-review` check-run and the
`ai-review/pass` commit status written by the App arm carry the base ref (and the PR
number, if D1 picks the strict option) of the review that produced them, in a field the gate
parses: the check-run's output (alongside the round record) and the status's description or
target URL. `verifyHeadPassCheckRun` / `verifyHeadPassStatus` accept a witness only when the
recorded base equals the PR's current base ref. A witness with no recorded base (written
before this change) is not verified - see [D3](#decisions-needed-clarify) for the
transition.

**FR5 - A base change re-checks the gate, in both arms.** `ready-to-merge.yml` runs on
`pull_request` `edited` when the event's `changes.base` is present, and only then (a title
or body edit does not run it). It re-evaluates exactly as on `synchronize`, so with FR2/FR4
a pass bound to the old base no longer counts and the status turns `failure` with a reason
naming the base change. It shares the existing per-PR concurrency group
(`ready-to-merge-<PR number>`, `cancel-in-progress: false`, #1973) and pins its guard
checkout to the PR's base SHA as the other `pull_request` triggers do. Whether ai-review
also re-reviews on a base change is [D2](#decisions-needed-clarify).

**FR6 - The verdict carry (#1688) never carries across a base change.** A verdict carried to a
new head keeps the base of the round it came from; the gate's FR2/FR4 base check applies to
the carried witness exactly as to a fresh one, so a carry cannot launder a pass from one base
to another.

**FR7 - The residual wording is corrected.** The guard comment at
`ai-review-guard.js:1282-1285` and SPEC-268 `design.md` R6 stop saying the base route needs
the `workflows` permission. They state what this spec closes (R-PR, R-BASE) and what remains
(see [Residuals](#residuals-recorded-not-closed)).

**FR8 - Scaffold parity.** The changed `ai-review.yml`, `ready-to-merge.yml` and guard reach
adopters through the generated templates (`packages/minspec/src/lib/ci-review-templates.ts`,
regenerated by `scripts/gen-ci-templates.mjs`), so an adopter repo gets the same binding.
Plan states how a base guard that predates this change behaves: it must fail closed (no
pass), never pass by ignoring the new fields - the existing feature-detection pattern
(`typeof guard.X === 'function'`) is the model.

## Acceptance criteria

- **AC1 (R-PR, no-App).** A fixture run listing `pull_requests: [{number: A}, {number: B}]`
  whose witness names PR B is rejected for PR A; the existing single-PR fixture is replaced
  by it. A run whose witness names A and A's base is accepted.
- **AC2 (R-BASE, no-App).** A run whose witness names (A, `stub`) is rejected when A's current
  base is `main`; a later failed run for (A, `main`) supersedes an earlier pass for (A, `main`).
- **AC3 (R-BASE, App arm).** An `ai-review` check-run and an `ai-review/pass` status recording
  base `stub` are each rejected when the PR's base is `main`; recording `main`, accepted.
  A witness with no recorded base follows the D3 answer and has a test for it.
- **AC4 (trigger).** A test (workflow-text or harness) shows `ready-to-merge.yml` runs on
  `edited` with `changes.base` and skips `edited` without it; a gate run after a base change
  over a pass bound to the old base posts `failure`.
- **AC5 (rendered name is observed, not assumed).** Before the no-App binding is called done,
  one real ai-review run is shown (run id cited in the PR) whose Actions API job/step/run
  name contains the evaluated PR number and base ref. Whether GitHub evaluates expressions in
  that field is unverified here; if it does not, the gate fails closed on every no-App PR,
  which is safe but breaks SPEC-268, so this must be observed.
- **AC6 (no injection).** `base.ref` and the PR number appear only in GitHub-evaluated name
  fields and in parsed, validated gate input - never interpolated with `${{ }}` into a `run:`
  script body (branch names are attacker-chosen). A test or lint check asserts it for the
  touched workflows.
- **AC7 (carry).** A carried verdict from a round on base `stub` is rejected when the PR's
  base is `main` (FR6).
- **AC8 (wording).** The guard comment and SPEC-268 R6 no longer claim the base route needs
  `workflows`; grep for "base of their own" / "base they control" returns only corrected text.
- **AC9 (scaffold).** The regenerated templates byte-match the repo's workflows (the existing
  template-parity test passes).

## Invariants this change must not break

- **Invariant 2 - no silent gate.** Every new check fails closed and visibly: a witness that
  cannot be read, parsed or matched is "not verified" with a reason in the gate's status
  description; no `|| true`, no swallowed parse error. The App arm keeps two independent
  witnesses (status and check-run); both gain the base binding, so losing `statuses: write`
  still leaves a full-strength, base-bound check-run witness.
- **Invariant 3 - blast radius.** Changes reach only repos that carry `.minspec/` and the
  scaffolded workflows; no org- or machine-wide setting changes.
- **Invariant 1 - offline.** Nothing in the extension makes a new network call; this is CI
  machinery only.
- **SHA binding stays.** The existing head-SHA binding (#466, #810) is kept; the base and PR
  binding is added to it, never substituted for it.
- **Single writer of `ready-to-merge`** (SPEC-268 FR7) - ai-review.yml still never posts it.
- **Machinery refusal** (SPEC-268 FR6) is unchanged.

## Residuals (recorded, not closed)

- **A base change made with `GITHUB_TOKEN` fires no `edited` run.** GitHub creates no
  workflow run for events a `GITHUB_TOKEN` causes (the same rule SPEC-268 FR7 works around
  for labels). If a workflow holding `pull-requests: write` retargets the PR, FR5 never fires
  and the `ready-to-merge` status already on the head (green, bound to the old base) stays
  until the next gate run. FR2/FR4 make every later gate run correct; the gap is only the
  status already posted. In a no-App repo this sits inside DR-115's accepted forgery class
  (any write-scoped default-branch token can already forge a pass); in an App repo it is new
  to state. Whether to close it is [D4](#decisions-needed-clarify).
- **Base ref, not base SHA.** Binding is to the base branch name. Movement of `main` after the
  review is not a defect here: `strict` up-to-date rules force a new head, which re-reviews or
  carries under #1688's existing rules.
- **Deleting a newer failed run** (`actions: write`) still re-exposes an older pass for the
  same (PR, base, head) - unchanged from SPEC-268's stated residual.

## Out of scope

- The SPEC-268 FR7 re-evaluation residuals (#4140).
- Replacing `GITHUB_TOKEN` identities with the broker (SPEC-034).
- Pinning the required `ready-to-merge` status to an integration in the ruleset (no-App
  forgery of the gate status itself is DR-115's accepted cost).

## Decisions needed (Clarify)

**D1 - Another open PR shares the head.**
- (a) **(rec)** Select only runs whose witness names this PR and this base (FR3); ignore
  others. Cost: relies entirely on FR1's rendered name being GitHub-written; if a future
  GitHub change stopped evaluating it, every no-App PR fails closed (safe, but disruptive)
  rather than silently accepting.
- (b) Additionally fail closed whenever any other open PR shares the head (the issue's second
  option). Cost: legitimate duplicate/stacked PRs on one head can never go green without a
  human merge, and the gate gains another API read (open-PR list) that can itself fail.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**D2 - Does a base change also re-run the review?**
- (a) **(rec)** Yes: ai-review.yml also runs on `edited` with `changes.base`, so a retargeted
  PR gets a fresh review without a close/reopen. Cost: one extra review (Claude tokens) per
  retarget, and ai-review.yml gains a trigger whose job-level filter must be exact or every
  title edit costs a review.
- (b) No: the gate goes red on a retarget (FR5) and the author pushes or closes/reopens to get
  a review. Cost: a human step on every retarget, which is uncommon but real for stacked PRs.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**D3 - App-arm witnesses written before this change (no recorded base).**
- (a) **(rec)** Treat as not verified (fail closed). Cost: every open App-arm PR goes red at
  its next gate run after merge and needs a re-review (push or close/reopen) - a one-time
  token spend over the open-PR queue.
- (b) Accept a base-less witness for a fixed grace window. Cost: the R-BASE route stays open
  for that window, and the grace logic is itself machinery that must later be removed.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**D4 - The token-made retarget residual.**
- (a) **(rec)** Record it (as above) and track it as a follow-up issue; do not build more now.
  Cost: in an App repo a workflow holding `pull-requests: write` can still leave a stale
  green `ready-to-merge` after retargeting, until the next push or label event.
- (b) Add a scheduled sweep that re-evaluates `ready-to-merge` for open PRs whose status is
  green. Cost: Actions minutes on every interval for every open PR, and a new scheduled
  writer of the required status that must share the per-PR concurrency group.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

## Rejected alternatives (DR-086 section 4)

- **Bind to the reviewed-input fingerprint instead of the base ref** (the gate recomputes the
  three-dot diff and compares `inputHash`): rejected for now - the gate would need a full
  fetch of base and head and to reproduce ai-review's exclusion list exactly; any drift fails
  every PR closed. The base ref closes both routes with data the gate already has.
- **Trust `pull_requests` membership plus a single-PR check**: rejected - GitHub documents the
  field as not identifying the triggering PR, so it cannot be the binding (FR3).
- **Strip `ai-review:pass` on `edited` only, without witness binding**: rejected - a
  token-made retarget fires no `edited`, and the label is not the witness; the binding must
  live in what the gate verifies.
