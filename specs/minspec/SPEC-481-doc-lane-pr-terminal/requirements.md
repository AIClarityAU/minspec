---
id: SPEC-481
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-009  # Team Readiness - the DR-057 phase-advance family
relates_to: [DR-057, DR-121, DR-119, DR-108, DR-061, SPEC-300, "#735", "#712", "#732", "#734", "#738", "#2980", "#3348"]
depends_on: [DR-057, DR-121]
implements: none
implements_reason: >-
  Specify phase only. Which files carry the work is decided at Plan; the candidates are
  scripts/dispatch-issue.sh (the publish tail), scripts/dispatch-ready-check.sh (the build
  guard) and scripts/roles/tasks.md.
phases:
  specify: in-progress
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# MinSpec - Doc-lane PR terminal for a generated tasks.md (Requirements)

> **SPECIFICATION ONLY.** Written by a Specify-only dispatch (DR-076/#1169). Nothing is built until a human resolves **Decisions needed (Clarify)** and approves it.

> Materializes [#735](https://github.com/AIClarityAU/minspec/issues/735), a component of
> [#712](https://github.com/AIClarityAU/minspec/issues/712). Rests on
> [DR-057](../../../docs/decisions/DR-057.md) section 5 and
> [DR-121](../../../docs/decisions/DR-121.md), which changed what that section can assume.

## One-Sentence Scope

Publish a generated `tasks.md` as its own pull request that is independently AI-reviewed, merges
without a founder keystroke where an accepted delegation allows it, and cannot let a build start
before the reviewed file is on `main`.

## Read this first: the issue's terminal no longer matches the repo

The issue asks for: auto-merge on `ai-review:pass`, then a human Alt-A that flips status and
writes an approval record. Read in the checkout this spec was written from:

1. **Native auto-merge is withheld for any `specs/**` pull request.**
   `paths_have_approvable_doc` (`scripts/dispatch-issue.sh`) matches the docs corpus
   (`scripts/lib/docs-corpus.sh`). DR-057's own correction note says its section 5 "cannot
   happen as written".
2. **A merge path for plan artifacts now exists.** DR-121 (accepted) admits a `design.md` or
   `tasks.md` pull request for one spec, once that spec is approved on `main` with a fresh
   record, merged directly at the judged head. The arm is in `scripts/lib/delegated-merge.ts`
   (`planArmFacts`) and the drain sends plan pull requests to it (`scripts/drain-inbox.sh`).
   I read the code; I did not run it.
3. **Alt-A cannot approve a plan artifact.** The approvable classifier admits only
   `requirements.md` and `spec.md` as specs
   (`packages/minspec/src/lib/approvable.ts:26,41`). So the file this issue is about never
   gets an approval record, and there is none to wait for.
4. **The founder ruled the sign-off out.** DR-121 quotes him: "i never want to approve a
   design.md or tasks.md".

So the requirements below assume Clarify Q1 option A (no human `tasks.md` gate). If Q1 is
answered otherwise, FR-5, FR-6 and AC-5 to AC-7 must be rewritten.

## Current behaviour that would break the lane

- **A `tasks.md` pull request dispatched the ordinary way is refused by the delegated lane.**
  A build-mode dispatch appends `Closes #N` to the body (`scripts/dispatch-issue.sh`, the
  trailer block near line 2860). `delegated_merge_human_claims` treats an `agent/issue-N`
  branch whose paths are all under `specs/` as a specify-only pull request and denies it with
  `spec-pr-closes-build-issue` if it closes anything.
- **No queue consumer was found.** A search of `scripts/*.sh` for `queue` found nothing that
  reads `.minspec/queue/`. The producer (`packages/minspec/src/lib/phase-advance-queue.ts`)
  and the role (`scripts/roles/tasks.md`) exist.

## Functional Requirements

- **FR-1 Worktree, then pull request.** The generation agent commits in an isolated,
  credential-free worktree. The parent process pushes and opens the pull request against
  `main`. Nothing writes `tasks.md` to `main` directly. The pull request and every non-merge
  commit are attributed to `minspec-sdd[bot]` (DR-121 section 2.4).
- **FR-2 One-file scope guard.** Before any push, the committed diff must be exactly one added
  file, `specs/<product>/SPEC-NNN-<slug>/tasks.md`, for the spec the run was asked for. Any
  other path, an empty diff, a modification of an existing `tasks.md`, or an unreadable diff
  publishes nothing and reports why. The guard is code, not role prose.
- **FR-3 The body closes nothing.** The pull request references its issue (if any) and its
  spec, and carries no closing keyword, including any the agent wrote. A generated plan does
  not finish the work it plans.
- **FR-4 Independent review before merge.** The pull request is opened so that
  `ai-review.yml` runs on it. A dispatcher-side advisory review does not count as the verdict.
- **FR-5 Merge only through the delegated plan arm.** The doc lane adds no merge path of its
  own and never arms native auto-merge. It leaves the pull request in a state the drain's
  delegated judge will take: not draft, no auto-merge armed, no closing link, and no
  creator hand-off comment written merely because a merge is pending. Where the arm does not
  apply (no accepted delegation, another repository, spec approval stale or missing), the pull
  request stays held and says why. It is never merged by weakening a condition.
- **FR-6 Build waits for the reviewed file.** For a T3 or T4 spec with a doc-lane pull request
  open for its `tasks.md`, or with a queued generation request and no `tasks.md` on `main`, a
  build dispatch is refused with a reason naming the pull request or request. An unreadable
  answer refuses. This is enforced by the dispatch readiness check, not by `spec-gate`.
- **FR-7 No change to approval state.** The lane writes nothing under `.minspec/approvals/` and
  does not edit `requirements.md` or `design.md`, including their `phases:` maps and `status:`.
- **FR-8 One live pull request per spec.** A second run for a spec that already has an open
  doc-lane pull request, or already has `tasks.md` on `main`, starts nothing. This matters
  because the drain sweep re-enqueues while `tasks.md` is absent from `main` (SPEC-300 FR-3).
- **FR-9 Visible failure.** A failed generation, push, pull-request creation or review leaves a
  visible record (issue comment, label or red run) and never reads as done. A review that asks
  for changes follows the existing remediation path; the plan must confirm that path picks up
  the branch name chosen.

## Acceptance Criteria

- **AC-1** Given a clean one-file `tasks.md` commit, the lane opens one pull request against
  `main`; no commit reaches `main` outside it (FR-1).
- **AC-2** Fixtures with an extra path, an empty diff, a modified `tasks.md`, a wrong spec
  directory and an unreadable diff each publish nothing (FR-2). Removing the guard turns each red.
- **AC-3** A body containing `Closes #N` written by the agent is published without it (FR-3).
- **AC-4** The doc-lane pull request, with spec approved and `ai-review:pass` on its head, is
  admitted by the delegated judge **and** by `delegated_merge_human_claims`; a test covers
  both, since the second is what refuses an ordinary dispatch today (FR-5).
- **AC-5** With the same pull request and a stale spec approval, nothing merges and the reason
  is `plan-spec-approval-stale` (FR-5).
- **AC-6** A build dispatch is refused while the `tasks.md` pull request is open, and allowed by
  this rule once `tasks.md` is on `main` and the spec approval is fresh (FR-6).
- **AC-7** An unreadable pull-request list refuses the build (FR-6).
- **AC-8** After a full run, no approval record, `requirements.md` or `design.md` has changed
  (FR-7).
- **AC-9** Two requests for one spec produce one pull request (FR-8).

## Invariants this must not break

- Constitution 1: the Tier-0 extension runs no model and makes no network call; this lane lives
  in dispatch scripts (DR-057 section 2).
- Constitution 2 (no silent gate): every guard here fails closed and says so.
- Constitution 3 (blast radius): nothing here changes behaviour in a repository without
  `.minspec/`. The delegation covers only AIClarityAU/minspec.
- DR-121 section 2: no condition is loosened. DR-108 section 2: no delegation is widened.
- Specify-only dispatches keep their scope guard and their no-closing-link rule (#3348).
- An approved spec's approval record and hash are untouched.

## Decisions needed (Clarify)

**Q1. Is there still a human sign-off on `tasks.md`?**
- **A (rec).** No. The terminal is AI review, then the DR-121 delegated merge. The spec's own
  approval is the human gate, and FR-6 keeps build behind the reviewed file. Cost: a plan
  defect the reviewer misses reaches `main` unseen (DR-121 already accepts this). It also
  departs from DR-057 section 5, which needs an "Amended by" note or a superseding record
  before Plan.
- B. Keep the issue as written: make `tasks.md` approvable and require Alt-A. Cost: a human
  keystroke on a document he has said he will not approve, a reversal of the narrowing in #630,
  and a conflict with DR-121.

**Recorded selection:** A, no human sign-off on `tasks.md`; AI review then the DR-121 delegated merge (DR-057 section 5 still needs its "Amended by" note before Plan) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**Q2. Where does the lane's pull request come from?**
- **A (rec).** A branch keyed on the spec (for example `agent/tasks-SPEC-NNN`), opened with no
  closing keyword. It gives FR-8 a deterministic key, and a queue request has no issue number.
  Cost: claim, shepherd and remediation code keyed on `agent/issue-N` must learn a second shape.
- B. Reuse `agent/issue-N` with a `Refs` body. Cost: someone must file or find an issue for
  every queued request.

**Recorded selection:** A, a branch keyed on the spec, opened with no closing keyword - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**Q3. Who dequeues?** #735 describes publishing, and I found no consumer that runs the `tasks`
role from the queue.
- **A (rec).** This spec covers only the terminal (an entry point taking a spec directory); the
  consumer is a separate issue. Cost: the lane does nothing unattended until that is built.
- B. Add the consumer here. Cost: a larger change that also needs claim, quota and retry rules.

**Recorded selection:** A, this spec covers only the terminal; the consumer is a separate issue - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**Q4. What `status:` does a merged `tasks.md` carry?** The role writes `specifying`.
- **A (rec).** Keep it. Nothing in this lane flips it. Cost: under Q1 A nothing ever approves
  the file, so `specifying` may read as still waiting. Plan must check what reads it.
- B. Generate it as `planning`. Cost: changes the role's contract, and the label is true only
  after merge.

**Recorded selection:** A, keep `status: specifying` - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

## Risks to check at Plan

- The `tasks` role requires `phases.plan: done` and `tasks: pending`. Approval sets `plan` to
  `in-progress` (`phasesForApproval`, `packages/minspec/src/lib/lifecycle.ts`), and I did not
  find what later marks it `done`. If nothing does, generation escalates every time. This
  belongs to #732, but the lane is useless without it.
- Adopter repositories have no delegation, so their pull request stays held for a human merge.
  That is intended by FR-5 and should be stated in whatever ships.

## Out of scope

The queue producer and drain sweep (SPEC-300), the `tasks` role's content (#732), the
`design.md` lane switch (#736), regeneration on upstream change (#738), and any change to
DR-121's merge conditions or to `.github/workflows/`.
