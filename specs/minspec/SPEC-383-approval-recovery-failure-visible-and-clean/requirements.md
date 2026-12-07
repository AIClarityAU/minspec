---
id: SPEC-383
type: requirements
status: planning
tier: T3
product: minspec
epic: EPIC-009  # Team Readiness - docs-lane push ergonomics; same epic as the recovery specs it amends
aspects: [approval, protected-branch, recovery, no-silent-gate, cleanup, failure-record]
depends_on: [SPEC-208, SPEC-050]
relates_to: ["#3880", "#1022", "#2974", "#3515", "#1115", SPEC-140, SPEC-208, SPEC-050, DR-080, DR-123]
affects: [packages/minspec/src/lib/approval-recover.ts, packages/minspec/src/commands/commit-on-approve.ts]
implements: none
implements_reason: >-
  Specify phase only. Which files this spec will own is decided at Plan (Decision D-1 is closed by a recorded selection: ship FR-1 to FR-7 now). Expected surface: `packages/minspec/src/lib/approval-recover.ts` and `packages/minspec/src/commands/commit-on-approve.ts`.
phases:
  specify: done
  clarify: done
  plan: in-progress
  tasks: pending
  implement: pending
---

# SPEC-383: A failed protected-branch approval recovery cleans up after itself and fails visibly

Tracks [#3880](https://github.com/AIClarityAU/minspec/issues/3880). Amends the recovery flow
of [DR-080](../../../docs/decisions/DR-080.md) as implemented in
`packages/minspec/src/lib/approval-recover.ts` (`recoverProtectedBranchApproval`) and its caller
`recoverOnProtectedBranch` in `packages/minspec/src/commands/commit-on-approve.ts`.

## Scope sentence

When approval recovery on a protected default branch fails after it has created its branch, it
must (a) remove that branch, and (b) leave a machine-detectable, founder-visible failure record,
so the outcome is never "empty local branch plus uncommitted approval files, reason only in the
editor log".

## Incident (2026-11-19, DR-123)

The founder accepted DR-123 on protected `main`. The three approval files were written to the
primary working tree; no approval PR opened. A local branch
`approvals/decisions-dr-123-20261119T220129392Z` existed at origin/main's tip with no commit and
was never pushed. A runner job later carried the same bytes to PR #3879. Re-running copy, stage
and commit in a container worktree succeeded, so the host-side failure reason is known only from
the editor log line `approval recovery failed - ...`, which nothing but that log carries.

**Recorded occurrences.** Three are known, from #3880's comments and from the header of
`packages/minspec/tests/approval-recover-hook-toolchain.test.ts` (in97). Two failed before the
commit and one after it:

| Date | Approvals | Where it failed | Cause |
|---|---|---|---|
| 2026-11-19 | DR-123 | before the commit (empty branch) | likely the in97 toolchain gap, not proven (no stderr captured) |
| 2026-11-22 (04:56-04:57Z) | DR-101, DR-115, DR-124, SPEC-012, SPEC-042 (five recoveries) | before the commit (five empty branches) | the in97 toolchain gap, reproduced; fixed by step 4b |
| 2026-12-01 | SPEC-023 (SPEC-026 recovered) | after the commit (`664303dd`, no push) | unknown; not covered by step 4b |

**Failures before the commit: in97 (2026-11-22).** The test header records the five failures
of 2026-11-22 above, each leaving an `approvals/*` branch at origin/main's tip with no commit,
the same symptom as 2026-11-19. It gives a reproduced mechanism: recovery commits in a fresh
worktree with no `node_modules`, and the approval-race pre-commit gate (`.githooks/pre-commit`,
#3726, landed 2026-11-16) cannot find `tsx` there and fails closed. The container's
reproduction of 2026-11-19 passed only because a warm npx cache held `tsx`. The fix is step 4b
of `approval-recover.ts` (`linkPrimaryNodeModules`, commit `1291a0be`, #3962, 2026-11-22), which
links the primary's `node_modules` into the recovery worktree. No stderr was captured on
2026-11-19, so this mechanism is the likely cause of that failure, not a proven one.

**Failure after the commit (2026-12-01, #3880).** The founder re-approved SPEC-026 and SPEC-023 on
`main` about 3 seconds apart. SPEC-026 was pushed and opened as #4223. SPEC-023 was committed on
its own local branch (`664303dd`) but no push was recorded and no pull request followed, until
the bot pushed that same commit unchanged and opened #4224; neither a hook nor GitHub refused
that push. The two runs overlapped in time, which makes overlap a candidate cause, not a proven
one: a network error, a credential error or a timeout would also fit. The cause is not known.

## Root-cause analysis (from the code, read at base `87f4c2d4`; items 2 and 3 re-read at main `7bab4536`)

Claims below cite code. What is NOT knowable from code is stated as such.

1. **Leftover branch (cited).** `approval-recover.ts` step 4 runs
   `git worktree add -q -b <branch> <wt> origin/<base>`, which creates the branch. Every later
   failure (copy step 5, `add` step 6, `commit` step 8, push step 9) returns `{outcome:'failed'}`
   and falls into the `finally`, which runs only `git worktree remove --force` and `rmSync` of the
   temp dir. **No code ever deletes the branch** (`git worktree remove` does not delete the
   branch). So any failure from step 5 to step 9 leaves a local `approvals/...` branch: empty if
   it failed before the commit (this incident), or holding an unpushed commit if the push failed.
   The branch is a local ref in the primary checkout, so it is also visible to the founder's
   branch list.
2. **Silent failure (cited).** In `recoverOnProtectedBranch`, a non-`recovered` outcome does
   `console.warn('MinSpec: approval recovery <outcome> - <error>')` (commit-on-approve.ts, the
   `res.outcome !== 'recovered'` branch). Since in97, a `failed` outcome also returns the first
   non-empty line of its error, and the fallback "Approval written but NOT committed" toast shows
   it as "Saving it on a branch failed: <line>". Every other outcome, `offline` included, still
   returns `undefined` and gets only the generic text. Neither toast names the failing step, and
   the full stderr lands only in the extension host log. Nothing is written where the queue, the PR gate, a later session or the container
   can read it. That is the missing gate: the failure is a load-bearing signal written to a
   best-effort sink, which violates invariant 2 (no silent gate).
3. **Why it can fail on the host but not in the container.** For a failure BEFORE the commit,
   in97 found one reproduced mechanism (the approval-race gate cannot find `tsx` in the recovery
   worktree) and step 4b fixes it; it is proven for 2026-11-22 and likely, not proven, for
   2026-11-19 (see Incident). For a failure AFTER the commit, such as 2026-12-01, the cause is
   NOT determinable from code and step 4b does not address it. Beyond in97, steps
   5-9 depend on host state the container does not share: git config (e.g. commit signing or
   `core.hooksPath`), hooks and the tools they call (gitleaks, `npm`), file permissions or
   locks on the host's temp dir (`os.tmpdir()`), antivirus/file watchers, and
   `GIT_LITERAL_PATHSPECS`/env inheritance from the editor process. The result carries only the
   last stderr; it does not record WHICH step failed. No editor log line for the 2026-11-19 or
   the 2026-12-01 failure has been recorded on #3880, as far as this spec's author checked (all
   comments read 2026-12-02; none quotes the line). The spec does not
   guess the reason; it makes the next occurrence self-describing (D-1: ship FR-1 to FR-7 now).
4. **Push failure drops the branch and sha (cited, 2026-12-01).** In `approval-recover.ts` the
   `catch` around the push returns only `outcome` and `error`, although the commit exists by
   then. The fallback warning in `commit-on-approve.ts` then says "Approval written but NOT
   committed", which is false when the commit exists on a surviving branch.

## Functional requirements

- **FR-1 (branch cleanup).** After any failure at or after `worktree add` creates the branch,
  `recoverProtectedBranchApproval` removes the local branch it created, unless that branch has
  been pushed successfully (outcome `recovered`) or holds a commit not reachable from the pushed
  state (see FR-2). Cleanup runs after the worktree is removed (a branch checked out in a
  worktree cannot be deleted), is best-effort in the INV-2 sense (never throws), and a cleanup
  failure is itself reported (FR-3), not swallowed.
- **FR-2 (never destroy an unpushed approval commit).** If the failure happened after the commit
  succeeded (push failed, offline), the branch holds the only committed copy of the approval. It
  is NOT deleted; it is kept and named in the failure record and the toast as the recoverable
  artifact. The result carries that branch name and the commit sha for BOTH the `failed` and the
  `offline` outcome, and the warning says the approval IS committed on that branch but not
  pushed, never "NOT committed". Only branches with no commit beyond `origin/<base>` are deleted. Deletion uses
  `git branch -d`-equivalent safety (refuse if the tip differs from the recorded base SHA),
  never `-D` on a branch carrying a commit.
- **FR-3 (failure record).** On any non-`recovered`, non-`nothing-to-commit` outcome that
  involved a created branch or reached the copy step, recovery writes a failure record to a
  fixed, git-ignored location under `.minspec/` (opt-in marker, invariant 3), containing at
  least: ISO timestamp, approved paths, outcome, the failing step name (`fetch`, `worktree-add`,
  `copy`, `stage`, `commit`, `push`, `cleanup`), the git/hook stderr, the branch name and whether
  it was deleted or kept, the commit sha when a commit exists, and the base SHA. The record is machine-readable (JSON). Writing the
  record must not throw; if it cannot be written, the failure toast says so (FR-4).
- **FR-4 (visible to the founder).** On such failure the founder sees a toast that names the
  failing step and the first line of stderr, and states where the record is. When a commit
  survived, the toast names its branch and says it is committed but not pushed. The generic
  "commit them on a branch" text stays as the closing advice. The toast is non-modal (project
  HITL rule: never steal focus).
- **FR-5 (queue-detectable).** The failure record is discoverable by a deterministic probe so
  the existing stranded-work detection (SPEC-057, stranded branch detection) and the
  chief-of-staff queue can flag "approval recovery failed, files uncommitted in the primary".
  The record is cleared when the same paths later land (an approval PR merges or the working
  tree matches origin/main).
- **FR-6 (failing step recorded in the result).** `RecoverResult` gains a `step` field naming
  where it failed, so FR-3/FR-4 do not parse stderr. Its existing optional `branch` and `sha`
  fields (today set only on `recovered`, in `approval-recover.ts`) are populated whenever a
  commit exists, including on `failed` and `offline`. Existing `outcome` values and the
  never-throws contract are unchanged.
- **FR-7 (stale leftovers).** Before creating a new recovery branch, recovery deletes any prior
  local `approvals/*` branch of its own naming scheme that has no commit beyond its
  `origin/<base>` fork point and no worktree checked out (an earlier failed run), so a retry
  does not accumulate empty branches. Branches with commits are left alone.

## Acceptance criteria

- **AC-1.** Stub `GitRun` fails at `copy`, `stage`, `commit` in turn: afterwards the stub
  recorded a `branch -d`-style delete of the created branch, the worktree was removed, and the
  result is `failed` with the right `step`. (Distinguishing test for the incident: before this
  spec the branch delete never occurs.)
- **AC-2.** Stub fails at `push` after a successful commit, once as `failed` and once as
  `offline`: the branch is NOT deleted, the result carries the branch and the commit sha, the
  record names it as kept, and the warning says the approval is committed on that branch but
  not pushed.
- **AC-3.** A real-git test (temp repo with a bare origin) where `commit` is made to fail via a
  rejecting hook: no `approvals/*` branch remains and the failure record exists with the hook
  stderr.
- **AC-4.** An unwritable record location produces a toast that says the record could not be
  written; the approval files in the primary are untouched.
- **AC-5.** Retry after a failure leaves no more than the one new branch (FR-7).
- **AC-6.** A recovery that succeeds writes no failure record and deletes nothing.
- **AC-7.** A real-git test (temp repo with a bare origin) runs two overlapping recoveries in
  one repository. Each either recovers or reports a failure that names its surviving branch,
  and neither damages the other's branch or commit.

## Invariants (must not break)

- Recovery never mutates the primary checkout's HEAD or index (INV-1 of
  `approval-recover.ts`; rule #8 / DR-051 4a). Branch deletion touches a ref only, never
  checks out, resets or stages in the primary.
- Never throws (INV-2). Never mints or edits an approval record (INV-3). Network only after
  push consent (INV-4; this spec adds no network call).
- Constitution invariant 2: failure is visible and machine-detectable, no swallowed error.
- Constitution invariant 3: the failure record lives under `.minspec/`, written only in a repo
  that already has it.
- Constitution invariant 1: no new network call.
- An unpushed approval commit is never deleted (FR-2).

## Out of scope

- Fixing the trigger of failures before the commit (2026-11-19, 2026-11-22): in97 step 4b already
  fixes the reproduced toolchain cause; if another pre-commit cause appears, FR-3 records it.
- Fixing the trigger of the failure after the commit (2026-12-01): its cause is still unknown
  (D-1 is closed by a recorded selection; FR-1 to FR-7 ship without it). If AC-7 reproduces it,
  the trigger gets its own fix.
- #1022 (approve commits but never pushes), #2974 (primary dirty after approval on protected
  main) and #3515 (acceptance stops at an open PR) are separate defects; this spec only covers
  recovery's failure path.
- SPEC-208 (recovery loan repayment) plans a shared worktree transport that will move this code.
  Order of landing is a Clarify item (D-3).

## Decisions needed (Clarify)

- **D-1: How is the host failure reason obtained?** The code cannot say why the host failed.
  Options: (a) founder pastes the `approval recovery failed - ...` line from the
  editor log into #3880, so the spec can add a targeted fix on top of FR-1..FR-7; cost: one
  human step, and the generic fixes ship without addressing the host cause. (b) **(rec)** ship
  FR-1..FR-7 only and let the next occurrence self-report via FR-3; cost: the founder hits the
  failure at least once more.

  The recommendation moved from (a) to (b) on 2026-12-01 on engineering grounds, reassessed on
  2026-12-02 against the in97 evidence: FR-1 to FR-7 do not depend on any failure's cause, so (a)
  would make the whole fix wait on a step only a person can do; for failures before the commit,
  in97 already reproduced and fixed a cause, so a pasted log line would mostly confirm it; for
  the failure after the commit (2026-12-01), the editor log was not readable, so (a) may not
  deliver the line at all, while FR-3 and FR-6 make the next failure record its own step and
  stderr; and if a log line turns up later it goes into #3880, with any trigger fix as separate
  work, which (b) does not rule out. The recommendation does not rest on how many failures have
  occurred.

  **Recorded selection: the recommended option,** (b), ship FR-1..FR-7 now. Agent pick of the recommended option under DR-123, recorded 2026-12-01; no human choice is relied on for this entry. Sign-off ratifies it and may change it. The runner's queue item cq383 (answered 2026-11-28, before the 2026-12-01 failure) reports the same answer, but it is not a committed record and carries no consent here; whoever signs off should confirm it.

- **D-2: Where does the failure record live?** (a) **(rec)** a git-ignored file under
  `.minspec/` (for example `.minspec/recovery-failures.json`), simple and offline; cost: it is
  per-checkout, so the container cannot see the founder host's primary unless it is mounted.
  (b) also open a GitHub issue automatically; cost: a new network act needing consent, and it
  fails exactly when the network is the problem.

  **Recorded selection: the recommended option,** (a), a git-ignored file under `.minspec/`, for example `.minspec/recovery-failures.json`. Agent pick of the recommended option, no human chose it; founder decision, queue item clarsel (2026-11-17), DR-123, recorded 2026-11-22; sign-off ratifies it.

- **D-3: Landing order with SPEC-208 and SPEC-140.** (a) **(rec)** land this first because it is
  small and fixes a live leak; cost: SPEC-208's transport rewrite must absorb the cleanup logic
  and may need a merge. (b) fold into SPEC-208; cost: the leak persists until a larger spec is
  planned and built.

  **Recorded selection: the recommended option,** (a), land this spec first, ahead of SPEC-208 and SPEC-140. Agent pick of the recommended option, no human chose it; founder decision, queue item clarsel (2026-11-17), DR-123, recorded 2026-11-22; sign-off ratifies it.
