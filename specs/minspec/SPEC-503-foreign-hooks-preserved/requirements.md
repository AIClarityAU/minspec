---
id: SPEC-503
type: requirements
status: planning
tier: T3
product: minspec
epic: EPIC-006  # Trust, Consent & Supply Chain - Initialize must not silently switch off checks a project already relies on
aspects: [git-hooks, core-hooksPath, consent, harness, co-existence, no-silent-gate, windows]
relates_to: ["#2406", "#2393", DR-037, DR-066, DR-100, SPEC-063, SPEC-096, SPEC-136, SPEC-210, SPEC-391]
# Only new files are declared. Files this spec MODIFIES (not owns), listed in a comment so the
# spec-gate does not freeze them while this spec is unapproved (#3234):
# packages/minspec/src/lib/scaffold.ts, packages/minspec/src/commands/init.ts,
# packages/minspec/src/lib/template-registry.ts, packages/core/src/operations.ts,
# packages/minspec/README.md
implements: [packages/minspec/src/lib/hooks-takeover.ts, packages/minspec/tests/hooks-takeover.test.ts]  # both NEW
phases:
  specify: done
  clarify: done
  plan: in-progress
  tasks: pending
  implement: pending
---

# SPEC-503: Initialize must not silently switch off a project's existing git hooks

> **SPECIFICATION ONLY.** Nothing described here is built. Each question under
> [Decisions needed (Clarify)](#decisions-needed-clarify) carries an agent-recorded copy of
> the recommended option. No human chose them; approving this spec ratifies them.

Issue: [#2406](https://github.com/AIClarityAU/minspec/issues/2406). Extends the activation
step of [DR-037](../../../docs/decisions/DR-037.md) (scaffold editor-independent git hooks),
which says what to write and is silent about a value already in use. No new DR: every choice
here can be reverted in under a day.

## In plain terms

Git runs hooks from one folder only. Initialize points that folder at `.minspec/hooks`. Any
hooks the project ran from somewhere else (lint-staged, commitlint, a team gate, Git LFS)
stop running, and neither git nor MinSpec says so. After this change MinSpec looks first. If
other hooks are in use it changes nothing until the person chooses: run both, or keep theirs.

## What was measured

Code read in this worktree at `5573b44c`:

- `ensureHooksPath` (`packages/minspec/src/lib/scaffold.ts:1133-1157`) reads
  `git config --local core.hooksPath` and writes `.minspec/hooks` whenever the value differs.
- It has three callers:
  - Initialize, through `generateHarnessFiles` (`scaffold.ts:1827`).
  - Refresh, through `refreshHarnessFiles` (`scaffold.ts:2047`).
  - The headless `activate` operation, which calls `ensureHooksPath`
    (`packages/core/src/operations.ts:259`).
- On success `activate` reports the old value as `previous`, with outcome `pass`
  (`packages/core/src/operations.ts:264`).
- MinSpec scaffolds two git hooks, `pre-commit` and `commit-msg`
  (`packages/minspec/src/lib/template-registry.ts:3160-3175`).
- The README states that the setting is replaced (`packages/minspec/README.md:108`).

Run in a throwaway repository, git 2.43.0 on Linux:

- With `core.hooksPath` **unset** and an executable `.git/hooks/pre-commit`, that hook runs.
  After the local value is set to `.minspec/hooks`, it no longer runs.
- With a **global** `core.hooksPath`, the global hook runs and `git config --local` reads
  empty. After the local value is set, the global hook no longer runs.

So the loss is wider than the issue states. "No local value" does not mean "no hooks in use".

Not verified here: that Husky's install step sets `core.hooksPath` back to its own folder each
time it runs, and the behaviour of any of this under Git for Windows. See FR-8 and FR-10.

## Root cause

**Mechanism:** the producer treats every value other than its own as "unset", and reads only
the local config key, not the hooks git would actually run. **Missing gate:** nothing asserts
that hooks which ran before Initialize still run after it, or that the person agreed to stop
them. I found no test that starts from another hooks folder.

## One-Sentence Scope

Before MinSpec points git at `.minspec/hooks`, detect hooks already in use, change nothing
without an explicit choice, and offer to run both.

## Definitions

- **Previous folder:** the folder git would run hooks from today, whatever sets it (local,
  worktree, global or system config, or the default `.git/hooks`).
- **Ours:** the previous folder resolves to this work tree's `.minspec/hooks`, however the
  value is spelled (relative, `./` prefix, absolute, either path separator).
- **Foreign hooks in use:** the previous folder is not ours, and either `core.hooksPath` is
  set to a non-empty value at any level, or the default folder holds a hook git would run
  (`.sample` files do not count).

## Functional Requirements

- **FR-1 (one detector).** One offline predicate answers `ours`, `none`, `foreign` (with the
  value, the config level it came from, and the hook names found) or `unknown`. Every caller
  of FR-2 to FR-9 uses it. `unknown` (git failed to answer) is never treated as `none`.
- **FR-2 (never replace without a choice).** MinSpec writes `core.hooksPath` only when the
  answer is `none` or `ours`, or when the person has chosen "run both" (FR-4). In `foreign`
  and `unknown` it leaves every git config value and every foreign file as it was. This holds
  for Initialize, Refresh, unattended refresh (SPEC-391, silent harness refresh), the headless
  `activate` operation, and any later caller. The rule lives in the producer, so a new caller
  gets it by default.
- **FR-3 (ask).** In the editor, Initialize and a user-run Refresh that find foreign hooks
  show one non-modal prompt after the files are written. It names the previous folder and the
  hooks found, and offers **Run both** and **Keep mine**. Dismissing it counts as no choice
  and writes nothing. No path where nobody can answer shows a prompt or assumes a choice.
- **FR-4 (run both).** On "Run both", MinSpec records the previous folder in this clone's
  local git config, then points `core.hooksPath` at `.minspec/hooks`. From then on, for
  **every** hook name present in the previous folder (not only `pre-commit` and
  `commit-msg`), that hook still runs:
  1. with the same arguments, standard input and working directory git gave;
  2. before the MinSpec checks of the same name, so those checks see what will be committed;
  3. with its non-zero exit stopping the git operation, as it did before.
  A MinSpec failure also still stops it. MinSpec's bypass variable (`MINSPEC_GATE_OFF`)
  skips MinSpec's checks only, never the previous hook.
- **FR-5 (shims are safe to commit).** Anything written under `.minspec/hooks/` to chain
  carries no machine path. It reads the recorded folder from local git config at run time. In
  a clone with no record it does nothing and succeeds. A recorded folder that is missing, or
  a previous hook that cannot be started, produces a visible message naming it and stops the
  operation (DR-066, no silent gate). A file MinSpec did not write is never overwritten; if
  one already holds a needed name, "Run both" is not performed and MinSpec says why.
- **FR-6 (never chain to itself).** The recorded folder is never ours. Repeating Initialize,
  Refresh or the choice neither replaces the record with `.minspec/hooks` nor runs any hook
  twice.
- **FR-7 (keep mine, and no repeat nagging).** "Keep mine" writes no `core.hooksPath` and is
  remembered in this clone's local git config, so later runs do not prompt again. Every
  Initialize, Refresh and `activate` that leaves foreign hooks in charge says plainly that
  MinSpec's local hooks are **not running** here and which checks that removes. It does not
  claim CI covers them unless the CI workflow is present and the check is known to gate. The
  person can choose again from the Command Palette.
- **FR-8 (the setting moves after "Run both").** Something else may set `core.hooksPath`
  away from `.minspec/hooks` later (a hook manager re-installing, for example). On the next
  Refresh: if the new value is the recorded folder, the recorded choice still covers it, so
  MinSpec re-applies it and says that it did. If it is any other folder, MinSpec writes
  nothing, keeps the record, reports it and asks again (FR-3).
- **FR-9 (headless `activate`).** With foreign hooks in use, `activate` does not write, and
  does not report `pass`. Its result names the previous folder and why nothing changed. It
  offers no flag or argument that replaces foreign hooks without chaining.
- **FR-10 (Windows).** Chaining works with the `sh` shipped in Git for Windows, including
  paths with spaces. Shim files get the same LF pinning in `.gitattributes` and the same
  executable bit in the index as the existing hooks.
- **FR-11 (statements match behaviour).** The README sentence at `README.md:108`, the
  uninstall note beside it and the shipped hooks guidance are updated to describe FR-2 to
  FR-7. The uninstall note tells a "Run both" project to restore the recorded folder, not
  only to unset the setting.

## Acceptance criteria

Each is a behaviour test on a real git repository that makes a real commit. Hooks prove they
ran by writing a marker. AC-1 must be seen to fail on the unfixed code.

- **AC-1.** `core.hooksPath=.husky` with a `pre-commit`: after Initialize with no choice made,
  the value is unchanged and the hook still runs. Same after Refresh.
- **AC-2.** Unset value with `.git/hooks/pre-commit`: same result. So for a global
  `core.hooksPath`.
- **AC-3.** Control: a repository with only `.sample` hooks and no value is pointed at
  `.minspec/hooks` with no prompt, as today. So is one already set to `./.minspec/hooks`.
- **AC-4.** "Run both": on one commit the previous `pre-commit` and MinSpec's both run, in
  that order. A failing one of either blocks the commit. `MINSPEC_GATE_OFF=1` still runs the
  previous one.
- **AC-5.** "Run both" with a previous `pre-push` and `commit-msg`: both run; `pre-push`
  receives the same arguments and standard input as it did before.
- **AC-6.** A second clone of the committed result, with no record, commits normally.
- **AC-7.** Recorded folder deleted: the commit stops with a message naming it.
- **AC-8.** "Keep mine", then Refresh twice: no prompt, value unchanged, the not-running
  statement appears each time.
- **AC-9.** `activate` on a foreign value: config unchanged, outcome is not `pass`.
- **AC-10.** AC-1, AC-4 and AC-5 pass on Windows with Git for Windows, in a previous folder
  whose path contains a space. If no Windows job exists
  ([#2405](https://github.com/AIClarityAU/minspec/issues/2405)), this is a recorded manual
  run before release, and is not reported as verified without one.

## Invariants this must not break

- **Constitution 1 (offline).** Detection and chaining read local files and config only.
- **Constitution 2 (no silent gate).** Neither the project's hooks nor MinSpec's may go inert
  without a message. `unknown` never passes for "safe to write".
- **Constitution 3 (blast radius).** Writes stay `--local`, in a folder with `.minspec/` that
  is the top of its own work tree (`isOwnGitRoot`). Global and system config are read, never
  written. Files in the previous folder are never edited, moved or deleted.
- **Initialize still succeeds.** A hooks problem never fails Initialize or Refresh; it is
  reported.
- **DR-037.** A project with no other hooks gets exactly today's behaviour.

## Effect on other specs

- **SPEC-136 (headless core), FR-5 and FR-6.** `activate` gains a case where it declines
  (FR-9). It still writes at most git configuration. The record in FR-4 is a second local
  config value, so FR-6's "one value" wording needs an amendment if `activate` ever writes it;
  this spec does not have `activate` write it.
- **SPEC-210 (armed-hooks witness).** Its warning gives
  `git config core.hooksPath .minspec/hooks` as the fix, and its notes call the overwrite out
  as a separate issue (this one). When foreign hooks are in use, that command recreates this
  defect. Whichever ships second must make the witness use FR-1 and, in that case, point to
  the choice instead of the command. A kept-mine clone is still reported as unarmed.
- **SPEC-063 (clean uninstall).** Uninstall should restore the recorded folder.

## Out of scope

- Repairing projects where an earlier version already replaced the value. The old value was
  not stored, so there is nothing reliable to restore.
- Integrating with particular hook managers (editing `.husky/`, `lefthook.yml`,
  `.pre-commit-config.yaml`). Detection is by what git would run.
- Adding MinSpec's checks *into* the project's own folder.

## Decisions needed (Clarify)

- **D1. What should happen when other hooks are in use?**
  - **(a) Detect and ask: run both, or keep mine (rec).** Both sets of checks can survive.
    Cost: a new prompt in Initialize, and new chaining code that must work under Git for
    Windows.
  - (b) Never write, only warn. Much smaller to build. Cost: MinSpec's hooks are inert in
    exactly the projects that already care about hooks, until someone chains by hand.
  - (c) Ask, then replace. Cost: still switches the project's checks off, now with a click.

  **Recorded selection:** (a), the (rec) option, which is also the issue's recommendation. An
  agent copied it; no human chose it.
- **D2. Which hooks does "run both" carry over?**
  - **(a) Every hook name found in the previous folder, at the time of the choice and on each
    Refresh (rec).** Nothing that ran before is lost. Cost: extra files under
    `.minspec/hooks/`, and a hook added to the previous folder later does not run until the
    next Refresh (Refresh and the FR-7 messages must say so).
  - (b) Only `pre-commit` and `commit-msg`. Cost: `pre-push` and others (Git LFS uses them)
    still stop silently.
  - (c) A shim for every hook name git knows. Picks up later additions. Cost: many files in
    every chaining repo, and some hook names change git behaviour merely by existing (I
    believe `push-to-checkout` and `proc-receive` do; unverified).

  **Recorded selection:** (a), the (rec) option. An agent copied it; no human chose it.
- **D3. Do hooks found only in `.git/hooks` or a global folder count as foreign?**
  - **(a) Yes (rec).** Measured above: they stop running too. Cost: people with a leftover
    local hook or a machine-wide hooks folder also see the prompt.
  - (b) Only a local `core.hooksPath`, as the issue words it. Fewer prompts. Cost: the same
    silent loss remains for the other two cases.

  **Recorded selection:** (a), the (rec) option. An agent copied it; no human chose it.

## Traceability

- Issue: #2406. Surfaced by #2393 (listing text). DR-100 (publishing preconditions) lists
  #2406 as not a precondition. SPEC-096 (opt-in marker) names it as out of its scope.
- Decisions: DR-037 (hook harness), DR-066 (no silent gate).
