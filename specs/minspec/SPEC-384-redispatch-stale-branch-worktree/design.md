---
id: SPEC-384
type: design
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

# SPEC-384 - Design: dispatch reclaims or defers when an old worktree holds the issue branch (Plan)

Plan for [requirements.md](requirements.md) (read, never edited by this Plan). Its approval
record on `origin/main` stores `specHash` `41c953e1...`, which equals the computed hash
(`npm run facts -- hash SPEC-384`). The three recorded Clarify selections stand: D1 (a)
reuse in place, D2 the SPEC-044 (work-item claim) lease is the one liveness witness, D3 a
holder outside `WORKTREE_BASE` is in flight. "Today" means `origin/main` `81da2c65`. The
task list is [tasks.md](tasks.md).

**State.** Not on main. Open PR #4167 (dispatch worktree holder), read at head `4d964fe9`,
holds code for part of this design. "What #4167 does not yet meet" lists the rest.

## Approach in one paragraph

After the claim is won and before `DISPATCH_CLAIMED=1`, `dispatch-issue.sh` calls
`issue_branch_holder_plan` in `scripts/lib/issue-branch.sh`. It lists the repository's
worktrees through `launcher_git` and answers `none`, `prune`, `reuse` or `defer`. `none`
leaves today's path unchanged. `reuse` makes the dead owner's folder this run's worktree,
with its commits and files in place. `defer` leaves through `exit_declined`, which can
still answer "refused before starting" at that point. `prune` (folder gone) is planned as a
targeted `git worktree remove <holder>` with no `--force`, never a repository-wide prune.
FR-2's wording is pending a separate spec-text PR (see *Folder gone* below); until then
that arm also defers and removes nothing. A failed listing stops the run and never reads as
`none`.

## Root cause: confirmed in a scratch repository

Run with git 2.43.0 in throwaway repositories under `/tmp`, never against the drain or a
real agent worktree.

- **Mechanism.** Git allows one checkout per branch. The setup was `agent/issue-7` checked
  out at `issue-7-sid-1-2`, with this session's path set to `issue-7-sid-3-4`. The
  worktree-creation block copied from main's `scripts/dispatch-issue.sh` (from
  `WORKTREE="$(lease_worktree_path` to the `Branch $BRANCH:` echo) exits 128 with
  `fatal: 'agent/issue-7' is already used by worktree at '.../issue-7-sid-1-2'`. The
  block's cleanup looks only at `issue-7-sid-3-4`, which does not exist.
- **Missing gate.** Nothing between the claim and `worktree add` asks who holds the branch.

## What Plan measured that the spec did not know

1. **The reuse fast-forward fault is real.** `agent_worktree_git merge --ff-only -q` over a
   dirty tracked file, or an untracked file the update adds, exits 1 under `set -e`. The
   file is kept. In #4167 this runs after `DISPATCH_CLAIMED=1`, so it ends the run as a
   failure. A leftover `index.lock` has the same result.
2. **The same command can overwrite work.** By default git replaces an ignored file when
   the update tracks that path: the file's content was lost and the merge exited 0.
   `--no-overwrite-ignore` refused and kept it. With `merge.autoStash=true`, the merge
   exited 0, left conflict markers in the dirty file and put the original in a stash.
   `--no-autostash` refused and kept it.
3. **A holder can be invisible to `worktree list`.** During a rebase or a bisect the
   listing shows `detached` and no branch. #4167 answers `none`, and `worktree add` then
   exits 128 with the same message. Git's own record was in the worktree's git directory:
   `rebase-merge/head-name` for the rebase, `BISECT_START` for the bisect. Other forms
   (`rebase-apply`, `--update-refs`) were not reproduced; task 2.5 tests them.
4. **"Folder gone" can be a failed read.** With the base directory at mode 000, #4167
   answers `prune` and git prints `prunable`, yet the folder is there. Git also prints
   `prunable` for a present folder whose `.git` file is missing. So git's marker alone is
   not proof that a folder is gone.
5. **A repository-wide prune reaches other worktrees.** With the holder's folder gone and
   an unrelated detached worktree's folder moved away, `git worktree prune` dropped both
   registrations. `git fsck --unreachable --no-reflogs` then listed the unrelated
   worktree's only commit, and git no longer worked in its folder after it was moved back.
   `git worktree remove <holder>` (no `--force`) dropped only the holder's. On 2026-11-30
   (UTC) the real repository listed 160 worktrees, none prunable (`git worktree list` and
   `git worktree prune --dry-run -v`, both read-only).
6. **Names and links.** #4167 plans `reuse` for `issue-7-foo`, where FR-5 requires a
   parsable sid, and for an eligible path that is a symlink to a folder outside the base.
7. **The lease and the flock.** For an earlier claim from another host,
   `issue-lease.sh --classify-claim` answers `stand-down` when it was renewed 30 s ago,
   `own` (this session wins) when it was renewed 300 s ago, and `stand-down` when the
   enumeration is incomplete. Separately, a child started through `env -i` still held fd
   200's flock after its parent was killed. The full agent launch was not tested.

## Architecture

### Where the check runs

The order is flock, open/unshipped gate, `lease_acquire`, holder check, fast-forward
(`reuse` only), set-aside (`reuse` only), `DISPATCH_CLAIMED=1`. Both racers cannot reach
the check, because it needs the flock and the claim. Detection uses local git only. The
`reuse` arm moves the existing fetches earlier and adds no new kind of network call.

### Holder states

Rows are checked from top to bottom, and the first match wins. "Outcome" is the FR-7 word.

| State | Plan | Outcome |
|---|---|---|
| Listing or git state files cannot be read | error, run stops | none: FR-6 error text |
| Nothing holds the branch | `none` | none |
| More than one holder | `defer` | `unknown-deferred` |
| Outside the base, or not named `issue-<N>-*` (D3) | `defer` | `deferred` |
| Locked, mid-rebase or mid-bisect | `defer` | `unknown-deferred` |
| Cannot tell whether the folder exists | `defer` | `unknown-deferred` |
| Folder proven absent and git says `prunable` | `prune`: targeted remove (blocked: FR-2 wording) | `pruned` once built; `deferred` until then |
| Folder absent, but git does not say `prunable` | `defer` | `unknown-deferred` |
| Path is a symlink, or its real parent is not the base | `defer` | `unknown-deferred` |
| No `sid-<pid>-<starttime>` in the name, or no won claim | `defer` | `unknown-deferred` |
| `.git` does not name the repository's own record | `defer` | `unknown-deferred` |
| `minspec-held` marker present | `defer` | `deferred` |
| `index.lock` present | `defer` | `unknown-deferred` |
| Anything else: present, with a won claim | `reuse` | `recovered` |

**Liveness.** A won claim is the witness (D2). This session posts its claim after the
owner's, and the earliest live claim wins, so an owner whose claim is live makes this
session lose. When `lease_acquire` fails, the flock is held but the claim is not. A
report-only lookup then names the holder, if there is one: `deferred` for a proven live
claim, or a warning with `unknown-deferred` for anything else. It never returns `prune` or
`reuse`. To tell the two apart, `lease_acquire` records why it failed. It never infers "no
live claim" from an empty winner (#1198, the inverted reclaim decision).

### Reuse in place (D1 a)

Before `DISPATCH_CLAIMED=1`, the `reuse` arm:

1. pins the holder with `agent_worktree_pin` and checks that the pinned directory is the
   repository's recorded one;
2. runs the existing fetches and `issue_branch_plan`, and defers unless the mode is
   `existing`;
3. if there is a target, runs the real fast-forward once, through `agent_worktree_git`:
   `merge --ff-only --no-overwrite-ignore --no-autostash -q <target>`. A refusal defers and
   shows git's error. There is no reset, stash, clean or forced removal;
4. moves the previous run's dispatcher files to `${WORKTREE_BASE}/.set-aside/`, deleting
   none. A failed move defers; files already moved stay there. Then it logs `recovered`.

After `DISPATCH_CLAIMED=1` the reuse path repeats none of these steps. `WORKTREE` is the
holder path, and this run's cleanup and `worktree add` are skipped. This is the path
exception D1 (a) accepted: the claim comment's `worktreeRoot` still shows
`lease_worktree_path`. No lease decision reads that field: `classify_claim` parses it and
does not use it, and the drain's own `worktreeRoot` reader reads local session records.

### Log lines and failures

One helper prints the single outcome line, after the action succeeds:
`Worktree holder on #<N>: <outcome> - <path>: <reason>`. For `unknown-deferred` the line
starts with `WARNING: ` and goes to stderr. The set-aside directory goes in the reason, not
on a second line. If a `worktree add` fails, the run keeps git's exit code and prints the
branch, the classification reached before the add, and the holder path found by a fresh
report-only lookup (`none found` or `unreadable` when there is no path).

### One held marker (#4167 and #4170)

#4167 and #4170 (hold-label retries) both write `<worktree git dir>/minspec-held` from the
same three hold functions. Whichever lands second keeps one writer,
`issue_branch_mark_held`, called from #4170's `hold_issue_labels` before its label retries.
#4170's retries, ready check and `--clear-held` release stay. The reader accepts #4170's
timestamped text too, because it only prints the first line. The marker is not a SPEC-384
requirement; it stops reuse from running over held output. A worktree held before the
marker existed has none, so its labels are then the only hold signal.

## What #4167 does not yet meet

Where the code and an approved requirement differ, the requirement wins.

| Gap at `4d964fe9` | Requirement | Task |
|---|---|---|
| Lists worktrees with plain `git`, not `launcher_git` | FR-1 | 2.1 |
| No shared outcome words; some lines lack `#N`; `pruned` and `recovered` print before the work is finished; set-aside adds a second line; unknown states print no warning | FR-5, FR-7 | 2.2 |
| A refused fast-forward fails the run after the claim | FR-6, AC-3 | 2.3 |
| The fast-forward can overwrite an ignored file or autostash dirty work | FR-3, AC-3 | 2.3 |
| An unsearchable parent reads as "folder gone" | FR-2, FR-5 | 2.4 |
| Runs the targeted `worktree remove` as planned here, but FR-2's wording does not yet say so, and Plan holds this arm until it does | FR-2 | 2.4, 3.2 |
| Misses rebase and bisect holders | FR-6 | 2.5 |
| Reuses a folder with no parsable sid | FR-5 | 2.6 |
| Reuses a symlink to a folder outside the base | Blast-radius invariant, D3 | 2.6 |
| An unreadable lease prints "a live claim wins" and no holder path | FR-5, FR-7, AC-5 | 2.7 |
| `worktree add` failures lack the classification | FR-6 | 2.8 |
| The T3 regression test runs `git worktree add` directly, not the dispatcher's creation step | AC-1 | 2.9 |

## Decisions (recorded alternatives)

Each was chosen by the planning agent on its recommendation; not a founder decision. Each
can be undone in under a day with a small script change.

- **P1 Run the real fast-forward before the point of no return, and defer if git refuses.**
  Reason: a separate pre-check could disagree with the later merge, and AC-3 allows
  declining. Rejected: a path-overlap pre-check (its answer can go stale), and skipping the
  update (new work could diverge from origin's newer copy). Cost: a lasting overlap defers
  every time until someone resolves it.
- **P2 Pass `--no-overwrite-ignore --no-autostash`.** Reason: finding 2 shows that git's
  defaults or config can change unsaved work. Rejected: relying on `--ff-only`, which did
  not stop either case. Cost: a disposable ignored file can also cause a deferral.
- **P3 Accept only the derived sid form, `sid-<digits>-<digits>`.** Reason: it is the one
  form `lease_self_sid` builds itself; override values can be any text. Rejected: any
  non-empty suffix, which makes FR-5's unparsable case unreachable. Cost: folders made
  under an override sid are never reused.
- **P4 Defer on a rebase, bisect, lock or `index.lock`.** Reason: a detached HEAD is not a
  checked-out issue branch to continue on, and a lock may belong to a live process.
  Rejected: aborting the operation or deleting the lock, which could destroy work. Cost:
  these states need someone to clear them.
- **P5 Prove absence by finding the nearest existing ancestor and requiring it to be a
  searchable directory, and also require git's `prunable` mark.** Reason: finding 4 shows
  that a failed read looks like absence. Rejected: `[[ ! -e ]]` or git's mark alone. Cost:
  a permission fault defers until it is fixed.
- **P6 Report the holder when `lease_acquire` fails, but not when the flock is refused.**
  Reason: the approved text runs the check only after the claim or flock is held. Rejected:
  a lookup without the flock. Cost: a flock refusal keeps today's message, with no path.
- **P7 Keep one marker writer, in `issue-branch.sh`.** Reason: the writer and the holder
  reader can be tested together. Rejected: #4170's writer inside the dispatcher. Cost:
  #4170's label test must load the library.
- **P8 Treat this session's own path as a holder when git says it holds the branch.**
  Reason: today's cleanup would force-remove it, with any unsaved work. FR-1 requires
  checking the other worktrees and does not forbid this one. Rejected: skipping the own
  path. Cost: a repeated derived sid reuses its folder, and an override sid defers (P3).

## Folder gone: targeted remove (FR-2 wording pending)

**Planned behaviour.** When the holder's folder is proven absent (P5), dispatch drops that
one registration with `git worktree remove <holder>`, with no `--force`. It never runs a
repository-wide prune.

**Why.** The blast-radius invariant makes only this dispatcher's `issue-N` worktrees
eligible. Finding 5 shows that a repository-wide prune can drop other registrations and
leave a commit unreachable, while the targeted remove dropped only the holder's.

**FR-2 wording is pending.** The approved FR-2 text still names a different command. A
separate spec-text PR will change it; this Plan does not edit requirements.md. That edit
voids the approval hash, so the spec must be approved again before task 3.2 is built. This
choice was settled by the agent coordinating this work, not by the founder.

Rejected: a repository-wide prune (reaches unrelated work), and pruning only when a dry run
names this holder alone (another folder can vanish between the dry run and the prune).

Task 3.2 is blocked on that wording. Detection, reuse and deferral (the first slice) are
not. AC-2 (folder deleted, then a new worktree) stays unmet until 3.2 lands.

## Files

This Plan adds only this file and tasks.md. The build touches:

- `scripts/lib/issue-branch.sh`, `scripts/dispatch-issue.sh`, `scripts/lib/issue-lease.sh`
- `packages/minspec/tests/dispatch-worktree-holder.test.ts` (new in #4167),
  `dispatch-worktree-create.test.ts` (new), `issue-lease-acquire-outcome.test.ts` (new),
  `dispatch-outcome-status.test.ts`, `agent-launch-sites.test.ts`
- when #4170 is reconciled: its `dispatch-held-marker.test.ts`

Separately, a later PR fixes ownership and stale wording in requirements.md. PR #4199
(`.minspec/hooks/` as machinery) also edits `dispatch-issue.sh`, but only its
`MACHINERY_PATH_RE` line, which this design does not touch.

## Risks

- **A lapsed lease does not prove that the process stopped.** Failed renewals or the 2-hour
  claim ceiling can expire a live owner's claim. The flock also guards, but each checkout
  has its own lock directory, so it covers only dispatches from the same checkout. Today
  git's refusal also stops a second checkout of the branch; reuse removes that backstop. D2
  chose the lease alone, so this plan adds no process check.
- **Today's cleanup of this session's own path stays** (`worktree remove --force`) when that
  path does not hold the branch. AC-6 keeps the no-holder path unchanged.
- **The set-aside files sit under `/tmp`**, so they last no longer than the old worktree.
- **Mounts were not checked.** If dispatchers share a repository but not `/tmp`, a folder
  that exists for one can look absent to another. Settle this before building 3.2.

## Follow-ups (tracked)

None beyond [tasks.md](tasks.md) and the FR-2 spec-text PR.
