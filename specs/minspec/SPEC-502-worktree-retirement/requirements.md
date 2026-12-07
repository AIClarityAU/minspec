---
id: SPEC-502
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-009  # Team Readiness — concurrent-session worktree lifecycle; sibling of SPEC-385
aspects: [worktree, git-hygiene, retirement, presence, silent-gate, tier-0]
relates_to: [SPEC-385, SPEC-467, SPEC-044, SPEC-026, DR-051, DR-065, "#2159", "#177", "#168", "#1199", "#1259"]
implements: none
implements_reason: >-
  Specify phase only. Nothing described here is built.
phases:
  specify: in-progress
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# SPEC-502: Retiring worktrees — report every attached worktree, remove the ones that hold nothing

> **SPECIFICATION ONLY.** Nothing is built by the dispatch that produced this. Requirements
> are written under each question's recommended option in
> [Decisions needed (Clarify)](#decisions-needed-clarify). No decision there is closed.

Materializes **[#2159](https://github.com/AIClarityAU/minspec/issues/2159)** — *nothing
retires worktrees*.

## One-Sentence Scope

A repo script that classifies every attached worktree offline, says so at session start, and,
only when explicitly invoked with `--apply`, removes the worktree directories that provably
hold nothing — never a branch.

## Problem

Measured on this repository on 2026-12-03 (UTC), from inside the agent container, at
`origin/main` `5573b44c`:

| measure | issue #2159 | now |
|---|---|---|
| attached worktrees (`git worktree list --porcelain`) | 90 | 143 |
| under `/tmp/` (includes any live agent worktrees) | 2 | 28 |
| under `.claude/worktrees/` | 6 | 0 |
| detached HEAD | 14 | 27 |
| detached HEAD whose commit no ref contains | not measured | 9 |
| non-empty `git status --porcelain` | not measured | 16 |
| clean and HEAD an ancestor of `origin/main` | not measured | 35 |

The last row is **not** a removable count: it ignores ignored files and live sessions, and a
worktree created a minute ago also matches it.

**Root cause.** Creating a worktree is automated (`scripts/new-worktree.sh`, dispatch), but
retiring one is not. `new-worktree.sh` leaves removal as a comment and a printed hint. No
check reports the accumulated set. The three specified remedies do not close this:

| existing work | what it covers | what it leaves | state |
|---|---|---|---|
| [SPEC-385](../SPEC-385-prune-merged-worktrees/requirements.md) | extension command, run by hand; removes a merged worktree and its branch | does not run unprompted; dispatch-side tooling is out of its scope; missing directories not addressed | approved, planning; `packages/minspec/src/lib/prune-worktrees.ts` does not exist |
| [SPEC-467](../SPEC-467-dispatch-worktree-branch-reaper/requirements.md) | `agent/issue-*` branches and worktrees under the dispatch base directory | every other worktree, including session worktrees | specifying |
| [SPEC-044](../SPEC-044-coordinated-self-completing-sessions/requirements.md) FR-5 | prune on session exit | a killed session runs no trap | `tasks.md` Slice 4 (auto-wrapup on exit) marked PENDING |

Ignored entries (`git status --porcelain --ignored`, the `!!` rows), counted across
the non-primary worktrees the same day: `node_modules` 115, `out` 50, `.agent.log` 27,
`scripts/hooks/__pycache__/` 22, `.review-signals.json` 22, `.agent-summary.md` 22, then a
tail of one or two each. So agent leftovers will keep a sizeable share of dispatch worktrees
`unsaved`; those are SPEC-467's to retire.

## Key distinction: removing a worktree is not deleting a branch

`git worktree remove` deletes a directory and its worktree record. A checked-out branch and
its commits survive, and `git worktree add` brings the directory back. So retiring a
worktree needs no answer to "is it merged?", and therefore no forge call and no squash-merge
detection. It needs only: nothing in the directory is unsaved, the commit at HEAD stays
reachable, and nobody is using it. Branch deletion stays with SPEC-385 and SPEC-467.

## Functional requirements

- **FR-1 (enumeration).** Read every record from `git worktree list --porcelain`. The primary
  checkout is never classified for removal. The output states the total, and the number of
  rows equals the total minus the primary.
- **FR-2 (one class each, first match wins).**

  | # | class | test | `--apply` |
  |---|---|---|---|
  | 1 | `unreadable` | any read needed below fails or times out | keep |
  | 2 | `locked` | git reports the worktree locked | keep |
  | 3 | `missing` | the directory is not visible to this process | keep |
  | 4 | `managed` | owned by another mechanism: under the dispatch base directory, the drain run directory, or `.claude/worktrees/`; or the worktree the script runs from | keep |
  | 5 | `in-use` | FR-4 | keep |
  | 6 | `unsaved` | FR-3 | keep |
  | 7 | `only-copy` | detached HEAD, and its commit is neither an ancestor of `origin/<default>` nor contained in a local branch or tag | keep |
  | 8 | `recent` | activity within the idle floor (Q5) | keep |
  | 9 | `retirable` | none of the above | **remove** |

  A remote-tracking ref other than `origin/<default>` does not save a detached commit from
  class 7: a later pruning fetch can drop it.
- **FR-3 (`unsaved`).** Any of: a staged, modified or untracked file; a merge, rebase,
  cherry-pick, revert or bisect in progress; an ignored path outside the disposable list
  (`node_modules`, `out`, `dist`, `coverage`, `*.tsbuildinfo`, `__pycache__`,
  `.claude/.session-scope`, and `.minspec/sessions/` when it holds no live record). `.env*`, `.agent-summary.md` and `.review-signals.json` are not
  disposable, nor is `.agent.log`. Ignored files count because `git worktree remove` deletes them without
  `--force`. Submodule contents that cannot be inspected are `unsaved`.
- **FR-4 (`in-use`).** Either the sanctioned occupancy predicate
  (`drain-inbox.sh --checkout-occupied`, DR-065) does not answer `dormant`, or a process
  visible to this one has its working directory inside the worktree. The predicate is not
  re-derived. Neither witness sees a session in another container or on the host that writes
  no presence record, which is why FR-2 class 8 exists as well.
- **FR-5 (annotations).** Every row shows path, branch or `detached`, HEAD, class and reason.
  It also shows, where true:
  - `volatile`: the path is under `/tmp/`. A `volatile` row that is `unsaved` or `only-copy`
    is listed first, because a container restart can destroy it.
  - `merged` (ancestor of `origin/<default>`) or `merge not proven offline`. Informational
    only; it never changes the class.
  - For `missing`: whether the recorded HEAD is contained in a branch or tag. The wording is
    "not visible here", never "deleted": the directory may exist on the host or in another
    container.
- **FR-6 (session-start line).** The repository's session-start hook prints one line: total,
  count per class, count of volatile at-risk rows, and the command for the full report. The
  hook has a fixed time budget and never blocks the session. If the scan does not finish, the
  line says so and gives no counts presented as complete. If the line is built from a cached
  scan, it states the scan's age. A failed scan prints a failure line, never silence.
- **FR-7 (report is read-only).** Without `--apply`, no ref, index, worktree record or file
  in any worktree changes. Status reads use `git --no-optional-locks`. No network call is made.
- **FR-8 (`--apply`).** For each `retirable` row, re-run every test of FR-2 immediately
  before removal, then run `git worktree remove <path>` with no `--force`. Never delete a
  directory directly, delete a branch, or run `git worktree prune`. Log path, branch and HEAD
  of each removal, plus the `git worktree add` command that restores it. A failed removal is
  reported, the rest continue, and the exit status is non-zero. `--apply` is never run by a
  hook, timer or loop.
- **FR-9 (cost bound).** The full scan reports progress and applies a per-worktree time limit.
  A worktree that exceeds it is `unreadable`. One slow worktree never hides the others.

## Acceptance criteria

- [ ] On a fixture with one worktree per FR-2 class, each row shows that class, and `--apply`
      removes exactly the `retirable` one. Every branch still exists. (FR-2, FR-8)
- [ ] A clean worktree holding only an ignored `.env.local` is `unsaved`; one holding only
      `node_modules` is not. (FR-3)
- [ ] A detached worktree with a commit no ref contains is `only-copy` and survives
      `--apply`. (FR-2)
- [ ] A just-created clean worktree is `recent`, not `retirable`. (FR-2, Q5)
- [ ] A missing-directory record survives `--apply`. (FR-8)
- [ ] A worktree that gains a file between the report and the removal is kept. (FR-8)
- [ ] An errored occupancy predicate or failed `git status` keeps the worktree and names the
      failed read. (FR-2, FR-4)
- [ ] With the scan forced past its budget, the session-start line says it is incomplete and
      the session still starts. (FR-6)
- [ ] A report run leaves every index file and the worktree list unchanged, and works with the
      network unplugged. (FR-7)

## Invariants this must not break

- **Never destroy the only copy of work.** This outranks cleanup completeness. Anything not
  proven is kept.
- **Offline** (constitution invariant 1): no network call anywhere in this feature.
- **No silent gate** (invariant 2): errors, timeouts and skipped rows are printed; no
  `|| true` around a signal.
- **Blast radius** (invariant 3): repository tooling under `scripts/` for this repository
  only. Nothing ships to adopters, and no other repository's worktrees are touched.
- **Never move a shared HEAD** (DR-065, DR-051): the script moves none.
- SPEC-385's and SPEC-467's contracts are unchanged.

## Out of scope

Branch deletion, local or remote. PR or forge lookups. Changing where worktrees are created.
A scheduled or unattended removal. An extension command (SPEC-385). Salvaging or committing
unsaved work.

## Decisions needed (Clarify)

- **Q1 (OPEN) — report only, or may the script remove?**
  - (a) **(rec)** Report, plus `--apply` for `retirable` rows, run explicitly by an agent
    session or a person. Cost: FR-3 and FR-4 must be right every time, and FR-4 cannot see
    every live session; a wrong removal breaks that session's working directory. This departs
    from the issue's recommendation. The reason is that a report alone leaves the founder's
    job unchanged, and keeping branches makes removal cheap to undo.
  - (b) Report only, printing the removal command per row (the issue's recommendation).
    Cost: the count falls only if someone acts.
  - (c) Remove automatically from the drain loop. Cost: unattended deletion with the FR-4
    blind spot.
- **Q2 (OPEN) — new script, or widen SPEC-385?**
  - (a) **(rec)** A repository script, separate from SPEC-385. Cost: two classifiers of
    worktree safety that can drift.
  - (b) Amend SPEC-385 to add this. Cost: stales an approval, and the removal then needs a
    person in the editor.
  - (c) Close #2159 as covered by SPEC-385 and SPEC-467. Cost: nothing reports the set
    unprompted.
- **Q3 (OPEN) — where does the report surface?**
  - (a) **(rec)** One line at session start plus the full report on demand. Cost: startup
    time, and a line that many concurrent sessions each read and may each ignore.
  - (b) On demand only. Cost: another report nobody runs.
  - (c) A GitHub issue kept up to date. Cost: needs the network, and paths are machine-local.
- **Q4 (OPEN) — SPEC-385's detached-HEAD rule.** SPEC-385 OQ-4 offers removal of a detached
  worktree gated only on clean and presence. By that text, a commit that no ref contains
  could be left unreachable. Nine detached worktrees here are in that state (clean or not).
  - (a) **(rec)** Amend SPEC-385 before it is built, adding the FR-2 class 7 test. Cost: its
    approval goes stale and must be given again.
  - (b) Leave it. Cost: a path to losing commits ships in the extension.
- **Q5 (OPEN) — the idle floor for `retirable`.** Activity means the newest modification time
  of the worktree's HEAD, index and directory.
  - (a) **(rec)** 24 hours. Cost: today's finished worktrees wait a day, and an idle live
    session older than that is protected only by FR-4.
  - (b) 7 days. Cost: the set stays several times larger.
  - (c) None. Cost: fresh worktrees look finished.

## Risks & Mitigations

| risk | mitigation | residual |
|---|---|---|
| Removing under a live session that FR-4 cannot see | idle floor; re-check before removal; branch kept | an idle session in another container |
| An ignored file that matters sits inside a disposable directory | list is short and explicit | a hand-edited file under `dist/` is lost |
| Little is `retirable` because ignored files are common | report names the blocking paths so the list can be reviewed | the count may fall slowly |
| A full scan is slow (an `--ignored` status pass over all worktrees ran past 120 s on 2026-12-03) | FR-6 budget and cache; FR-9 per-worktree limit | the session-start counts can be stale |

## Follow-ups (tracked)

- Q4's SPEC-385 amendment: tracked by this question until it is answered.
- `scripts/drain-inbox.sh` runs a repository-wide `git worktree prune` when it recreates its
  run directory. That drops records of directories it cannot see, including a detached
  record holding the only pointer to a commit. Not covered by this spec; **no issue is filed
  yet** (this dispatch cannot reach GitHub).
