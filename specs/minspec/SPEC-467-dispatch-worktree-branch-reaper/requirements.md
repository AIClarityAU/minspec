---
id: SPEC-467
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-007  # Agent Execute
aspects: [dispatch, worktree, branch-lifecycle, reaper, tier-0]
relates_to: ["#1199", "#912", "#3452", SPEC-073, SPEC-273]
phases:
  specify: in-progress
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# SPEC-467: Dispatch cleans up its worktrees and branches; a reaper for the backlog

> **SPECIFICATION ONLY.** Nothing is built by the dispatch that produced this. A human reads
> it, answers the questions under [Decisions needed (Clarify)](#decisions-needed-clarify),
> and approves it through the normal spec-approval gate before any code changes. Requirements
> are written under each question's recommended option.

Materializes **#1199** (*crashed dispatches leak agent worktrees and branches without bound*).

## Problem

`scripts/dispatch-issue.sh` creates `agent/issue-N` and a worktree under
`/tmp/minspec-agent/` per dispatch (`dispatch-issue.sh:1482-1520`). Nothing removes either
when the agent crashes or exits with no commit. Measured on the primary checkout (figures from
the issue, not re-measured here): 176 local `agent/issue-*` branches, 141 at `origin/main`
with zero commits, ~30 carrying 1-2 never-pushed commits, 25 worktrees (623 MB) of which 23
were empty. Consequences: unbounded disk on a path a container recreate wipes (taking the
unpushed commits with it, silently); an unusable `git branch` (goal G-8, hide git);
`checkout_occupied` / `sync_shared_checkouts` enumerate every worktree each cycle.

Existing behaviour this builds on (read, not assumed): `scripts/lib/issue-branch.sh` (#3452)
already **reuses** an empty branch and **continues** from a branch with work, and never
deletes anything. The only existing removals are the pre-create `worktree remove --force` of
the same issue's stale path (`dispatch-issue.sh:1486`) and the drain run-dir removal
(`drain-inbox.sh:1059`). The single exit trap `_dispatch_on_exit` (`dispatch-issue.sh:146-180`)
releases the lease only. So nothing reaps either artefact today.

## Priority rule and terms

**Priority rule.** Never deleting the only copy of work outranks every other requirement here,
including cleanup completeness, offline use and idempotence. Anything that cannot be read or
proven means: keep the item and report why.

- **T** - the commit the local `refs/heads/agent/issue-N` points at now. Not the result of
  `issue_branch_tip`, which can name origin's copy instead.
- **Contained** - T is equal to, or an ancestor of, a commit obtained from the remote during
  this run. A remote-tracking ref left by an earlier fetch proves nothing. A ref counts as
  absent on the remote only when a successful remote listing shows it absent.
- **Matching pull request** - one whose head branch is `agent/issue-N` in this same repository
  (not a fork). Its head commit is read from the remote. The list covers every state and must
  be read in full; a truncated list is unreadable.
- **Stated reason** - a comment by a trusted author (the trust rule the dispatch scripts
  already use for comments) saying the pull request is superseded, a duplicate or abandoned.
  D5 decides how it is recognised. No such comment means no stated reason.
- **In use** - any of: another process holds the FR7 lock for N; a live claim on N belongs to
  another session; a process other than the cleanup itself is running in the worktree. A
  worktree merely existing is not "in use".
- **Attached** - the branch is checked out in (or being rebased or bisected by) any registered
  worktree, anywhere, including one whose directory is missing.
- **Clean worktree** - no staged, modified or untracked files; no merge, rebase, cherry-pick,
  revert or bisect in progress; and no ignored files except rebuildable output
  (`node_modules`, `out`, `dist`, `coverage`). Ignored files count because `git worktree remove`
  deletes them without `--force`. The ignored sidecars `.agent-summary.md` and
  `.review-signals.json` also make it not clean, with one exception: the dispatch that owns the
  worktree has confirmed in this run that it posted their content to GitHub. If git cannot
  report this state, the worktree is not clean.

## Functional requirements

- **FR1 - Exit cleanup, no-commit case.** When a dispatch ends after creating or attaching its
  worktree (any trappable exit, including the signal path `_dispatch_on_exit` already
  handles), it applies FR6 and then FR5 to its own issue only. It deletes the branch only for
  class `in-main`. Cleanup runs before the claim and the FR7 lock are released. The evidence
  reads have a time limit, and hitting it counts as unreadable. A run that stands down before
  that point cleans nothing. An exit that cannot be trapped (SIGKILL, container stop) is left
  to the reaper.
- **FR2 - Exit cleanup, crashed-with-commits case.** When the branch carries commits and no
  PR was opened, the local branch is always kept. The worktree is removed only when all of
  these hold: it meets every FR6 step 1 condition except containment in `main`; FR4's push
  succeeded; and a fresh remote read shows T is contained in `origin/agent/issue-N`. If the
  push or that read fails, or FR4 skips the push, both the worktree and the branch stay, with
  a visible warning naming them. If only PR creation fails, the branch still stays, as `published-unmerged`,
  with a warning.
- **FR3 - Unclean worktree is never removed.** A worktree that is not clean stays, together
  with its branch, with a visible warning. No cleanup path uses `--force` or deletes the
  directory itself. (Crashed agents write partials.) This includes the removal before worktree
  creation (`dispatch-issue.sh:1486`), which uses `--force` today. It may remove the old
  worktree only when that worktree is clean, has `agent/issue-N` checked out and is not in
  use, and it always keeps the branch. Otherwise the dispatch stops visibly and leaves it in
  place.
- **FR4 - Orphaned-commit preservation.** Per decision D1, the dispatcher pushes commits on
  `agent/issue-N` (never a force-push) and surfaces them as a draft PR so review judges them,
  instead of leaving them in an invisible local ref. It skips this when FR5 would class the
  branch `open-pr`, `in-main`, `merged-pr` or `closed-pr-reason`, so finished or abandoned
  work is not reopened. Push and PR creation are separate steps with separately reported
  results. Success of the push alone never makes the branch deletable.
- **FR5 - Reaper for the backlog.** A new command (one script, dry-run by default, `--apply`
  to act) gives every local `agent/issue-*` branch exactly one class. Classes are tested in
  this order, and **the first match wins**:

  | # | Class | Test | Action |
  |---|---|---|---|
  | 1 | `in-use` | in use, as defined above | keep |
  | 2 | `attached` | still attached after the worktree step (FR6) | keep |
  | 3 | `unverified` | the lock, process, claim, remote or pull request state cannot be read in full, or the branch name does not give an issue number | keep |
  | 4 | `open-pr` | a matching pull request is open | keep |
  | 5 | `in-main` | T is contained in `main` (zero commits beyond it) | **delete** |
  | 6 | `merged-pr` | T is contained in the head of a matching pull request merged into `main` | **delete** |
  | 7 | `closed-pr-reason` | T is contained in the head of a matching pull request that was closed unmerged with a stated reason | **delete** |
  | 8 | `published-unmerged` | T is contained in `origin/agent/issue-N` or in the head of any other matching pull request (for example, pushed with no PR, or closed with no stated reason) | keep |
  | 9 | `local-only` | everything else, including commits added locally after a push, merge or close | keep |

  A held lock, a running process or an attached worktree is found locally, so a branch kept
  for one of those needs no network read. A live claim needs one.
  Classes 4-9 require every read in class 3 to have succeeded. Containment is tested for the
  same pull request that supplies the merge or the stated reason. Deletion is an atomic
  compare-and-delete: it fails if the branch no longer points at the proven T (for example,
  `git update-ref -d <ref> <T>`). That command does not check for worktrees, so attachment is
  re-checked immediately before it. The reaper never pushes or opens a PR; FR4 is dispatcher
  work. Output is a table: branch, class, T, commit count, age, reason, action taken.
- **FR6 - Stale worktrees, always before branches.** Each run has two steps in this order:
  1. **Worktrees.** Remove a registered worktree only when all of these hold: it is under the
     dispatch base directory; it has `agent/issue-N` checked out, for the N in its directory
     name; it is not locked by `git worktree lock`; its directory is present; it is clean; it
     is not in use; and T is contained in `main`. Every other worktree under the base
     directory is kept and reported (detached HEAD, with commits, not clean, locked, name
     mismatch, missing directory or unreadable). Nothing outside the base directory is
     touched. There is no repository-wide `git worktree prune`: it would also drop records
     outside the base directory. D6 covers missing directories.
  2. **Branches.** Re-read the worktree list, then classify and act per FR5.

  A branch whose stale worktree was removed in step 1 is therefore deleted in the same run.
  A dry run changes nothing and shows the result both steps would produce together.
- **FR7 - Safety against live work.** Each worktree removal or branch deletion happens inside
  one per-issue critical section:
  1. Take the per-issue lock without waiting. If another process holds it, the item is in use.
     Dispatch and cleanup must use **one lock path per repository**, the same from every
     checkout. Today's path is relative to the checkout running the script
     (`issue-lease.sh:30,203-210`), so the drain's run directory and the primary checkout do
     not exclude each other. The lock must be held even when `MINSPEC_CLAIM_OFF=1` (D4).
  2. While holding the lock, and immediately before **each** removal or deletion, re-check
     every condition that allowed it. For the claim check, a dispatcher that holds a claim must
     still hold it (`lease_verify_holds`). The reaper, or a dispatcher run with
     `MINSPEC_CLAIM_OFF=1`, must find no live claim (`reclaim?`). Both are GitHub reads, and
     the local lock does not replace them. For the process check, look for any process of the
     same user whose working directory or open files are in the worktree.
  3. If any check fails or cannot be completed, keep the item and report it.
     `reclaim?` returns the same code for a live claim and for a failed read
     (`issue-lease.sh:631-637`). Both keep the item, but the report must say which one it was.
- **FR8 - Visible, never silent.** Every deletion and every keep is logged with branch, T,
  class and reason; worktree entries also give the path and HEAD. Each deletion also logs the
  remote ref or pull request that proved containment. A keep by rule (classes 1, 2, 4, 8 and 9, or
  a worktree FR6 does not allow) is a normal result. A failed step or any unreadable evidence
  makes the reaper exit non-zero after it finishes the remaining items. A branch name that gives
  no issue number is reported but does not change the exit status. The drain reports that
  and continues its cycle. The dispatcher logs its own failures without changing its exit
  status. Nothing is hidden by `|| true` (constitution invariant 2). Deleting a branch also
  deletes its reflog, so recovery uses the logged T and proof: `git branch <name> <T>` while
  the commit is still in the local repository, otherwise fetch the logged ref first.
- **FR9 - Offline means keep.** Offline, the reaper still runs and reports what it can decide
  locally. Every item that needs remote evidence is kept: branches as `unverified`, worktrees
  with the unreadable evidence named. **Nothing is deleted offline, not even a zero-commit
  branch or an empty worktree**: the live-claim check is a GitHub read, and FR7 gives it
  priority over offline cleanup. Network reads and FR4's push and PR creation run only in the
  credentialed parent scripts, which already use this GitHub repository. They never run in
  the agent (agents hold no credentials) or in the MinSpec extension (invariant 1).
- **FR10 - Scheduling.** Per decision D2, the reaper runs from the drain loop once per cycle
  and is also invocable by hand.

## Acceptance criteria

- AC1: with all evidence readable, a dispatch that has no commits, a clean worktree and no
  open PR leaves no worktree and no local `agent/issue-N` branch. If its claim cannot be read
  or is no longer its own, both stay, with a warning. Either way the dispatch's exit status is
  the same as without cleanup (FR1, FR7, FR8).
- AC2: a dispatch that crashes after committing, with push failing, leaves worktree and
  branch intact plus a warning naming both. If the push succeeds but PR creation fails, the
  branch stays with a warning, and the reaper classes it `published-unmerged` once it is no
  longer in use or attached (FR2, FR4, FR5).
- AC3: each of these worktrees survives every cleanup path, including the one before worktree
  creation: one with an untracked file, one with an ignored file outside the rebuildable list,
  one with an unposted sidecar, and one with a rebase in progress (FR3).
- AC4: in this fixture all evidence is readable, and nothing is in use, attached or covered by
  a pull request unless the row says so. `--apply` deletes exactly the six branches marked
  delete, removes only row c's worktree, and reports every row with the class shown (FR5-FR7):

  | Row | Branch state | Class | Branch |
  |---|---|---|---|
  | a | 3 branches with zero commits | `in-main` | delete (3) |
  | b | 1 unpushed commit | `local-only` | keep |
  | c | zero commits, clean worktree under the base directory | `in-main` | delete (1) |
  | d | zero commits, worktree with an untracked file | `attached` | keep |
  | e | zero commits, live claim held by another session | `in-use` | keep |
  | f | squash-merged PR whose head contains T | `merged-pr` | delete (1) |
  | g | as f, plus one later local commit | `local-only` | keep |
  | h | closed PR with a stated reason, whose head contains T | `closed-pr-reason` | delete (1) |
  | i | as h, plus one later local commit | `local-only` | keep |
  | j | closed PR with no stated reason, whose head contains T | `published-unmerged` | keep |
  | k | pushed, no PR | `published-unmerged` | keep |
  | l | pushed, open PR | `open-pr` | keep |
  | m | an older merged PR contains T, and a newer PR is open | `open-pr` | keep |

- AC5: dry-run (default) changes no branch, worktree record or directory. On the AC4 fixture
  it shows the same classes and planned actions as `--apply` (FR5, FR6).
- AC6: on the AC4 fixture, including row c, a second `--apply` run with no outside change
  deletes no branch and removes no worktree (FR6).
- AC7: with the network unplugged, the reaper completes its report, `--apply` deletes and
  removes nothing, the zero-commit branches and the row c worktree are kept with the
  unreadable evidence named, and it exits non-zero (FR8, FR9).
- AC8: failing only one read at a time (claim, remote refs, pull request list, pull request
  head or closing reason) keeps every item whose decision needs it, names the failed read
  and exits non-zero. A truncated pull request list is treated as a failed read. A
  remote-tracking ref left by an earlier fetch never counts as proof (FR5, FR8).
- AC9: a fork's pull request with the same branch name never allows deletion. Nor does an
  untrusted author's comment count as a stated reason (FR5).
- AC10: if a branch moves after its proof but before deletion, the deletion fails, the branch
  keeps its new commit, and the reaper reports it and exits non-zero (FR5, FR8).
- AC11: while a dispatch started from another checkout of the same repository is running, the
  reaper keeps its branch and its clean, zero-commit worktree. This holds with and without
  `MINSPEC_CLAIM_OFF=1`, and also when the claim has passed its maximum age (FR7, D4).
- AC12: registered worktrees outside the base directory, including one whose directory is
  missing, keep their records after `--apply` (FR6).

## Invariants this must not break

- Never delete the only copy of work (INV-A; the core promise and the priority rule).
  Every branch deletion proves T is contained in `main`, a merged pull request, or a closed
  pull request with a stated reason. Every worktree removal requires a clean worktree.
- Never touch another live session's worktree, branch or lease (INV-B; cf. #3452 and the R7
  corruption note at `dispatch-issue.sh:1478-1481`). If that cannot be checked, treat it as
  live.
- Cleanup failures are visible, not swallowed (constitution invariant 2).
- Offline use stays safe: the report works, nothing is deleted, and the extension gains no
  network call (invariant 1).
- Scope: only `agent/issue-*` branches and worktrees under the dispatch base directory;
  nothing outside, and nothing in a repo without `.minspec/` (invariant 3).
- Does not change #3452's reuse/continue semantics. After cleanup, `issue-branch.sh` either
  sees the branch as absent or, when a remote-tracking copy exists, continues from that copy
  (`track`). Both are existing paths.

## Out of scope

Fixing why dispatches crash (#912). Remote `origin/agent/*` branch pruning. Reaping
non-`agent/issue-*` branches. Removing stale worktrees whose branch has commits beyond `main`,
except in FR2 (they are reported). Commits found only in a reflog because they were dropped by
a reset, amend or rebase: the branch no longer carries them.

## Decisions needed (Clarify)

Every decision below has a recorded selection: answered, not ratified. An agent copied the
`(rec)` option and no human chose it; approving this spec ratifies it. The priority
rule is not one of the options.

**D1 - What becomes of an orphaned unpushed agent commit?**
- (a) **(rec)** Dispatcher pushes it and opens a **draft** PR labelled so review judges it.
  Cost: a crashed, possibly half-finished attempt becomes a PR that spends review tokens, and
  a bad one still needs closing; mitigated by draft state and one PR per issue.
- (b) Push the branch only, no PR. Cost: still invisible to anyone not listing remote
  branches, so the work-loss problem returns in a smaller form.
- (c) Leave local, report only. Cost: lost on container recreate, which is the reported harm.
- (d) Save a patch file under a durable path. Cost: a new artefact kind to curate.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**D2 - When does the reaper run?**
- (a) **(rec)** Once per drain cycle plus on demand. Cost: a deletion step on the hot path of
  the drain, so a reaper bug has a wide blast radius (mitigated by FR7/FR8), plus GitHub
  reads every cycle for each branch that local checks do not already keep.
- (b) On demand only. Cost: the backlog regrows unless someone remembers (a prose-only rule).
- (c) At the start of each dispatch. Cost: slows every dispatch.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**D3 - Is a never-used zero-commit branch deleted under a standing rule?** The issue notes
branch-lifecycle rules cover merged/closed branches only.
- (a) **(rec)** Yes, explicit rule: `agent/issue-*` branches in class `in-main` are deleted.
  Cost: the local branch name and its reflog are lost; the next dispatch recreates the branch
  from `origin/main`, or continues from origin's copy if there is one.
- (b) Keep them. Cost: the reported clutter.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**D4 - How is a dispatch run with `MINSPEC_CLAIM_OFF=1` protected?** Normal dispatch has
no gap between creating the branch and taking the lease: it takes the lock and then the claim
(`dispatch-issue.sh:1437-1449`) before any `worktree add` (`1512-1520`). The gap is
`MINSPEC_CLAIM_OFF=1`, which skips both (`1428`) and also leaves the build without a deadline
(`1474-1476`). While its agent is still reading, its worktree is clean and has zero commits,
so it looks stale. Only the process check would protect it, and that cannot see processes in
another container.
- (a) **(rec)** Always take FR7's shared local lock; `MINSPEC_CLAIM_OFF=1` turns off only the
  GitHub claim and its checks. No age floor. Cost: the switch no longer fully restores the
  behaviour from before SPEC-044 (work-item claims), and a stuck process holding the lock
  blocks that issue even with the switch on. FR7 and AC11 assume this option.
- (b) Leave the switch as it is and add an age floor (e.g. 1 hour) on top of the process
  check. Cost: one more tunable, and no floor is proof because such a run has no deadline.
  FR7 and AC11 would have to be weakened, which conflicts with INV-B.
- (c) Have `MINSPEC_CLAIM_OFF=1` runs write a local marker that cleanup treats as in use.
  Cost: a crash leaves the marker behind, so its branch and worktree stay until someone
  clears it.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**D5 - How does cleanup recognise a closed pull request's stated reason?** Every option
also requires a trusted author and proof that T is contained.
- (a) **(rec)** A line in a comment that starts with `Closed-reason: superseded`,
  `Closed-reason: duplicate` or `Closed-reason: abandoned`. If the pull request was reopened,
  the comment must be newer than the last reopening. Cost: existing closed pull requests
  without that line keep their branches until a trusted author adds it.
- (b) Any of the three words anywhere in such a comment. Cost: "not abandoned" would count as
  a reason, so a branch that is on hold could be deleted locally.
- (c) Never delete for a closed, unmerged pull request (drop class 7). Cost: those branches
  stay until someone removes them by hand.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**D6 - What happens to a worktree record whose directory is missing?** This is the state
after a container recreate. The directory may also still exist where this process cannot see
it, such as on the host or in another container. Its branch stays `attached`.
- (a) **(rec)** Keep the record and branch, and report them; FR6 assumes this. Cost: after a
  container recreate, these records and branches stay until someone clears each record by
  hand or git's own expiry drops it; the next reaper run can then classify the branch.
- (b) Remove that one record when every FR6 check that does not need the directory passes.
  Cost: a directory that exists elsewhere loses its git record and staged changes, and
  nothing can prove it was clean. This conflicts with the priority rule.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

## Follow-ups (tracked)

None beyond the Clarify decisions above.
