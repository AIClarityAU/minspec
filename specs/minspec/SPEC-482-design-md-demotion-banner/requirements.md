---
id: SPEC-482
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-009  # Team Readiness
aspects: [ux, webview, provenance, review-lane, preference, tier-0, offline, no-silent-gate]
depends_on: [DR-057, SPEC-014, SPEC-018]  # DR-057 s4 owns the decision; the hosting webview is open, see D-5
relates_to: [DR-051, DR-047, DR-033, DR-004, DR-078, SPEC-022, "#712", "#735", "#736"]
phases:
  specify: done
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# SPEC-482: design.md demotion banner - a per-repo, one-way "send plans through review" choice in the spec webview

Issue: [#736](https://github.com/AIClarityAU/minspec/issues/736), part of umbrella
[#712](https://github.com/AIClarityAU/minspec/issues/712). Rationale: DR-057 section 4
("`design.md` lane is a per-repo pref - DEFAULT authored, PROMOTE-ONLY").

## In plain terms

A plan (`design.md`) is drafted by an LLM but carries your design intent, so by default
MinSpec treats it as yours: it lands on `main` directly, where you read it in the editor.
Some repos would rather every plan get the independent AI review a pull request gives.
This spec adds a banner in the spec webview that asks, once per repo, "route plans
through review?". Saying yes is a one-way door: the banner disappears and plans from then
on go through the worktree-and-pull-request lane. There is no way, in this feature, to
send a generated doc the other way. `tasks.md` is always reviewed and never offered.

## What exists today (checked against the code)

- **No webview shows `design.md`.** The one webview panel is `SpecPanel`
  (`packages/minspec/src/views/spec-panel.ts:20`), a phase stepper whose only inbound message
  is `toggleTask` (`spec-panel.ts:158`). "View Design" opens the file in the ordinary text
  editor (`packages/minspec/src/commands/view-phase-file.ts:38`). `packages/minspec/package.json` contributes no
  `customEditors`. See D-5.
- **Nothing reads a lane preference.** `designMdLane` appears in no `.ts`, `.json` or `.sh`
  file. A search of `scripts/` and `.claude/` for `minspec/queue`, `roles/tasks.md` and
  `role:tasks` found no consumer of the phase-advance queue. Until one exists, choosing
  `generated` changes no routing. See D-6.
- **The shared config loader fails open for this key.** `loadConfig` returns all defaults on
  invalid JSON (`lib/config.ts`, the `catch` in `loadConfig`), and its merge drops `null`
  values. Reused here, a damaged file would read as `authored`, against FR-8.
- **DR-057 carries two corrections (2026-08-05).** A generated doc's pull request is held for
  a human merge, not auto-merged; and in this repo every change already reaches `main`
  through a pull request. So "route plans through review" costs a human merge per plan, and
  "main-direct" does not describe this repo's landing path.

## Scope sentence

Add (a) a per-repo `designMdLane` preference with exactly two values, `authored` (default)
and `generated`, which can only be moved from the first to the second by the feature; (b) a
banner in the spec webview that offers that move and hides itself once made; (c) the
provenance predicate reading the preference. Out of scope: the review-lane routing itself
(#735), the queue and generation role (#731, #732), any lane selector, and `tasks.md`
configurability.

## Functional requirements

- **FR-1 Preference.** A per-repo setting `designMdLane` with values `authored | generated`.
  Only a cleanly absent key or the exact value `authored` reads as `authored`; a present
  value that is not exactly `authored` or `generated` is handled by FR-8 (fails toward review). Scope: this repository only (see
  Decision D-1 for where it is stored).
- **FR-2 Banner shown.** The spec webview shows the demotion banner on a spec's `design.md`
  view iff the effective lane is `authored` and the repo is MinSpec-opted-in (`.minspec/`
  exists). It states what changes ("future plans for this repo go through a pull request
  and AI review, and you merge that pull request yourself"), says that the choice is
  recorded in a file that must be committed (FR-12), and offers two actions: **Route plans
  through review** and **Not now**. It must not claim routing that no shipped consumer
  performs (D-6). Which panel view carries it depends on D-5.
- **FR-3 Demote.** **Route plans through review** writes `designMdLane: generated`, then the
  banner is not rendered again for any spec in this repo, including after reload.
- **FR-4 Not now.** **Not now** dismisses the banner for the current session only; it
  returns next session. It writes nothing durable (see D-2 for a persistent dismissal).
- **FR-5 One-directional.** No code path shipped by this feature writes `authored` over
  `generated`. The banner offers no control to reverse. A repo that wants to revert edits
  the setting by hand (human act, visible in the diff); the feature neither prompts for nor
  assists it. (This is the DR-057 s4 safety property: a pref that can only add review.)
- **FR-6 Provenance predicate.** The classifier that DR-057 s1 keys off the filename
  convention returns: `tasks.md` -> generated always; `design.md` -> generated iff
  `designMdLane == generated`, authored iff the key is absent or `authored`; every other approvable -> authored. The
  FR-8 override takes precedence: a present-but-malformed or unrecognised preference makes
  `design.md` generated. The predicate has no input other than the filename and this
  preference.
- **FR-7 `tasks.md` not configurable.** No setting, banner, or flag can make `tasks.md`
  authored. A stored value naming it is ignored.
- **FR-8 Fail toward review.** If the preference is present but unreadable or invalid (malformed
  JSON, wrong type, or an unrecognised value such as `authored ` or `generatd`), the effective lane is `generated` and the webview says so visibly
  (no silent downgrade, invariant 2). Only a cleanly absent key or the exact value
  `authored` means `authored`; an explicit `null` is a present, invalid value. A missing config file is a cleanly absent
  key; a file that exists but cannot be read or parsed is not. The reader for this key must
  therefore not take its answer from `loadConfig`'s merged result.
- **FR-9 Offline and local.** Reading and writing the preference make no network call
  (invariant 1) and the banner works with no GitHub credential.
- **FR-10 Blast radius.** The feature does nothing in a repo without `.minspec/`
  (invariant 3): no banner, no preference write, predicate returns the shipped defaults.
- **FR-11 Takes effect on next generation.** Demoting does not rewrite or move any
  existing `design.md`; it affects only `design.md` generation requested afterwards.
- **FR-12 The choice is visibly pending until committed.** Under D-1's recommendation the
  click leaves an uncommitted edit. A worktree or dispatch session built from a commit
  without it still reads `authored`. The panel says the choice is not yet committed, and
  does not present the repo as switched until it is. The feature does not commit or push on
  its own.
- **FR-13 The write is non-destructive and fails visibly.** Writing the preference keeps
  every other key's value. If the existing file cannot be parsed, or the write fails, nothing
  is overwritten, an error is shown and the banner does not report success. (The existing
  `setCoverageMinimum` writer replaces an unparseable file with `{}` first; do not copy
  that.)

## Acceptance criteria

- **AC-1** Fresh repo, open a spec's `design.md` in the webview: banner visible. (FR-2)
- **AC-2** Click **Route plans through review**: preference reads `generated`; banner gone
  for every spec; still gone after reload. (FR-3)
- **AC-3** Click **Not now**: no file changed; banner returns in a new session. (FR-4)
- **AC-4** Property test: for every starting preference value and every sequence of banner
  actions, the shipped code never moves the effective lane `generated` -> `authored`.
  Hand edits and checking out a commit without the key are outside this property. (FR-5)
- **AC-5** Predicate table test: (`tasks.md`, any value) -> generated; (`design.md`,
  `authored`/absent) -> authored; (`design.md`, `generated`) -> generated;
  (`design.md`, malformed/unreadable/unrecognised, e.g. `generatd` or `null`) -> generated;
  (`requirements.md`, any) -> authored. (FR-6, FR-7, FR-8)
- **AC-6** Malformed preference file or unrecognised value: effective lane `generated`, visible notice shown,
  banner not offered. (FR-8)
- **AC-7** Repo without `.minspec/`: no banner and no write. (FR-10)
- **AC-8** Existing `design.md` bytes unchanged after demotion. (FR-11)
- **AC-9** The banner's write path is exercised in a test that fails if it can write
  `authored` (mutation: flip the constant, test goes red). (FR-5)
- **AC-10** After the click and before a commit, the panel states the choice is uncommitted;
  after the commit, it no longer does. (FR-12)
- **AC-11** Click with an unparseable config file or a failing write: file bytes unchanged,
  error shown, no success state. With a valid file, all other keys keep their values.
  (FR-13)

## Invariants this must not break

- Constitution 1 (offline), 2 (no silent gate: FR-8), 3 (blast radius: FR-10).
- DR-057 s4: promote-only; a free lane selector is rejected and must not appear as an
  indirect control (e.g. a hidden "revert" action, an env var, or an API parameter).
- DR-057 s5 / SPEC-022: approval ground truth remains the committed hash-matched sidecar;
  this feature relocates authoring only and never writes or reads approval sidecars.
- DR-051: human-authored approvables stay main-direct; only `design.md` moves, and only by
  the repo's explicit choice.

## Decisions needed (Clarify)

- **D-1 Where the per-repo preference lives.**
  - **(rec) `.minspec/config.json` key, committed.** Every contributor and every agent
    session sees the same lane, matching "per-repo, set by the dev", and the change shows
    up in review. Cost: it is a repo-visible edit that needs a commit, and one dev's click
    changes the lane for the whole team (fine in solo mode, DR-076; revisit under a future
    team mode). It also is not in effect until committed (FR-12).
  - `.minspec/preferences.json` (gitignored). This is where DR-078 section 1 puts a
    developer's own standing consent, and a banner click writing it would match that. Cost:
    it is per developer and per clone, so fresh worktrees, dispatch sessions and CI do not
    see it and read `authored`, the unsafe direction. The recommendation treats the lane as
    shared repo policy, not personal consent; please confirm that reading of DR-078.
  - VS Code workspace setting (`.vscode/settings.json`). Familiar UI, but agents and the
    dispatch scripts do not read it, so the review-lane router (#735) could not honour it.
  - `workspaceState` (local, uncommitted). No file churn, but per-machine, invisible to
    CI/agents, and a lost workspace silently reverts to `authored` - the unsafe direction.
  **Recorded selection:** a committed `.minspec/config.json` key; approving this spec also confirms the reading of DR-078 the option asks to have confirmed (lane = shared repo policy, not personal consent) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **D-2 Persistence of "Not now".** Session-only as written in FR-4 **(rec)** - cost: the
  banner nags each session until chosen. Alternative: a persisted "dismissed" flag - cost:
  a second piece of state, and a dismissed banner is easy to forget the repo ever had the
  option.
  **Recorded selection:** session-only "Not now", as FR-4 is written - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **D-3 Should the drain consumer (#735) read this key directly or via the FR-6 predicate?**
  Via the predicate **(rec)** - one reader, so the two cannot disagree; cost: the shell
  dispatch scripts need a small shared helper or a generated flag file, which is a
  `scripts/` change in #735, not here.
  **Recorded selection:** via the FR-6 predicate - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **D-4 Reverse path.** FR-5 says hand-edit only. Alternative: a palette command to
  revert. Rejected here because it is exactly the lane-selector DR-057 refuses; listed so a
  human can overrule knowingly.
  **Recorded selection:** hand-edit only, as FR-5 is written; no revert command - the option the spec's own text recommends ("Rejected here because it is exactly the lane-selector DR-057 refuses"), copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

- **D-5 Which webview carries the banner.** The issue says "the spec webview", and no view
  of `design.md` exists in one.
  - **(rec) The existing `SpecPanel`, on any spec it shows**, because the preference is
    per repo, not per document. Cost: the banner does not appear where `design.md` is read
    today (the text editor), so a dev may never see it.
  - `SpecPanel` only for specs that already have a `design.md`. More relevant; cost: a repo
    cannot choose before its first plan is written.
  - Wait for the custom editor (SPEC-018). The banner would sit on the document itself; cost:
    the feature is blocked on an unbuilt surface.
  Under the recommendation, FR-2 and AC-1 read "any spec shown in the panel".
  **Recorded selection:** the existing `SpecPanel`, on any spec it shows - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **D-6 When the banner ships, given nothing honours the choice yet.**
  - **(rec) Ship it only with, or after, a consumer that reads the predicate (#735).** Cost:
    this issue waits on that one.
  - Ship now, with wording that says the choice is recorded and takes effect once routing
    exists. Cost: a control that visibly does nothing for an unknown period.
  Also confirm what "future `design.md`" covers: only drain or agent generation **(rec)**, or
  also an interactive `/plan` run. Cost of the recommendation: a plan written by `/plan` in
  your own session is not rerouted. The role found for doc generation
  (`scripts/roles/tasks.md`) produces `tasks.md` only.
  **Recorded selection:** ship only with, or after, a consumer that reads the predicate (#735); "future `design.md`" covers drain or agent generation only - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **D-7 `plan.md` in spec-kit layouts.** "View Design" treats `plan.md` as the design
  document, but DR-057 keys on the name `design.md`. **(rec) Cover both names under the one
  preference** - cost: widens DR-057's filename rule, and FR-6 and AC-5 gain a `plan.md`
  row. Alternative: `design.md` only - cost: in a spec-kit repo the banner promises review
  for plans that are never routed, so it would have to be hidden there.
  **Recorded selection:** cover both `design.md` and `plan.md` under the one preference - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

## Out of scope / follow-ups

Review-lane routing and PR terminal (#735); queue (#731); generation role (#732).
Design generation and lane routing have no owner in this spec. Whether #735 (written around
the generated-doc pull request terminal) covers reading `designMdLane` for `design.md` is
unverified; the publishing step should confirm it on that issue, or file one, once D-6 is
answered.
