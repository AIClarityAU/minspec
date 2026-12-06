---
id: SPEC-511
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-003  # SDD Core Methodology - a dispatch outcome must say what happened and leave a state something acts on
relates_to: [SPEC-421, SPEC-484, DR-003, DR-076, "#4203", "#4062", "#4093", "#1322", "#2641", "#3348", "#3452"]
affects: [scripts/dispatch-issue.sh, scripts/drain-inbox.sh]  # co-edited, not owned (SPEC-038 single-owner)
implements: none
implements_reason: >-
  Specify phase only. Which files carry the work is decided at Plan.
phases:
  specify: in-progress
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# MinSpec — A run that correctly changes nothing is not a failed dispatch (Requirements)

> **SPECIFICATION ONLY.** Written by a Specify-only dispatch (DR-076). Nothing is built.
> Materializes [#4203](https://github.com/AIClarityAU/minspec/issues/4203). No new DR: each
> choice is a same-day-reversible change to dev-time dispatch scripts. Rests on DR-003 (root
> cause) and the #4062 rule, which it narrows and does not repeal.
>
> **Overlaps SPEC-421** (a "no change needed" dispatch must end terminal or non-ready). Read
> Decision 1 first.

## One-Sentence Scope

A dispatch whose branch has no commit ahead of its base ends as its own outcome, "no change",
with nothing pushed or reviewed, the agent's account kept on the issue, and the issue left in a
state that a later step acts on and that is not closed on the agent's word.

## Root cause

Traced by reading this branch's code (base `43d90b4d`); not run.

The publish arm of `scripts/dispatch-issue.sh` assumes every non-escalated, successful agent
exit produced work. After the pre-publish guards it pushes unconditionally (line 2861), then
calls `run_reviewer_stage` (line 3086). That runs the reviewer, then `ensure_branch_pr`
(line 1987), and treats an empty result as stranded work: `PR_STRANDED=1` (lines 1988-1993),
which ends the script on exit 1 (lines 3410-3412). Nothing on that path counts commits.

The missing gate: no step between "agent exited" and "publish" classifies what the run
produced. #4062 added a correct failure for a missing PR, but its premise (a finished branch
has something to strand) is never checked.

## What happens after the failure (answers the issue's two open points)

- **Label.** The completion stamp is written even after the reviewer stage errors, so the issue
  gets `agent-done` and loses `agent-ready` (lines 3309-3315).
- **Drain count.** Exit 1 is booked as `failed` (`_dispatch_outcome`, `drain-inbox.sh`). It
  counts toward the "every attempted dispatch failed" cycle failure (#2140), so a cycle holding
  only no-change runs reads `CYCLE FAILED`.
- **Thrash rule.** It does not count. The thrash bit is set only by the autocompact signature
  in the output (`classify_dispatch`), not by the exit code. Such a run adds a non-thrash entry
  to the history, so it can end a run of real thrashes.
- **Is `agent-done` picked up again?** Not for a build: it countermands readiness
  (`dispatch-ready-check.sh:315`). The drain's `reconcile_done_issues` does read it: with no
  merged PR on `agent/issue-N` it strips `agent-done` and adds `needs-human-review`, saying
  "NO merged PR exists". So a later step acts, but on a false reading (a recorded completion
  that never landed). The agent's finding is not part of that decision.
- **Specify-only runs.** An empty diff is already refused earlier by `specify_scope_stray`,
  with a comment saying the diff "left the spec corpus". That text is wrong for no change.

## Functional Requirements

- **FR-1 (measure before publishing).** After a successful, non-escalated agent exit, and
  before any push, PR call or reviewer run, dispatch counts the commits on the issue branch
  that are not on the base (`origin/main`, the base the other publish guards use). It reads
  through the pinned worktree git access those guards use.
- **FR-2 (unreadable fails closed).** A count counts only if the command succeeded and printed
  a non-negative integer. Anything else (error, empty, non-numeric) is a dispatch failure:
  nothing is published, the cause is printed, the issue is held with `needs-human-review`, the
  exit status is non-zero. It is never read as zero.
- **FR-3 (dirty is not "no change").** Zero commits with uncommitted changes to tracked files,
  or untracked files that are not ignored, is unpublished work, not "no change": it takes the
  FR-2 failure path, names the paths and keeps the worktree. A failed status read does the
  same. The ignored `.agent-summary.md` and `.review-signals.json` do not count.
- **FR-4 (zero is its own outcome).** Zero commits and a clean worktree is "no change": no
  push, no PR lookup or create, no reviewer run, no auto-merge gate, no PR shepherding.
  `PR_STRANDED` is not set and no `ai-review:*` label or warning is produced.
- **FR-5 (commits ahead unchanged).** One or more commits ahead follows today's path exactly,
  including the #4062 failure and the retries of #4062 and #4102. This holds when those commits
  came from an earlier attempt on a reused branch (#3452).
- **FR-6 (keep the account).** On "no change", one comment on the issue states that the run
  made no commit, that nothing was pushed, and that the claim is unverified, followed by the
  agent's summary. With no summary, the comment says so. The summary passes the same egress
  scan, agent-text fence and closing-keyword rewrite as any published agent text. An egress hit
  quarantines as today.
- **FR-7 (state).** The issue loses `agent-running` and `agent-ready` and gains
  `agent-no-change`. It is not closed and does not get `agent-done` or
  `awaiting-spec-signoff` from this run. `agent-no-change` countermands dispatch, is cleared by
  `approve-issue.sh` and by re-triage like the other run records, and is paired with whatever
  Decision 2 picks as the step that acts. An `awaiting-spec-signoff` label already present is
  left alone.
- **FR-8 (no silent write).** The FR-6 comment and FR-7 labels are written through the retried,
  loud path used for hold labels (#4169), with the local held marker as second witness. If
  either still fails, the run exits non-zero and says which write failed.
- **FR-9 (drain accounting).** A recorded "no change" run is not a failure. To a caller that
  asked, it answers "started" (76): it used a queue slot and counts as work run. The log and
  the dispatch's last line name the outcome "no change", so it cannot be mistaken for a build.
- **FR-10 (specify-only).** FR-1 to FR-9 apply to specify-only runs, and are evaluated before
  the specify scope guard. A non-empty out-of-scope diff is refused as today.

## Acceptance Criteria

Each runs offline against stubbed `gh` and a fixture repository. Each new test must be shown
failing without the change.

- **AC-1 (zero ahead).** Clean branch with no commit ahead: no push, no `gh pr create`, no
  reviewer call; comment carries the summary; labels are as FR-7; issue open; exit is not a
  failure (FR-1, FR-4, FR-6, FR-7, FR-9).
- **AC-2 (ahead, create fails).** One commit ahead and `gh pr create` refused: the #4062
  message and exit 1, as today (FR-5).
- **AC-3 (unreadable count).** The count command fails, and separately prints empty and
  non-numeric text: failure, nothing published, issue held (FR-2).
- **AC-4 (dirty).** Zero commits with a modified tracked file, and with a new unignored file:
  failure naming the path, worktree kept (FR-3). With only the two ignored report files:
  "no change".
- **AC-5 (reused branch).** A branch carrying an earlier attempt's commit, with no new commit
  this run, is published as today (FR-5).
- **AC-6 (egress).** A secret marker in the summary of a no-change run is not posted and the
  issue is quarantined (FR-6).
- **AC-7 (write failure).** A failing label write or comment gives a non-zero exit naming it
  (FR-8).
- **AC-8 (drain).** A cycle whose only dispatch is "no change" does not report `CYCLE FAILED`,
  and the next cycle neither re-dispatches the issue nor reconciles it as a false `agent-done`
  (FR-7, FR-9).
- **AC-9 (specify-only).** A specify-only run with an empty diff ends as "no change", not as a
  scope violation (FR-10).
- **AC-10 (no close).** No path in this spec closes an issue on the agent's text alone (FR-7).

## Invariants (must not break)

- Constitution 1 (offline core): changes stay in `scripts/`; nothing in `packages/` gains a
  network call.
- Constitution 2 (no silent gate): FR-2, FR-3, FR-8. The #4062 failure stays for branches that
  have commits.
- Constitution 3 (blast radius): nothing here ships to adopters.
- Egress scan (#358): no agent text is published unscanned, on this path too.
- Exit-status contract (#2641): the drain reads status only, never agent output.
- A specify-only PR never closes its build issue (#3348).
- Nothing is deleted: no branch, worktree or commit.

## Out of scope

- Escalated, crashed and quota-paused runs.
- Skipping an issue before the agent runs (SPEC-484).
- Settling #562 and #3563 by hand. #3563 is not fixed and must not be closed as such.
- A reused branch whose old commits are already merged under another hash.

## Decisions needed (Clarify)

1. **How this relates to SPEC-421.** SPEC-421 (status `specifying`, Clarify picks recorded)
   covers the same event. It does not address the push, the review run or the false failure.
   Its FR-1, FR-6, FR-7 and FR-8 overlap FR-1/FR-3, FR-7, FR-8 and FR-10 here, and its FR-8 keeps
   `awaiting-spec-signoff` on a specify-only run where FR-7 here does not add it. Its FR-4 closes an
   issue when the agent names a commit or merged PR that resolves. #4203 asks for no close on
   the agent's word, and a reference that resolves does not show it covers the issue: #3563
   named a workaround already on main (#3571) while saying the issue was not fixed.
   - (a) **This spec owns detection, publish suppression, accounting and the held state;
     SPEC-421 is amended to build on that outcome and keeps only closing and dependents
     (rec).** Cost: two specs to approve in order, and SPEC-421 needs an edit before approval.
   - (b) Fold FR-1 to FR-10 into SPEC-421 and retire this spec. One read, but it reopens a
     spec whose picks are already recorded.
   - (c) Approve both as written. Not workable: they disagree on labels and on closing.
2. **What step acts on `agent-no-change`?**
   - (a) **Add `needs-human-review` too; a human confirms and closes or re-readies (rec).**
     The error this gate catches is closing an issue that is not fixed. Cost: one founder read
     per no-change run, against tenet 1, and the issue waits if nobody looks.
   - (b) The drain runs an independent read-only check that executes the cited tests; only a
     confirmed result closes, anything else goes to a human. Removes most reads. Cost: a new
     verdict contract, a model run per case, and a wrong confirmation hides real work. It
     would need its own requirements before Plan.
   - (c) `agent-no-change` alone, no named actor. Not recommended: it repeats the defect.
3. **Label name.**
   - (a) **A new `agent-no-change` label (rec).** Queryable, and distinct from a real
     completion. Cost: one more label in the countermand and clear lists, to be kept aligned.
   - (b) `needs-human-review` plus the comment only. Cost: no-change runs cannot be counted or
     filtered, so the case for automating (2b) cannot be measured.

## Follow-ups (tracked)

- Closing on confirmed "already fixed", and unblocking dependents: SPEC-421 (#4093).
- The independent check of Decision 2b: not filed. It changes nothing unless Decision 2 picks it,
  and then it is part of this spec.
