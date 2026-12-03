---
id: SPEC-068
type: tasks
# tier lives on requirements.md, the single tier-carrying approvable. A tier on a sibling
# document is read by spec-gate.py as a second, unapproved spec. (SPEC-068 is T4.)
# status and phases mirror requirements.md. This file has no approval record of its own:
# only requirements.md is signed, so these two fields describe and never seal.
status: planning
product: minspec
epic: EPIC-006  # Trust, Consent & Supply Chain - "marker-bounded updates that never surprise-write"
relates_to: [DR-092, DR-089, DR-066, SPEC-043, SPEC-063, "#1095", "#3269"]
phases:
  specify: done
  clarify: done
  plan: in-progress
  tasks: pending
  implement: pending
---

# SPEC-068 - Tasks

The order below is the order of work. Each task is one pull request, ends with the full
suite green, and names the requirement IDs it satisfies, the files it touches and the test
that proves it. The plan is [design.md](design.md); the contract is
[requirements.md](requirements.md), which no task edits.

Every backticked path in this file is a file a task edits or creates. Files a task only
reads are named in prose. Paths not in requirements.md's `implements:`/`affects:` are
listed with their reason in design.md, *Files*.

Shared rules for every task:

- Write the test first and see it red against the code before the task's change (T0 before
  implementation). Quote the red output in the pull request body.
- Every new check has a negative control in the same test that shows it can go red.
- No rule is restated. A second call site calls the function named in design.md; it never
  copies its body.
- Run the task's test file, then `npx vitest run`, `npm run lint`, `npm run typecheck` and
  `npm run validate` before calling a task done. CI runs `npx vitest`, never `npm test`, so
  nothing may rely on a `pretest` hook.
- Main is safe after every task. Until task 12 (turn the hold on), refresh and re-scaffold
  hold nothing unless the caller passes `enforceDirection: true`. Only tests pass it, and
  task 12 deletes it.
- An existing test changes only in the task that names it. Any other existing test that goes
  red means the task is wrong, not the test.
- Tests that need `ahead` replace only the `TEMPLATE_EPOCH` export with 5 and keep the
  module's other exports (design.md, *The verdict*).
- A task that touches `.github/` is review machinery: its pull request needs a human or
  DR-112 bot merge, not auto-merge.

## 1 - The constants and the corpus digest (FR-1, FR-9)

- [ ] **1.1** `packages/minspec/src/lib/harness-provenance.ts` - `TEMPLATE_EPOCH = 1`,
  `TEMPLATE_EPOCH_DIGEST`, `TemplateCorpus`, `liveTemplateCorpus()`,
  `templateCorpusDigest()` and `checkTemplateEpoch()` exactly as design.md, *The constants
  and the digest*. The digest value is computed by running the function, never typed.
- [ ] **1.2** `packages/minspec/tests/harness-provenance.test.ts` - the live corpus passes;
  a corpus with one Markdown section hash changed fails with a message naming both digests
  and `TEMPLATE_EPOCH + 1`; the same for one managed-region entry and for the AGENTS slash
  section; reordering object keys does not change the digest; the layout case (each
  constant alone on one line in `export const NAME = value;` form, adjacent) reads the
  module's source text.
  *Done when:* every case is green, and each failing-corpus case is red when its mutation is
  removed from the fixture (proving the fixture, not the default, drives it).

## 2 - The validate gate (FR-2, INV-4)

- [ ] **2.1** `scripts/validate-frontmatter.ts` - Rule 31: call `checkTemplateEpoch()` and
  `fail()` with its message when `!ok`. A thrown error is reported as a failure naming the
  rule, never caught silently (the Rule 12 shape).
  *Done when:* `npm run validate` passes on the branch; in a scratch copy of the worktree,
  editing one line of `CLAUDE_MD_TEMPLATE` in `template-registry.ts` makes `npm run
  validate` exit non-zero with the Rule 31 message, and the pull request quotes that output.
  The vitest case from 1.2 is the second required-check witness (CI `test` job); `lint`
  runs this rule.

## 3 - The record and the verdict (FR-3, FR-4, INV-2, INV-6)

- [ ] **3.1** `packages/minspec/src/lib/harness-provenance.ts` - `HarnessProvenance`,
  `ProvenanceRead`, `readHarnessProvenance`, `writeHarnessProvenance`, `DirectionVerdict`,
  `decideDirection`, `holdsWrites`, per design.md, *The record* and *The verdict*.
- [ ] **3.2** `packages/minspec/tests/harness-provenance.test.ts` - the verdict table
  (ahead, level, behind; unknown for absent, invalid JSON, a JSON array, `templateEpoch`
  as a string, `0`, `-1`, `1.5`, `2**53`); a record lacking `writtenBy` is still `present`;
  `writeHarnessProvenance` round-trips through `readHarnessProvenance`; it throws
  `NotOptedInError` and writes nothing in a folder with no `.minspec/`; and
  `.minspec/harness-provenance.json` is in neither `MINSPEC_GITIGNORE_ENTRIES` nor the set
  `untrackDeclaredMachineLocalPaths` removes.
  *Done when:* all green.

## 4 - The merge hold, not yet used (FR-4, FR-8, INV-1, INV-3, DQ-3)

- [ ] **4.1** `packages/minspec/src/lib/merge-refresh.ts` - `mergeFile` gains
  `options?: { holdReplacements?: boolean }`, default `false`, and the result gains the
  optional `directionHeld`, absent unless the option is set. Implement the section
  comparison, the returned text, the layout flag and the manifest rule exactly as design.md,
  *The hold, at each write path*. No other branch changes its decision. No production code
  passes the option until task 7 (the hold in refresh, switched off), which is also the first
  to read the field.
- [ ] **4.2** `packages/minspec/tests/harness-refresh-direction.test.ts` - with the option
  set:
  - a proven-unmodified section whose template differs is kept and reported;
  - **blank runs:** the `merge-refresh-890.test.ts` AC-1 fixture (`alpha`, `beta` on disk; an
    extra blank line between them in the template, matching baseline) returns `existing` with
    no heading and no layout held. Control: changing `beta` in the template reports the
    heading. A change only to the first line's indentation is also reported;
  - **layout:** disk `A, Mine, B` against a template `A, B` with the same bodies returns
    `existing` with `layout: true`, while the same call without the option moves `Mine` last.
    Extra blank lines between two sections are also kept and reported;
  - **appends (FR-8):** disk `A, C` against a template `A, B, C, D` returns all four in
    template order with nothing held, and merging that result again changes nothing;
  - a CRLF file with nothing to append comes back byte-identical;
  - **manifest:** a held comment-only body with no baseline, or a non-matching one, is in
    `unauthoredHeadings`, and so is a held empty body. With a matching baseline it is not.
    Passing each result through `applyAuthorshipCorrections` gives no entry for the unproven
    heading and the disk hash for the proven one. A second merge without the option takes the
    template for both;
  - **property:** over the `merge-refresh.test.ts` fixtures, taking the added template
    sections out of the held output gives back `existing` exactly.

  With the option unset, every fixture's output is byte-identical to today's and the result
  has no `directionHeld` key.
  *Done when:* all green, and `merge-refresh.test.ts` (including AC-61, the four-field
  check), `merge-refresh-706.test.ts` and `merge-refresh-890.test.ts` pass unchanged.

## 5 - Records start being written, before anything holds (FR-3, FR-8, DQ-2)

- [ ] **5.1** `packages/minspec/src/lib/harness-provenance.ts` - `setRunningVersion`, with
  `'unknown'` as the version until it is called; `writeHarnessProvenance` uses the value.
- [ ] **5.2** `packages/minspec/src/extension.ts` - `activate` calls it, per design.md, *The
  record*. The version is optional, so a context without one does not break activation.
- [ ] **5.3** `packages/minspec/src/lib/scaffold.ts` - `generateHarnessFiles` writes the
  record only when none exists and this run created every target. `refreshHarnessFiles`
  computes the verdict right after `assertOptedIn` and, on `ahead` only, writes the record
  last. Both pass the imported `TEMPLATE_EPOCH`. Refresh does not hold anything yet.
- [ ] **5.4** `packages/minspec/src/commands/init.ts` - add
  `.minspec/harness-provenance.json` to `SCAFFOLD_PATHSPECS`.
- [ ] **5.5** `packages/minspec/tests/harness-refresh-direction.test.ts` - first adoption
  (empty folder, Initialize) writes every harness file and a record at `TEMPLATE_EPOCH`.
  Initialize writes no record over one existing Markdown file or one existing managed file,
  each tested alone, and leaves an existing record byte-identical. `ahead` stamps the bundle
  epoch. `level`, `behind`, absent and unreadable leave the record as it was. A throw injected
  before the record write leaves the old record. After Initialize, `collectScaffoldPaths`
  lists the record.
- [ ] **5.6** `packages/minspec/tests/extension.test.ts` - new case: `activate` passes its
  version on, and activation works without one.
  *Done when:* all green, and every existing test passes unchanged, including
  `managed-region-templates.test.ts`, `init-commit-offer.test.ts` and
  `opt-in-writer-inventory.test.ts`.

## 6 - The drift signal can read a hold, before anything writes one (FR-7)

- [ ] **6.1** `packages/minspec/src/lib/harness-provenance.ts` - export
  `HELD_BASELINE_SENTINEL`.
- [ ] **6.2** `packages/minspec/src/lib/auto-bootstrap.ts` - `baselineHasHeldEntry`;
  `hasHarnessDrift` returns true when it does; `harnessDriftSignature` adds one line for the
  held target set.
- [ ] **6.3** `packages/minspec/tests/harness-refresh-direction.test.ts` - on baselines
  written by the test, drift is true for a sentinel under each kind of key, each alone: a
  Markdown heading, a managed-file name, `minspec:layout`, and
  `minspec:agents-slash-section`. It is false with none. The signature stays the same for the
  same held set and changes with it. Control: with the helper's result forced to false, the
  layout and AGENTS cases read false.
  *Done when:* all green, and `auto-bootstrap.test.ts` passes unchanged.

## 7 - The hold in refresh, switched off (FR-4, FR-5, FR-7, INV-1, INV-3)

- [ ] **7.1** `packages/minspec/tests/harness-refresh-direction.test.ts` - the sealbox
  regression first, with `enforceDirection: true`: a scaffolded temp project, then a managed
  region on disk given an extra block the running template lacks and a record at
  `TEMPLATE_EPOCH + 1`. After `refreshHarnessFiles`, every managed file is byte-identical.
  Run it against unchanged code, which ignores the option, and quote the red.
- [ ] **7.2** `packages/minspec/src/lib/harness-provenance.ts` - `directionHeldMessage`, per
  design.md, *The notice*.
- [ ] **7.3** `packages/minspec/src/lib/scaffold.ts` - `RefreshOptions` with
  `enforceDirection`. With it on, use task 5's (records start being written) verdict to set
  `hold`; pass `holdReplacements` into `mergeFile`; skip the managed-region splice write; and
  collect the Markdown, layout, managed-region and re-scaffold targets. The re-scaffold
  target is collected where the `missing-markers` warning is pushed. Return one
  `direction-held` notice first, with the new kind and the optional `direction` and
  `heldTargets` fields on `ManagedRegionWarning`. In the same change, overlay the sentinel
  for every held target and move the `saveTemplateBaseline` call after the AGENTS slash step
  (design.md, *The drift baseline under a hold*).
- [ ] **7.4** Same test file, with the switch on:
  - behind and unknown each hold, and the notice names every held target, both epochs (or the
    bundle epoch and the unknown reason), and the action. Its `outputPaths` are real files;
  - **missing markers only:** no record, every target current, and one managed file with no
    markers and changed content. The file is untouched, its `missing-markers` warning is
    still returned, and the notice lists its re-scaffold target. Repeat it under `behind`.
    Control: the same project at `level` returns only the warning;
  - zero held targets returns no `direction-held` notice;
  - ahead and level produce the same files as today on the DR-089 preservation fixtures
    (INV-3); a missing managed file and a missing Markdown file are still created under hold
    (FR-8); the marker auto-heal still runs under hold;
  - after a hold on each target kind above, alone, `hasHarnessDrift` is true. After an ahead
    refresh it is false. The signature is stable across two identical held runs and changes
    with the held set. Control: without the overlay, the first case reads false;
  - a held run leaves the record as it was, and a throw before the baseline write leaves the
    old baseline.
- [ ] **7.5** Same test file, with the switch **off**: the sealbox fixture and the
  missing-markers fixture give the same files, warnings and baseline as today, with no
  `direction-held` notice and no sentinel.
  *Done when:* all green, and every existing test passes unchanged.

## 8 - The AGENTS slash section and the re-scaffold action, switched off (FR-4, FR-5, FR-7, FR-8, INV-1)

- [ ] **8.1** `packages/minspec/src/lib/harness-provenance.ts` - `DirectionHeldError`, whose
  message comes from `directionHeldMessage`.
- [ ] **8.2** `packages/minspec/src/lib/scaffold.ts` - under `hold`, when AGENTS.md existed
  before the run and `injectAgentsSlashSection(existing) !== existing`, call
  `generateSlashCommandShims` with `agents: false` and add the AGENTS target.
  `rescaffoldManagedRegionFile` takes the same temporary `enforceDirection` option. With it
  on, a verdict that holds and a file that exists make it write nothing and throw
  `DirectionHeldError`.
- [ ] **8.3** `packages/minspec/tests/harness-refresh-direction.test.ts` - with the switch
  on: a changed AGENTS.md slash section is untouched under hold, listed in the notice and
  visible as drift, and is rewritten under ahead. A missing AGENTS.md is created with its
  section under hold. Re-scaffold throws under behind and unknown, leaves the file
  byte-identical, and the error names the path, both epochs (or the bundle epoch and the
  unknown reason) and the action. It writes under ahead and level, creates a missing file
  under unknown, and still returns `false` for an unmanaged path. With the switch off,
  AGENTS.md and re-scaffold behave as today.
  *Done when:* all green, and every existing test passes unchanged, including AC-51 and
  AC-51b in `merge-refresh.test.ts` (the re-scaffold toasts).

## 9 - The override in the library, switched off (FR-6, DQ-2, INV-2)

- [ ] **9.1** `packages/minspec/src/lib/scaffold.ts` - the `dryRun` pass and the
  `overrideUnknown` acceptance rule: the verdict is still unknown and the dry target set
  equals `confirmedTargets`. A mismatch holds with the "list changed" message. An accepted
  override writes the record last, even when every target is a re-scaffold target. It never
  re-scaffolds a file. With the switch off, `overrideUnknown` has no effect.
- [ ] **9.2** `packages/minspec/tests/harness-refresh-direction.test.ts` - with the switch
  on:
  - unknown with a matching list writes the listed files and the record, and a second
    refresh holds nothing;
  - **missing markers only:** accepting the list, which has only the re-scaffold target,
    leaves the file byte-identical, writes the record and clears the sentinel.
    `rescaffoldManagedRegionFile` on that file, which threw before the override, then writes
    it;
  - a changed target set holds and writes no record. So does restoring the file's markers
    around a changed body after the list was made;
  - the dry run leaves every file in the project byte-identical; behind ignores
    `overrideUnknown`.

  With the switch off, `overrideUnknown` writes no record.
  *Done when:* all green, and every existing test passes unchanged.

## 10 - The command can show a hold and take the override (FR-5, FR-6, DQ-2)

- [ ] **10.1** `packages/minspec/src/commands/init.ts` - the `refreshSummaryMessage` and
  `surfaceManagedRegionWarning` branches for `direction-held`; the output-channel list and
  non-modal warning with `Review and write` / `Keep files`; and the notices from both runs,
  per design.md, *The notice* and *The override*. Add `origin?: 'auto-bootstrap'` to `deps`.
  The first refresh call stays `refreshHarnessFiles(folder)`. Nothing here sets
  `enforceDirection`, so no user can reach this flow before task 12 (turn the hold on).
- [ ] **10.2** `packages/minspec/tests/harness-refresh-direction.test.ts` - with notices
  supplied by a stubbed `refreshHarnessFiles` and the `vscode` mock `init-command.test.ts`
  uses, plus an output channel:
  - unknown offers both actions, and the output channel lists every target;
  - the text counts the two groups separately and leaves out an empty one, tested with only
    re-scaffold targets, only other targets, and both;
  - `Review and write` makes one second call with exactly the notice's `heldTargets`. The
    first run's `untracked` and `exec-bit-recorded` notices are still shown, each notice is
    shown once, and the toast describes the second run;
  - `Keep files` and dismissing make no second call; behind never shows `Review and write`,
    and neither does `origin: 'auto-bootstrap'`;
  - a `direction-held` notice never offers "Re-scaffold (overwrite)";
  - a re-scaffold that throws `DirectionHeldError` shows its message and no success toast.

  *Done when:* all green, and `init-command.test.ts`, `commands.test.ts`,
  `init-commit-offer.test.ts` and `merge-refresh.test.ts` pass unchanged. The first two pin
  the one-argument refresh call.

## 11 - The bootstrap refresh says where it came from (FR-6)

- [ ] **11.1** `packages/minspec/src/lib/auto-bootstrap.ts` - the refresh step gains
  `commandArg: { origin: 'auto-bootstrap' }`.
- [ ] **11.2** `packages/minspec/tests/auto-bootstrap.test.ts` - the existing case "surfaces
  refresh prompt when init satisfied + drift detected" expects that object as the third
  `executeCommand` argument instead of `undefined`. Nothing else in the file changes.
- [ ] **11.3** `packages/minspec/tests/harness-refresh-direction.test.ts` - the refresh step
  in `BOOTSTRAP_STEPS` carries the origin, and `runBootstrap` passes it to the command.
  *Done when:* all green, with that one assertion the only existing test changed.

## 12 - Turn the hold on (FR-4 to FR-8, DQ-2, INV-1 to INV-3)

- [ ] **12.1** `packages/minspec/tests/harness-refresh-direction.test.ts` - first, drop
  `enforceDirection` from every call and delete the switch-off cases from tasks 7 to 9. Then
  add end-to-end cases on real temp projects, with only `vscode` mocked, driven through
  `initRefreshCommand`:
  - the sealbox project under behind is byte-identical, with the notice shown;
  - a project with no record holds. `Review and write` writes the listed files and the
    record, and a second refresh is quiet. `Keep files` leaves every listed file
    byte-identical and writes no record;
  - **missing markers only:** re-scaffold is refused with the hold message before the
    override. After `Review and write`, the same run's `missing-markers` warning offers
    re-scaffold, and it succeeds;
  - `runBootstrap` on a project with no record, with its command runner wired to the real
    command, shows the hold, offers no `Review and write`, leaves the held files
    byte-identical and writes no record. Choosing re-scaffold there is refused.

  Run these against the code before 12.2 and quote the red.
- [ ] **12.2** `packages/minspec/src/lib/scaffold.ts` - delete `enforceDirection` from
  `RefreshOptions` and `rescaffoldManagedRegionFile`, and make both holds unconditional. No
  option, setting or environment variable replaces it. This is the only production change.
- [ ] **12.3** `packages/minspec/tests/project-name-1529.test.ts` - in "config.projectName
  is authoritative", write a record at `TEMPLATE_EPOCH` into the copied project before the
  refresh. Its fixture is built by refresh alone, so it has no record and would hold. The
  assertions stay the same.
  *Done when:* all green; a search of `packages/minspec` for `enforceDirection` finds
  nothing; and that one fixture is the only existing test changed outside
  `harness-refresh-direction.test.ts`. `managed-region-templates.test.ts` passes unchanged,
  because its projects come from Initialize, which has written a record since task 5
  (records start being written).

## 13 - Tier 0 on the whole path (FR-9, INV-5)

- [ ] **13.1** `packages/minspec/tests/harness-provenance.test.ts` - mock `child_process`,
  `http`, `https`, `net` and `dns` so every export throws; run `checkTemplateEpoch`,
  `readHarnessProvenance` plus `decideDirection`, and a held `refreshHarnessFiles` in a temp
  folder with no `.git`. Verdict and hold are unchanged, and the epoch check, record read and
  verdict make no `child_process` call, even one whose error is swallowed.
  Control: a deliberate `execFileSync` call wrapped in `try`/`catch`, added to
  `decideDirection` in a scratch copy, makes the test red.
  *Done when:* green, and the control result is quoted in the pull request.

## 14 - The package gate (DQ-1)

- [ ] **14.1** `scripts/check-template-epoch.ts` - default mode calls `checkTemplateEpoch()`,
  prints its message and exits 1 when `!ok`, 0 otherwise.
- [ ] **14.2** `packages/minspec/package.json` - `prepackage` runs
  `npm run supply-chain:check && npx tsx ../../scripts/check-template-epoch.ts`.
  *Done when:* the script exits 0 on the branch; in a scratch copy with one template line
  edited it exits 1 with the remedy text, quoted in the pull request.

## 15 - The merge-order check (Risks row 2, DR-092 section 2)

- [ ] **15.1** `scripts/check-template-epoch.ts` - `--base <ref>` mode per design.md, *The
  epoch gate on every surface*; exits 0 when the base file and head file carry the same
  constants.
- [ ] **15.2** `.github/workflows/template-epoch-order.yml` - on `pull_request` to `main`,
  no `paths:` filter, fetch the base ref, run the script in `--base` mode. Header states it
  is advisory until added to the `main` ruleset, as `dr-id-collision.yml` does.
- [ ] **15.3** `packages/minspec/tests/harness-provenance.test.ts` - the base comparison as
  a pure function over two source texts: same digest passes; new digest with epoch + 1
  passes; new digest with the same epoch fails; new digest with epoch + 2 fails; epoch
  lowered fails.
  *Done when:* all green, and `actionlint` passes on the workflow.

## 16 - Close

- [ ] **16.1** Run every acceptance criterion in requirements.md against `main` after the
  last task merges and quote each result in the closing pull request. Set
  `phases.implement` to `done` in all three files of this spec only after that pull
  request's checks are green.
