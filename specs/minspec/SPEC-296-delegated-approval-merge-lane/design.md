---
id: SPEC-296
type: design
# tier lives on requirements.md, the single tier-carrying approvable. A tier on a sibling
# document is read by spec-gate.py as a second, unapproved spec. (SPEC-296 is T3.)
# status and phases mirror requirements.md. This file has no approval record of its own:
# only requirements.md carries one, so these two fields describe and never seal.
status: planning
product: minspec
epic: EPIC-003  # SDD Core Methodology - same epic as DR-119 (the delegated-approval merge lane record)
relates_to: ["#3379", "#3084", "#3212", "#3528", "#3949", "#4175", "DR-108", "DR-112", "DR-119"]
phases:
  specify: done
  clarify: done
  plan: in-progress
  tasks: pending
  implement: pending
---

# SPEC-296 - Design: a check on main merges delegated-approval pull requests, one at a time (Plan)

Plan for [requirements.md](requirements.md) (read, never edited by this Plan). The task list
is [tasks.md](tasks.md). "Today" means `origin/main` `a824a0d1`. DR-119 (delegated approvals
land through a lane of their own) reads `status: accepted` there. The two recorded Clarify
selections stand: D1 (a), a 45-minute ceiling on an in-flight head; D2 (a), the
`needs-human-review` label refuses.

Cited sections ("section 1 item N") are DR-119's; "the old judge" is `judgeApprovalOnly`
(`scripts/lib/alta-approval-only.ts`, the founder's approval-only self-merge, DR-111).

## Approach in one paragraph

One new module, `scripts/lib/delegated-approval-lane.ts`, holds every condition as a named
guard in a table, plus the tripwire count and the squash check, all pure over facts and a
git byte reader. `scripts/alta-self-merge.ts` gains the impure half: it reads the run-level
facts once from the base tip's objects, routes a fired pull request by its author (the bot
to the new judge, everyone else to the old judge, unchanged), then runs one queue step that
merges a finished green candidate or updates the oldest behind one. The lane is switched on
only by the script's own command-line entry point, so every existing call of `main()` in the
existing tests runs exactly today's code path. No workflow file, no `~/.claude` file and no
governance file changes.

## What Plan measured that the spec did not know

Read-only, 2026-12-04 about 01:10 UTC, App token.

1. **The lane workflow runs about 6 times as often as the spec assumed.** `alta-self-merge`
   ran 1510 times in the 24 hours to 01:12 UTC (the spec measured 228 on 2026-11-02, and
   FR-14 assumed about 10 runs an hour; today is about 63). The queue step runs on every one
   of them, so its per-run cost matters more than FR-14 priced. See "Read cost" below.
2. **The list call cannot tell an approval pull request apart.** 115 open pull requests, all
   by `minspec-sdd[bot]` (2 pages of 100). 54 of them pass the list-field prefilter of FR-8
   step 1 (author, draft, base, labels). Only 13 are approval pull requests (`dlg-approve/*`
   heads), and of those 8 carry `ai-review:pass` with no hold. So the second filter has to be
   the two-file shape, and it must be read from git objects, not the API (one batched fetch,
   zero calls).
3. **CI span on a current approval head.** #4285 (SPEC-475 approval): first check started
   21:36:50, last (`package`) finished 21:47:33, about 10.7 minutes. D1's 45-minute ceiling
   is about 4 times that.
4. **The App's core budget had 4574 of 5000 left** at 01:12 UTC, shared with every agent
   session.
5. **The workflow sets no reviewer identity.** `alta-self-merge.yml` exports no
   `AI_REVIEW_APP` or `AI_REVIEW_BOT_LOGINS`, so `resolveReviewer()` from the bare environment
   would trust the builder default and `judgeHeadReviewPass` would refuse every verdict as
   `reviewer-identity-mismatch`. The lane resolves the reviewer the way the drain's entry
   points do since #4175: `REPOSITORY_REVIEWER_ENV` (`scripts/lib/delegated-approval.ts:141`),
   with any variable the environment does set winning.
6. **`gatherReviewEvidence` takes a runner that prepends `api`;** the seam's `Gh` takes the
   whole argument list. A two-line adapter, named here so nobody passes one for the other.
7. **The existing `main()` tests would break if the lane ran inside `main()` by default.**
   `packages/minspec/tests/alta-self-merge.test.ts:316-341` calls `main()` with a stub `gh`
   that throws on any route it does not know (line 143), and its fixture base has no
   `docs/decisions/DR-119.md`. A lane that always ran would list pull requests (stub throws)
   and read an unreadable record status (red), so the first `main` case would exit 1, not 0,
   and AC-3 would fail. Hence the entry-point switch below.

Spec facts re-read and still true: the old judge denies a bot author at
`scripts/lib/alta-approval-only.ts:299` (the spec's `:298` moved one line);
`readPrFacts` reads `user.login` and not `user.type` (`scripts/alta-self-merge.ts:127`);
`readContentPullRequest` skips hash-neutral commits (`scripts/lib/content-pr.ts:69`).

## Architecture

### Two files, split by purity

| File | Holds | Network |
|---|---|---|
| `scripts/lib/delegated-approval-lane.ts` (new) | Facts types, the guard table, `judgeLane`, `judgeChecks` (item 10 and D1), `countUndoneLaneApprovals` (FR-13), `verifySquash` (FR-11), `laneMergeArgs` (FR-10 and FR-12), `classifyUpdateResponse` (FR-9) | none |
| `scripts/alta-self-merge.ts` (extended) | Readers (API and git), author dispatch in `runOne`, run-level context, the queue step, writes, rehearsal | all of it |

DR-119 section 4 names exactly these two places. Readers stay in the script, as today's
`readPrFacts` and `failingRequiredChecks` do, rather than in a third module.

### The guard table (FR-1, AC-1)

`judgeLane(input, guards = LANE_GUARDS)` runs an ordered array of guards, each
`{ id: 'item-N' | 'repo' | ..., phase: 'screen' | 'merge', check(input) => undefined | reason }`,
and returns the first refusal with its guard's id and reason, or `eligible`. Any thrown
error inside a guard becomes `{ decision: 'refused', guard, reason: 'error: ...', error: true }`;
the function never throws.

- **Why a table.** AC-1 asks for one mutant per condition that removes its guard. The repo has
  no mutation framework; its existing mutants are hand-built source edits
  (`drain-selfheal.test.ts:156`). With a table, "remove the guard" is exactly "the table
  without that entry", which a test can build from the shipped table with no source rewrite,
  and the test that pins the table's ids and order catches a guard deleted from the source.
  Rejected: rewriting the module's source into a temp copy and importing it (its relative
  imports break outside `scripts/lib/`, and writing a copy beside it races parallel test
  workers).
- **Every guard asserts its own reason.** As in `alta-approval-only.test.ts`, each failure
  fixture trips exactly one guard and asserts that guard's id, so a mutant turns its test red
  even where a later guard would also refuse.

Guards, in order (section 1 item numbers; `screen` guards run when screening a candidate,
`merge` guards run again immediately before the merge call):

| Guard | Phase | What it proves | Reads |
|---|---|---|---|
| `repo` | screen | repo is `AIClarityAU/minspec`; name `memory-fabric` refused by literal | args |
| `item-1` | screen | DR-119 `status:` on the judged base is `accepted` | base object |
| `item-2` | screen | type `Bot`, login `minspec-sdd[bot]`; open, not draft, same repo, default branch; every non-merge commit's author login is the bot; listing length equals the PR's `commits`; no merge commit's own change (`M^1..M`) touches either judged path | PR, commits, objects |
| `item-3` | screen | `ai-review:pass`; none of `ai-review:changes`, `ai-review:blocked`, `needs-human-review` (D2), `hold:*`; no comment carrying `<!-- minspec-shepherd-handoff -->` | PR labels, issue comments |
| `item-4` | screen | `git diff --raw <merge-base> <head>`: exactly two regular-file (`100644`) entries, the record path and its spec, spec `M` | objects |
| `item-5` | screen | `stripLifecycleStrict` of spec at base tip and at head are byte-identical; base status `new`/`specifying`, head `planning`/`implementing` | objects |
| `item-6` | screen | record `specHash` equals `specHash()` of the spec at the base tip and at the head | objects |
| `item-7` | screen | known keys only (`RECORD_KEYS` plus the five delegated keys); field values per FR-6; `checkApprovalActor` against the base's `.minspec/delegations.json` classifies `delegated` with no failures | objects |
| `item-8` | screen | `openClarifyDetail` and `specNotApprovable` pass on the base tip's spec | objects, base tree |
| `item-9` | screen | `readContentPullRequest(base)` names a PR; it is merged; `judgeHeadReviewPass` passes on its head; the returned URL equals `verdictBy`; `specHash()` of its head's spec equals the record's | objects, API |
| `item-10` | merge | `judgeChecks` is `green` | API |
| `item-11` | merge | the re-read base tip equals the judged base, and the merge arguments carry `sha=<judged head>` | API |

`up-to-date` (the base tip is an ancestor of the head, `git merge-base --is-ancestor`) is a
fact the queue reads, not a guard: FR-8 treats behind as "update it", not "refuse it".

### Run-level context (FR-2, FR-13)

Read once per run from the base tip, before any pull request is judged, and again after the
lane's own merge moves the base:

1. Default branch (`repos/<repo>`, one call) and `git fetch` of it into `refs/lane/base`.
2. `docs/decisions/DR-119.md` at that sha: a readable `status:` other than `accepted` sets
   `lane: off` with the reason, green; unreadable sets `lane: error`, red.
3. Repeat-fix share through `readRepeatFixShare(checkout, baseSha)`, then `evaluateDelegation`'s
   13% rule: above or unknown sets `lane: tripped`, red.
4. `countUndoneLaneApprovals(git, baseSha, now)` (below): two or more sets `lane: tripped`, red;
   a shallow or unreadable history sets `lane: error`, red.

The context is passed into `runOne` and the queue. A founder pull request ignores it (FR-7).

### Author dispatch and the entry-point switch (FR-7, AC-3, AC-4)

`readPrFacts` gains one additive field, `authorType`, read from `user.type` when it is a string
and `undefined` otherwise, so the existing fixture with a bot login and no type still parses.
`runOne` sends a pull request to the lane only when `authorType === 'Bot'` and the login is
`minspec-sdd[bot]`. Every other pull request (including that fixture) takes today's path, line
for line.

`main(argv, env, gh, git, opts = { lane: false })` gains an optional fifth parameter. With
`lane: false` it does exactly what it does today, and a bot-typed pull request is refused as an
error ("lane not enabled in this invocation"), which no current caller produces. The
command-line entry passes `{ lane: true }`. So the six existing `main` and `runOne` cases run
unmodified (AC-3), and the shipped workflow, which runs the entry point with
`--head-sha <sha> --merge`, gets the lane with no workflow edit.

- **Rejected: lane always on inside `main()`.** Breaks AC-3 (measured fact 7).
- **Rejected: an environment variable to switch it on.** The workflow would need it, and the
  workflow is out of bounds.
- **The cost:** a mutant that drops `{ lane: true }` from the entry point leaves the lane off in
  production with green runs. Covered by a T0 test that runs the script as a subprocess with a
  stub `gh` on `PATH` and asserts that the list call happened (task 2.6).

Exit code with the lane on: non-zero when any outcome is an error, or the lane is `tripped` or
`error`; zero otherwise. A tripped run still judges and merges a fired founder pull request,
and still exits red (AC-4).

### The queue step (FR-8, FR-14)

Runs after the fired pull requests are judged, whenever the lane context is `on`.

1. **List.** `GET pulls?state=open&sort=created&direction=asc&per_page=100`, paginated, failing
   closed on more than 10 pages. Drop by list fields only: author type and login, draft, base
   ref, labels per item 3. Today: 2 calls, 54 survivors.
2. **One fetch.** `git fetch --no-tags origin +refs/pull/<n>/head:refs/lane/head/<n> ...` for
   every survivor, in one command (data only, never checked out or run).
3. **Object screen, zero calls.** For each survivor, items 4, 5, 6 and the record-shape part of
   item 7 from objects. A pull request that is not a two-file approval is dropped silently
   (it is not a lane candidate at all); an approval-shaped one that fails is skipped by name.
4. **In flight and ready, up-to-date candidates first.** For each up-to-date candidate, oldest
   first: run the remaining screen guards (API reads), then `judgeChecks`:
   - `green`: run the merge guards and merge (below), re-read the run context, and continue
     to step 5 with the new base.
   - `pending` (a check not finished or a required check absent) and the head's committer date
     within 45 minutes (D1 a): in flight. The step stops; nothing is updated.
   - `pending` past 45 minutes: skipped by name ("checks unfinished after 45 minutes"), not in
     flight. If it later finishes, a later run judges it normally.
   - `failing`: skipped by name.
5. **Update the oldest behind candidate** that passes every screen guard (items 4 and 5 on its
   own change from the merge base; items 5 and 6 against the base tip). Stop after one update.

A run stops examining at its first actionable candidate (FR-14). Cheapest reads first inside
each candidate: objects, then labels and commits, then the verdict evidence, then checks; the
first refusal stops further reads for that candidate.

#### Read cost (FR-14, re-measured)

| Run shape | Core calls beyond today | Limit |
|---|---|---|
| Lane on, no candidate after the object screen | repo 1 + list 2 = 3 | 4 (AC-11) |
| One candidate judged to the merge | PR 1, commits 1, comments 1, verdict evidence 6, rules 1, check-runs 1 to 2, statuses 1 to 2, ref re-read 1, merge 1, comment 1, squash read 0 (git) = 15 to 17 | 40 (AC-11) |
| One candidate in flight | about 13 (the same reads, stopped before the merge) | 40 |

At about 63 runs an hour, a long in-flight period costs about 800 calls an hour, about 16% of
the App's shared 5000. That is inside FR-14's per-run limits but is the first thing to
re-measure after the build ships (the rehearsal reports call counts, task 3.2). Reducing it
needs state between runs, which this design does not add; it is the backlog line in
"Follow-ups".

### Item 10 and D1: `judgeChecks` (FR-10)

Pure over: the ruleset's required checks (`readRequiredChecks`, unchanged), the head's latest
check-runs (`check-runs?filter=latest`, by name and App), its commit statuses (latest per
context), the head's committer time from the object, and `now`.

- Required set: `failingRequiredChecks`' rule, unchanged and reused.
- Every other latest check-run: `completed` with `success`, `skipped` or `neutral`. Every other
  latest status: `success`. Any `queued`/`in_progress` run or `pending` status is `pending`;
  any other conclusion is `failing`.
- Zero check-runs and zero statuses: `failing` ("no checks on the head").

### Merging (FR-10, FR-11, FR-12)

- **Merge guards** re-read the base tip ref and require it equals the judged base; otherwise
  `waiting` ("base moved"), green, and the next run re-judges.
- **The call:** `PUT repos/<repo>/pulls/<n>/merge` with `sha=<judged head>`,
  `merge_method=squash`, `commit_title=<title> (#<n>)` and `commit_message` built by
  `laneMergeArgs`, ending in the trailer line `Delegated-Approval-Lane: <judged head sha>`.
  Never `--admin`, never auto-merge, never a force-push. The App's ruleset bypass is not relied
  on to refuse anything; items 10 and 11 are proven before the call (spec premise 1).
- **After:** read the merge response's `sha`, `git fetch` the base, and `verifySquash`: its
  first parent is the judged base and `git diff --name-only <sha>^1 <sha>` is exactly the two
  judged paths. A mismatch is red and comments on the pull request naming both shas.
- **Audit comment:** one per merge, naming the record path, head, base, the verdict URL and
  `minspec-sdd[bot]` as merger. A failed comment is red, as today.
- **Race with another run (decision R1 below).** On a non-2xx merge response, the lane re-reads
  the pull request. If it is merged and its merge commit carries this lane's trailer with the
  same head, the other run merged it: outcome `already-merged`, green, no comment. Anything else
  is red.

### Update and refusal (FR-9)

- `PUT pulls/<n>/update-branch` with `expected_head_sha=<head>`. The `202` reply is an
  acknowledgement only; the update counts as done when a later run sees a new head.
- `classifyUpdateResponse` reads the actual status and body. A `403`/`422` whose message matches
  an entry of `UPDATE_REFUSED_ALLOWLIST` is `refused-permission`: comment naming the response,
  close the pull request, delete its branch, and take the next candidate in the same run.
- **The allowlist ships empty.** No real refusal text is on record: the one measurement
  (2026-09-28) saw this endpoint succeed under the App token despite moved workflow files, and
  Plan makes no writes to provoke one. So every refusal is red until a real one is seen and its
  text added in a reviewed pull request. This is FR-9's stated fallback.
- **Branch delete is pinned.** Read `git/ref/heads/<head ref>`; delete only if it still points at
  the judged head and the head repo is this repo. Otherwise red, nothing deleted.
- **Race with another run (R1).** On a non-2xx update, re-read the pull request. If its head has
  changed and the new head contains the judged base tip, another run already updated it:
  outcome `updated-elsewhere`, green. A conflict (`merge conflict` in the reply, or the PR's
  `mergeable: false`) is a skip by name. Everything else (401, 5xx, rate limit, an unknown body)
  is red and closes nothing.

### The tripwire count: `countUndoneLaneApprovals` (FR-13, AC-9)

Pure over git, given the base sha and `now`:

1. Refuse a shallow repository (`rev-parse --is-shallow-repository` not `false`): error.
2. Lane merges: first-parent commits on the base whose message carries a
   `Delegated-Approval-Lane:` trailer line with a 40-hex sha. Each maps to its record path (the
   one path under `.minspec/approvals/` in `C^1..C`) and its spec id.
3. Window: first-parent commits with committer time at or after `now - 30 days`.
4. A window commit W, later than lane merge L on the first-parent line, is a candidate undo of L
   when W's message has `This reverts commit <L>` or its subject is `Revert "<L's subject>"`, or
   `W^1..W` touches L's record path.
5. A candidate undo counts when, at W, no **valid approval** for L's spec id exists anywhere
   under `.minspec/approvals/`. Valid: the record parses through `readRecord`, its `specHash`
   equals `specHash()` of the spec at its `specPath` at W, and that spec's status is neither
   `new` nor `specifying`.
6. Each L counts at most once. The result is the number of distinct L counted.

So a re-approval by anyone and a layout move (record and spec moved together under one spec id)
count 0; a deletion, a revert, and a spec removed with its record each count 1; a founder-merged
record (no trailer) is never an L; a spec edited later without touching its record is never a
candidate.

### Materialising the base tree (FR-6's open choice)

`specNotApprovable` reads config, epics and shards from a directory, and the checkout is at the
commit the workflow started on, which the lane's own merge moves past within a run. Choice:
**materialise** - `git worktree add --detach <tmp> <baseSha>` once per base sha the run judges
against, removed in a `finally`. The guard asserts `git -C <tmp> rev-parse HEAD` equals the judged
base before calling the predicate. The pure judge receives the predicate bound to that tree as a
function, so it stays free of filesystem paths.

Rejected: **wait** (refuse when the checkout is not at the judged base). After the lane's own
merge, every candidate in the same run would be refused, so FR-8's "merge, then update the next
in the same run" could never happen, and every refusal would cost another full CI round.

### Rehearsal (FR-16, AC-12)

`parseArgs` gains `--queue`, which allows no `--pr` and no `--head-sha` (runs only the lane).
Without `--merge`, every write site returns a `would-*` outcome (`would-merge`, `would-update`,
`would-close`) and calls nothing; the writes share one gate function so the test can prove it
with a stub `gh` that throws on any non-GET. The build's pull request reports one live
rehearsal, read-only, with the App token.

## Decisions (recorded alternatives, DR-086 section 4)

Choices this Plan makes that the spec left open.

- **E1. Lane switched on by the entry point, not by default in `main()`.** Rejected: always on
  (breaks AC-3), an environment toggle (needs a workflow edit). Cost: a dropped switch is silent,
  so a subprocess T0 test guards it.
- **E2. Table-driven guards for the mutants.** Rejected: source-rewrite mutants (import paths,
  parallel workers). Cost: a mutant that weakens a guard's body rather than removing the entry is
  not covered by the table mechanism; each guard's own fixtures cover its boundary instead.
- **E3. Materialise the base tree.** Rejected: wait (see above). Cost: one extra worktree per run
  that merges, a few seconds.
- **R1. A refused merge or update is re-read before it is called a failure.** Two runs racing is
  the spec's expected case ("two racing runs may spend one extra CI round"); without the re-read
  every race would turn a run red with nothing wrong. Only a re-read that proves the other run's
  result (this lane's trailer and head, or a new head containing the base) is green; anything
  else stays red per FR-9. Rejected: plain FR-9 red on every non-2xx (noise that trains readers
  to ignore red); serialising runs with a workflow `concurrency` group (a workflow edit).
- **E4. The refusal allowlist ships empty** (FR-9's own fallback; see above).
- **E5. Approval shape is screened from objects after one batched fetch**, because the list call
  cannot tell the 13 approval pull requests from the other 41 survivors (measured fact 2).

## Files

| File | Change |
|---|---|
| `scripts/lib/delegated-approval-lane.ts` | new: judge, guards, `judgeChecks`, tripwire, `verifySquash`, `laneMergeArgs`, `classifyUpdateResponse` |
| `scripts/alta-self-merge.ts` | `authorType` on `readPrFacts`; dispatch in `runOne`; run context; queue; writes; `--queue`; `main` fifth parameter; entry passes `{ lane: true }` |
| `packages/minspec/tests/delegated-approval-lane.test.ts` | new: T0 per guard, mutants, `judgeChecks`, FR-15 class fixtures |
| `packages/minspec/tests/delegated-approval-lane-tripwire.test.ts` | new: AC-9 on real git histories |
| `packages/minspec/tests/delegated-approval-lane-queue.test.ts` | new: AC-4 to AC-8, AC-10 to AC-12 through the seam with a stub `gh` |
| `packages/minspec/tests/delegated-approval-lane-entry.test.ts` | new: subprocess test of the entry point (E1) |

Unchanged, asserted by AC-2: `scripts/lib/alta-approval-only.ts`, its test, every workflow file,
`.minspec/delegations.json`, the constitution, the delegated-approval policy record (DR-086) and
the bot-merge record (DR-112). `packages/minspec/tests/alta-self-merge.test.ts` is unmodified
(AC-3).

**Machinery.** Every file above under `scripts/` is machinery, so the build pull requests carry
`machinery-review-required` and merge only under the bot-merge record's helper path (DR-112
section 3). Nothing here changes what that gate requires.

## Risks

- **A wrong approval the AI reviewer missed lands with no human look.** Accepted in DR-119; the
  tripwire bounds repeats.
- **Read cost at today's run rate** (about 16% of the App's hourly budget during a long in-flight
  period). Inside FR-14's per-run limits; re-measured by the rehearsal and after the first week.
- **A quiet repository stalls the queue.** The lane runs only on a `workflow_run` completion or a
  manual dispatch; with no pull-request CI finishing anywhere, no update starts. At 63 runs an
  hour today this is theoretical; a schedule trigger would be a workflow edit, the founder's.
- **The delegation expires 2027-01-17** (DLG-001 `reviewBy`). After that, item 7 refuses every
  candidate by name and the lane merges nothing, green. That is the designed behaviour.
- **The ruleset bypass.** The App is a `pull_request` bypass actor; if items 10 or 11 had a bug,
  GitHub might not refuse the merge (spec premise 1). Hence AC-1's mutants on both, and AC-8.

## Follow-ups (tracked)

- #3528 - `pr-drive` leaves `dlg-approve/*` to the lane once it ships (already filed).
- The stale header comment in `.github/workflows/alta-self-merge.yml` - the founder's push, per
  DR-119's "Text to change"; not this build's work.
- Lane read cost: [tasks.md](tasks.md) task 3.3 re-measures it one week after the lane goes live
  and files an issue for a per-head cache if the in-flight re-read is above 10% of the App's
  hourly core budget. No state between runs is added today, by design.
