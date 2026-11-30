---
id: SPEC-384
type: tasks
# tier lives on requirements.md, the single tier-carrying approvable. A tier on a sibling
# document is read by spec-gate.py as a second, unapproved spec. (SPEC-384 is T3.)
# status and phases mirror requirements.md. This file has no approval record of its own:
# only requirements.md carries one, so these two fields describe and never seal.
status: planning
product: minspec
epic: EPIC-009  # Team Readiness - worktree reclaim built on the SPEC-044 claim/lease
relates_to: ["#3909", "#3452", "#4167", "#4169", "#4170", DR-066, SPEC-044]
phases:
  specify: done
  clarify: done
  plan: in-progress
  tasks: pending
  implement: pending
---

# SPEC-384 - Tasks

The order below is the build order. The plan is [design.md](design.md); the contract is
[requirements.md](requirements.md), which no task edits.

Section 1 (holder check and reuse) maps to open PR #4167, read at head `4d964fe9`. Its
boxes stay unticked because that code is not on main. Section 2 (safety and requirement
gaps) must land before #4167 or with it, because #4167 adds the reuse step that those tasks
make safe. Section 3 (overlap and blocked work) has its own prerequisites.

Shared rules for every task:

- Each task is one agent run. In sections 2 and 3, write the test first and see it fail on
  the code the task starts from. Where a case already passes, say so and don't claim it
  failed first.
- Use throwaway repositories and stubs. Never use the live drain, a real issue or a real
  agent worktree.
- Never reset, stash, clean, force-remove, or delete a branch, lock file or holder folder.
  An unreadable signal defers or stops the run; it never becomes `none`, `prune` or `reuse`.
- No `|| true` on the holder check. Run git on a reused tree only through
  `agent_worktree_git`, after the pin has been checked.
- `scripts/**` is machinery, so its review and merge gates apply.
- Before calling a task done, run its named tests with `npx vitest run <files>`, then
  `npm run validate`, `npm run lint` and `npm run check:swallowed-gate`. Typecheck each
  touched test file directly, because tests sit outside every tsconfig include.

Test files named without a path are in `packages/minspec/tests/`.

## 1 - Holder check and reuse (open PR #4167)

- [ ] **1.1 Holder plan library** (FR-1, FR-3, FR-5; AC-5, AC-7; D1 to D3).
  *Files:* `scripts/lib/issue-branch.sh`, `dispatch-worktree-holder.test.ts`,
  `agent-launch-sites.test.ts`. *Prerequisites:* none. *Test:* the holder-state cases in
  `dispatch-worktree-holder.test.ts` and the worktree-list case in
  `agent-launch-sites.test.ts`. *Left for later:* 2.1 and 2.4 to 2.6. Also cite the
  2026-11-27 comment on #3909 for the incident in the test header, and drop any count that
  it does not support.
- [ ] **1.2 Set aside the previous run's dispatcher files** (FR-3; AC-3).
  *Files:* `scripts/lib/issue-branch.sh`, `dispatch-worktree-holder.test.ts`.
  *Prerequisites:* 1.1. *Test:* the `issue_branch_set_aside_artifacts` cases.
- [ ] **1.3 Wire the check in after the claim and before `DISPATCH_CLAIMED=1`** (FR-3 to
  FR-5; AC-3, AC-4, AC-6). *Files:* `scripts/dispatch-issue.sh`,
  `dispatch-worktree-holder.test.ts`, `dispatch-outcome-status.test.ts`.
  *Prerequisites:* 1.1, 1.2. *Test:* the wiring cases, and the deferred-holder case that
  answers "refused" and gives the claim back. *Left for later:* 2.2 to 2.4 and 2.7 to 2.9.
- [ ] **1.4 Mark held worktrees and never reuse them** (supports FR-3; the marker is not a
  SPEC-384 requirement). *Files:* `scripts/lib/issue-branch.sh`,
  `scripts/dispatch-issue.sh`, `dispatch-worktree-holder.test.ts`. *Prerequisites:* 1.1,
  1.3. *Test:* the marker and three-hold-function cases. Task 3.1 settles the overlap with
  #4170 (hold-label retries).

## 2 - Safety and requirement gaps (before #4167 or with it)

- [ ] **2.1 List worktrees through `launcher_git`** (FR-1; offline and no-silent-gate
  invariants). *Files:* `scripts/lib/issue-branch.sh`, `dispatch-worktree-holder.test.ts`,
  `agent-launch-sites.test.ts`. *Prerequisites:* 1.1. *Test:* a `launcher_git` stub
  receives the listing call, and its failure returns an error with no plan. The
  launch-site check still allows no git command inside the holder.
- [ ] **2.2 Print one outcome line through one helper** (FR-5, FR-7).
  *Files:* `scripts/lib/issue-branch.sh`, `scripts/dispatch-issue.sh`,
  `dispatch-worktree-holder.test.ts`, `dispatch-outcome-status.test.ts`.
  *Prerequisites:* 1.3, 2.1. The plan returns the outcome word from design.md, *Holder
  states*. *Test:* each of the four outcomes prints one line with the issue, path and
  outcome. Only `unknown-deferred` prints `WARNING:` on stderr. A failed action never
  prints `pruned` or `recovered`.
- [ ] **2.3 Fast-forward a reused tree safely, before `DISPATCH_CLAIMED=1`** (FR-3, FR-4,
  FR-6; AC-3, AC-7). *Files:* `scripts/dispatch-issue.sh`,
  `dispatch-worktree-holder.test.ts`. *Prerequisites:* 1.2, 1.3, 2.2. Follow the four steps
  in design.md, *Reuse in place*, including both merge flags. *Test:* use real repositories
  with a dirty tracked overlap, an untracked overlap, an ignored overlap, and
  `merge.autoStash=true` over a dirty file. Each case takes the declined exit, leaves every
  byte and the branch tip unchanged, creates no stash, moves no dispatcher files and starts
  no agent. A plan mode other than `existing` also defers. A clean update succeeds and
  keeps dirty files it does not touch.
- [ ] **2.4 Tell "folder gone" from "cannot tell", and remove nothing yet** (FR-2, FR-5;
  AC-5). *Files:* `scripts/lib/issue-branch.sh`, `scripts/dispatch-issue.sh`,
  `dispatch-worktree-holder.test.ts`. *Prerequisites:* 2.2. Use the absence proof in
  decision P5. Until 3.2 lands, the `prune` arm logs `deferred`, says the removal method is
  unsettled, and runs neither `worktree prune` nor `worktree remove`. *Test:* an
  unsearchable parent (not run as root), a missing base with a searchable ancestor, a
  deleted folder, a dangling symlink, and a present folder with no `.git` file. Only the
  missing base and the deleted folder plan `prune`, and every registration survives. This
  task does not meet AC-2.
- [ ] **2.5 Detect rebase and bisect holders** (FR-5, FR-6; AC-7).
  *Files:* `scripts/lib/issue-branch.sh`, `dispatch-worktree-holder.test.ts`.
  *Prerequisites:* 2.1, 2.2. Read git's state files as text from the common git directory
  and its `worktrees/*/` records, including the primary checkout's. Never run git in the
  holder. *Test:* make a real rebase and a real bisect, and confirm that git refuses the
  add. Do the same for `rebase-apply` and `rebase --update-refs`; add detection for each
  one git refuses, and record the result for any it does not. Every detected case defers
  with its state unchanged. An unreadable state file stops the run with an error, and an
  operation on another branch still plans `none`.
- [ ] **2.6 Check the sid, the real path and `index.lock`** (FR-3, FR-5; blast-radius
  invariant, D3). *Files:* `scripts/lib/issue-branch.sh`,
  `dispatch-worktree-holder.test.ts`. *Prerequisites:* 2.2, 2.4. *Test:* `issue-7-foo`, an
  override sid, a holder that is a symlink to a folder outside the base, and a present
  `index.lock` each give `unknown-deferred` and change nothing. A valid holder still plans
  `reuse`, including when the base itself is a symlink and when the valid path is this
  session's own (P8).
- [ ] **2.7 Say whether a lost claim was live or unreadable, and name the holder** (FR-4,
  FR-5, FR-7; AC-4, AC-5). *Files:* `scripts/lib/issue-lease.sh`,
  `scripts/dispatch-issue.sh`, `issue-lease-acquire-outcome.test.ts` (new),
  `dispatch-outcome-status.test.ts`. *Prerequisites:* 2.2. `lease_acquire` records the
  reason in the caller's shell, and its return codes stay the same. Only a complete read
  that names another live winner is "live"; a failed post, failed read or unparseable claim
  is "unreadable". The holder lookup only reports. *Test:* stub `gh` for each case. With a
  holder, every case takes the declined exit with the right outcome and path, and only an
  unreadable one warns. None reaches `prune`, `reuse` or `worktree add`. With no holder,
  the live-claim message stays as it is today, and an unreadable read is not called a live
  claim. A failed lookup warns and still declines. The drain's outcome reader still counts
  status 75 as declined, not failed. Add no new network read.
- [ ] **2.8 Explain a failed `worktree add`** (FR-6; AC-6, AC-7).
  *Files:* `scripts/dispatch-issue.sh`, `dispatch-worktree-holder.test.ts`.
  *Prerequisites:* 2.2, 2.5. Cover the `new`, `existing` and `track` adds. *Test:* make
  each add fail. The exit code stays git's, and the message gives the branch, the earlier
  classification, and the fresh holder path, `none found` or `unreadable`. No retry or
  removal runs, and successful adds run the same commands as today.
- [ ] **2.9 Test the dispatcher's real creation step** (FR-1, FR-3 to FR-7; AC-1, AC-3 to
  AC-7). *Files:* `dispatch-worktree-create.test.ts` (new).
  *Prerequisites:* 1.4, 2.1 to 2.8. Run the holder and creation blocks taken from
  `scripts/dispatch-issue.sh` against real repositories, with the claim stubbed and no
  agent. *Test:* on base `81da2c65`, a sibling holder gives rc 128 and the exact git
  message. On the new code, a dead owner's dirty folder is reused with every byte kept; a
  live claim and an unreadable one both decline without an add; and `new`, `existing` and
  `track` run the same commands as base when there is no holder. No case deletes or resets
  the branch. Record the base run in the PR, since CI may not have that commit. AC-2
  belongs to 3.2.

## 3 - Overlap with #4170 and blocked work

- [ ] **3.1 Keep one `minspec-held` writer** (supports FR-3; no-silent-gate invariant).
  *Files:* `scripts/lib/issue-branch.sh`, `scripts/dispatch-issue.sh`,
  `dispatch-held-marker.test.ts` (from #4170), `dispatch-worktree-holder.test.ts`.
  *Prerequisites:* 1.4, and #4170's code on main or in the same branch. If #4170 lands
  first, do this in #4167 before it merges. If #4167 lands first, do this in #4170 before
  it merges. Keep `issue_branch_mark_held`, called from #4170's `hold_issue_labels`, and
  remove `mark_worktree_held` and #4167's three direct calls. Keep #4170's label retries,
  ready check and `--clear-held` release. *Test:* each of the three hold functions writes
  the marker once, before its first label try. Failed labels still leave the marker and
  print an error; a failed marker write warns and the labels are still tried. The holder
  plan and the ready check both refuse a marked worktree, and `--clear-held` still clears
  the marker.
- [ ] **3.2 BLOCKED: drop the registration of a missing folder** (FR-2, FR-7; AC-2, AC-7).
  *Files:* `scripts/dispatch-issue.sh`, `dispatch-worktree-create.test.ts`.
  *Prerequisites:* 2.4, 2.9, the FOUNDER item in design.md answered, its spec wording
  approved in a separate PR, and the mount question in design.md, *Risks*, settled. Build
  only the approved method. *Test:* a deleted holder folder gives one `pruned` line, a new
  worktree and rc 0, with the branch tip unchanged. A failed removal is a visible error and
  never prints `pruned`. With an unrelated missing detached worktree that has its own
  commit, the result matches the approved scope; stop and report if that method would drop
  the registration or make the commit unreachable.

## Requirement coverage

| Requirement | Tasks |
|---|---|
| FR-1 detect | 1.1, 2.1, 2.9 |
| FR-2 folder gone | 2.4, 3.2 (blocked) |
| FR-3 recover, never discard | 1.1 to 1.4, 2.3, 2.6, 2.9, 3.1 |
| FR-4 owner alive | 1.3, 2.3, 2.7, 2.9 |
| FR-5 unknown liveness | 1.1, 1.3, 2.2, 2.4 to 2.7, 2.9 |
| FR-6 one failure class | 2.3, 2.5, 2.8, 2.9 |
| FR-7 evidence | 2.2, 2.7, 2.9, 3.2 (blocked) |
| AC-1 | 2.9 |
| AC-2 | 3.2 (blocked) |
| AC-3 | 1.2, 1.3, 2.3, 2.9 |
| AC-4 | 1.3, 2.7, 2.9 |
| AC-5 | 1.1, 2.4, 2.7, 2.9 |
| AC-6 | 1.3, 2.8, 2.9 |
| AC-7 | 1.1, 2.3, 2.5, 2.8, 2.9, 3.2 (blocked) |
