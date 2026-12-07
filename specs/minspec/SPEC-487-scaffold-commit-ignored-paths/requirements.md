---
id: SPEC-487
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-002  # Signpost Integrity - the harness-refresh commit offer must not claim or lose files silently
aspects: [scaffold, commit-offer, gitignore, no-silent-gate, tier-0, offline, rcdd]
relates_to: [SPEC-043, SPEC-096, DR-003, "#763", "#758", "#760", "#610", "#1054", "#347"]
---

# SPEC-487: Scaffold commit offer - ignored managed paths are handled and reported, never silently stranded or dropped

Issue: #763 (harness-refresh commit offer aborts when `.claude/` is gitignored).
Related: #758 (auto-commit direction), #760 (marker-presence gate), #610 (the managed-path list),
#347 (commit scoped to scaffold paths). No decision record is needed: nothing here is hard to undo.

This spec was first drafted as `SPEC-137`. That id now belongs to a different spec on `main`
(`SPEC-137-error-log-diagnostics`), so it was renumbered to `SPEC-487`.

## Scope sentence

When a managed (scaffolded) path falls under an ignore rule, the commit offer commits everything git
can take, and tells the user which managed files it left out and why.

## Current state (checked against `origin/main` at `8482b0c9`)

Code, in `packages/minspec/src/commands/init.ts`:

- `defaultCommitter().add()` (about line 272) drops whatever `git.checkIgnore` returns, then runs one
  `git add`. `commit()` (about line 287) applies the same filter to its scoped pathspec. This filter
  arrived with #1054 (commit `6c9638058`, 2026-07-29).
- Both `catch` blocks around `checkIgnore` are empty.
- Ignored paths are dropped with no notice. `offerScaffoldCommit` lists every existing managed path
  in its prompt, and `commitOrWarn` (about line 556) then reports "committed the refreshed harness
  files", including when some were left out.
- `packages/minspec/tests/default-committer-real-git.test.ts` covers an **untracked** ignored path.
  It has no case for a tracked one.

Behaviour of plain git 2.43.0, observed in throwaway repositories:

| Case | `git check-ignore` | `git add <paths>` |
|---|---|---|
| Untracked file under `.claude/` ignore | reports it (exit 0) | exit 1, "paths are ignored" |
| **Tracked** file under `.claude/` or `.claude` ignore, modified or clean | **does not report it** (exit 1) | **exit 1, "paths are ignored"** |
| Tracked file under `.claude/*` or an exact-file ignore | does not report it | exit 0 |

- In both failing cases the other named paths are still staged before git exits 1, so no commit is
  made and the index is left partly staged.
- `git commit -m msg -- <paths>` including the tracked file succeeded, as did `git add -u` on it.
- A `!.claude/commands/minspec-*.md` negation has no effect while the parent is ignored by `.claude/`.

### Root cause

- **Mechanism.** The filter asks `check-ignore` "which paths will `git add` refuse?". The two do not
  agree: `check-ignore` consults the index and treats a tracked file as not ignored, while `git add`
  still refuses a tracked file named under an excluded **directory**. The path passes the filter,
  `add()` throws, and the whole commit is abandoned.
- **Missing gate.** No real-git test covers a tracked managed file under an ignored directory, and
  nothing checks after staging that what could be committed was staged.
- **Confidence.** The git behaviour is observed and the filter logic is read from code. I have **not**
  run `defaultCommitter` itself against this case; FR-1 does that.
- **Relation to the report.** The report's `.gitignore` held `.claude/`, and this repository tracked
  `.claude/settings.json` (a managed path) before the 2026-07-15 carve-out (#766). The #1054 filter
  came later, so the reporter most likely had no filter at all. #1054 covers the untracked half; the
  tracked half still appears open.

This repository now uses `.claude/*` with negations, so it no longer exhibits either failure. Other
projects with a `.claude/` rule still can.

## Functional requirements

- **FR-1 Reproduce first.** A failing test drives the real `defaultCommitter` against a temporary
  repository with a `.claude/` ignore rule, a tracked and modified `.claude/settings.json`, an
  untracked shim `.claude/commands/minspec-specify.md`, and trackable managed files. If it passes on
  unchanged code, stop and revise the root cause above before changing anything.
- **FR-2 Partial staging.** Every managed path git can take is committed, whatever else is ignored.
- **FR-3 Tracked files stay committed.** A managed file already in the index is included in the
  commit even when an ignore rule covers it. An **untracked** ignored file is never force-added.
- **FR-4 Visible skip.** Managed paths left out because they are ignored are reported in one notice
  that names each path, and the ignore rule when git provides it. The success message must not claim
  that all harness files were committed. When every path is left out, the message says so and why.
- **FR-5 No silent ignore check.** If the ignore check fails to run, the failure is surfaced to the
  user. It is never swallowed (see D-2 for what happens next).
- **FR-6 Trackability assertion.** After the commit, any managed path that is still dirty and was not
  reported under FR-4 is surfaced to the user as not committed.
- **FR-7 Warning at write time.** On scaffold and refresh, an untracked managed output that is ignored
  produces a warning, even if the user never accepts the commit offer. It uses its own warning kind
  and never offers "Re-scaffold (overwrite)".
- **FR-8 User ignore rules are not rewritten without consent** (subject to D-1).
- **FR-9 Scope of effect.** Nothing runs outside a project that opted in with `.minspec/`
  (SPEC-096), and no network call is added.

## Acceptance criteria

- **AC-1** (FR-1, FR-2, FR-3): in the FR-1 repository, the commit contains the trackable managed files
  and the tracked `.claude/settings.json`, and does not contain the untracked shim.
- **AC-2** (FR-4): in the same run, one notice names the shim, and no message claims everything was
  committed.
- **AC-3** (FR-2, FR-3): AC-1 holds for each of `.claude/`, `.claude` and `.claude/*`.
- **AC-4** (FR-2): with no ignore rules, commit contents and prompts are unchanged from today.
- **AC-5** (FR-5): with the ignore check forced to fail, the user sees a message.
- **AC-6** (FR-6): a managed path that is neither committed nor reported as ignored produces a message.
- **AC-7** (FR-7, FR-8): scaffold and refresh into a repository ignoring `.claude/` warn about the
  shims and leave the user's ignore rules unchanged.
- **AC-8** (#347): unrelated content the user had staged is still staged and not committed.
- **AC-9**: removing the FR-4 notice or the FR-6 check turns a test red.

## Invariants that must not break

- Core works offline; no new network call (constitution invariant 1).
- No silent gate: no swallowed error on a path that decides what is committed (invariant 2).
- Blast radius: no write outside the opted-in project, and the user's ignore configuration is theirs
  (invariant 3).
- The dedicated commit holds only scaffold paths and never falls back to an unscoped commit (#347).
- Default-branch handling (#1054) and unique branch naming (#1298) are unchanged.

## Out of scope

Auto-commit direction (#758) and the marker-presence gate (#760). Any later auto-commit under #758
must go through the same staging behaviour.

## Decisions needed (Clarify)

- **D-1: shims in a repository that ignores `.claude/`.** The issue asks MinSpec to carve them out.
  - (a) **(rec)** Warn only, and show the lines the user could add. Cost: the shims stay untracked,
    so collaborators and CI do not receive them until the user acts. This declines part of the
    issue's request.
  - (b) Rewrite `.claude/` to `.claude/*` plus negations automatically. Cost: edits a user-owned rule
    and can expose files the user meant to hide (highest invariant-3 risk). Adding a negation alone
    does not work.
  - (c) Offer (b) behind a one-time consent prompt. Cost: more UI, a persisted answer, and the same
    rewrite logic to build and test.
- **D-2: after a failed ignore check (FR-5).**
  - (a) **(rec)** Make no commit and show the error. Cost: the user commits by hand even if most
    paths were fine.
  - (b) Stage path by path and report each failure. Cost: more code, and a partial commit decided
    while git is misbehaving.
- **D-3: how often to warn (FR-4, FR-7)** in a project that ignores `.claude/` on purpose.
  - (a) **(rec)** Every time. Cost: repeated noise on each refresh.
  - (b) Allow dismissal per machine for the FR-7 warning only; FR-4 still reports. Cost: a dismissed
    warning can hide the loss of newly added managed files unless the answer is keyed to the path set.
