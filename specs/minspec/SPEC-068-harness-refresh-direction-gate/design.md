---
id: SPEC-068
type: design
# tier lives on requirements.md, the single tier-carrying approvable. A tier on a sibling
# document is read by spec-gate.py as a second, unapproved spec. (SPEC-068 is T4.)
# status and phases mirror requirements.md. This file has no approval record of its own:
# only requirements.md is signed, so these two fields describe and never seal.
status: planning
product: minspec
epic: EPIC-006  # Trust, Consent & Supply Chain - "marker-bounded updates that never surprise-write"
relates_to: [DR-092, DR-089, DR-066, DR-003, SPEC-043, SPEC-060, SPEC-063, "#1095", "#1835", "#3269"]
phases:
  specify: done
  clarify: done
  plan: in-progress
  tasks: pending
  implement: pending
---

# SPEC-068 - Design: the harness refresh direction gate

Plan for [requirements.md](requirements.md). The contract is that file; this one says how
to build it. Citations of "today" are against `origin/main` at `cb40a081`, re-read on
2026-11-30. requirements.md cites line numbers from 2026-09-06; several have moved,
and the table below gives the current ones. New code is named by symbol, because its line
numbers will move. Where a fact below was read rather than run, it says so; the task that
builds on it re-checks it.

## Approach in one paragraph

A new vscode-free module, `harness-provenance.ts`, owns four things: the two source
constants (`TEMPLATE_EPOCH`, `TEMPLATE_EPOCH_DIGEST`), the corpus digest that the constants
must match, the read and write of the tracked record `.minspec/harness-provenance.json`,
and one pure function, `decideDirection`, that turns (bundle epoch, record) into one of
four verdicts. `refreshHarnessFiles` calls `decideDirection` once, before its first
content write, and threads one boolean, `hold`, into every write that can replace existing
MinSpec-owned content: the Markdown merge's single "take the template body" branch, the
managed-region splice, and the AGENTS.md slash-command section. Creation and heading
appends never consult it. A held run reports one notice naming every held path and both
epochs, records a sentinel instead of the bundle's hash for each held entry in the drift
baseline, and leaves the record alone. Everything a hold needs is built first with the hold
off; one later task turns it on (see *Build order*). The digest check is one function called from
`npm run validate` (CI's required `lint` job), from a vitest case (CI's required `test`
job) and from the package script, so a template edit without an epoch bump goes red on
every surface that ships a bundle.

## What the plan relies on (read at cb40a081)

| Fact | Where |
|---|---|
| Refresh entry point; first content write is the `TEMPLATE_NAMES` loop | `refreshHarnessFiles` - `scaffold.ts:1881`; loop at `:1981-2006` |
| Markdown create-if-missing (FR-8 exempt) | `scaffold.ts:1986-1989` |
| Markdown merge; the only branch that replaces an existing heading's body with the template's | `mergeFile` - `merge-refresh.ts:711`; the branch is `merge-refresh.ts:1051-1054` ("proven unmodified ... use new template"). Every other existing-heading branch pushes `existingBody` (`:885`, `:983`, `:1015`, `:1046`) |
| Every MERGED file is rebuilt, not patched: template headings come out in template order, then the sections the template lacks, and blank runs between sections collapse. So a refresh can move or respace sections while every body is kept (run at cb40a081: `A, Mine, B` against a template `A, B` comes back `A, B, Mine`) | template pass and preserve pass of `mergeFile`; `sectionsToMarkdown` - `merge-refresh.ts:376` |
| Blank runs collapse only as the file is written, after every merge decision. The "take the template" branch therefore also receives bodies whose written bytes equal what is on disk | `merge-refresh.ts:898-911`; pinned by `merge-refresh-890.test.ts` AC-1 |
| The "take the template" branch also takes empty or comment-only bodies with no proof of authorship | the `hasAuthoredContent` conditions on the branches before it, `merge-refresh.ts:987` and `:1025` |
| `MergeResult` has exactly four fields, pinned by a test that asks for a production consumer of any new one | `merge-refresh.test.ts` AC-61 |
| Markdown heading append (FR-8 exempt) | `merge-refresh.ts:1057-1060` ("New section in template") |
| Managed-region create / re-scaffold of a deleted file (FR-8 exempt) | `scaffold.ts:1279-1283` (refresh), `generateManagedRegionTemplates` `:927` (scaffold) |
| Managed-region splice (the second write path) | `refreshManagedRegionTemplates` - `scaffold.ts:1257`; write at `:1335-1338` |
| Marker auto-heal: re-adds markers around a body byte-identical to the running template, so it changes no content | `tryAutoHealManagedRegion` - `scaffold.ts:1184`; called at `:1322-1326` |
| Missing markers and changed content: the file is skipped with a `missing-markers` warning and never reaches the splice. The only write that warning offers is the re-scaffold action; its text also says to restore the markers or delete the file by hand | `scaffold.ts:1327-1330` |
| Consent-gated whole-file overwrite from a warning action | `rescaffoldManagedRegionFile` - `scaffold.ts:1354`; called from `init.ts:1587`. `false` already means "not a managed path" and shows that text (`init.ts:1589-1594`); a throw is shown with its message (`init.ts:1595-1599`) |
| AGENTS.md slash-command section, rewritten in place when it differs | `generateSlashCommandShims` - `slash-commands.ts:379`, write at `:410-417`; body from `buildAgentsSlashCommandSection()` (no arguments, so project-independent) |
| Drift baseline re-stamped unconditionally | `saveTemplateBaseline(rootDir, computeTemplateBaseline())` - `scaffold.ts:2025` (refresh, before the managed-region and AGENTS writes) and `:1803` (Initialize); `saveTemplateBaseline` - `merge-refresh.ts:1477` |
| Template corpus walker | `computeTemplateBaseline` - `template-registry.ts:903` (raw `TEMPLATES` sections plus each `MANAGED_REGION_TEMPLATES` rendered block) |
| Drift read | `hasHarnessDrift` - `auto-bootstrap.ts:105`; `harnessDriftSignature` - `:158`. Both iterate only the CURRENT baseline's keys and skip a key whose recorded value is falsy |
| Auto-bootstrap refresh step | `BOOTSTRAP_STEPS` `kind: 'refresh'` - `auto-bootstrap.ts:645-660`; no `alwaysAction`, no `commandArg`; executed by `runBootstrap` via `executeCommand(step.commandId, rootDir, step.commandArg)` (`:969`, `:979`). `auto-bootstrap.test.ts:622` pins that third argument as `undefined` |
| Interactive refresh command; its second parameter is the one bootstrap's `commandArg` lands in | `initRefreshCommand(folderArg, deps)` - `init.ts:1645`; registered at `extension.ts:402-412` |
| The refresh call `refreshHarnessFiles(folder)` is pinned to one argument | `init-command.test.ts:182`, `commands.test.ts:357` |
| The post-init and post-refresh commit offer stages only a fixed list of paths, so a new file is not offered until it is added there | `SCAFFOLD_PATHSPECS` - `init.ts:101` |
| Hold notice precedent (one notice per refresh, never per file) | `preservedWithoutBaselineMessage` / the `preservedNotices` block, `scaffold.ts:2081-2106` |
| Ignore list the record must stay out of | `MINSPEC_GITIGNORE_ENTRIES` - `scaffold.ts:303` |
| Build SHA (diagnostic only) | `buildSha()` - `build-provenance.ts:37` |
| Validate entry and its CI site | root `package.json` `validate` = `npx tsx scripts/validate-frontmatter.ts`; `ci.yml` step "Validate frontmatter" in the `lint` job |
| Required checks on `main` | `lint`, `test`, `MinSpec SDD validation`, `ai-review`, `ready-to-merge`, `build` (read from `/rules/branches/main` on 2026-10-28) |
| Package script | `packages/minspec/package.json` `prepackage` = `npm run supply-chain:check`, `package` = `npm run build && vsce package --no-dependencies` |
| Highest validate rule number | Rule 30 (`validate-frontmatter.ts:701`); next free is Rule 31 |

## Clarify decisions taken

requirements.md's five DQs each carry a recommendation, and `phases.clarify` is `done` in
the approved file. This plan takes every recommendation. The rejected option for each is
recorded here, because under the project's `act` autonomy nobody sees it live.

| DQ | Taken | Rejected, and why |
|---|---|---|
| DQ-1 package gate | **Yes**: `prepackage` runs the same check | No package gate: leaves the one moment before a bundle exists unguarded. The cost (a third site) is held down by calling `checkTemplateEpoch`, never restating it |
| DQ-2 override lifetime | **Persisted**: the override writes the record with the bundle's epoch | Per invocation: every refresh in an adopter re-asks forever, which teaches clicking through. The confirmation text carries the weight instead (see *The override*) |
| DQ-3 hold granularity | **Per write target**: Markdown per heading, managed region per file, AGENTS slash section as one target | Whole-refresh hold: would also hold heading appends and file creation, which FR-8 exempts |
| DQ-4 epoch arithmetic | **Increment by one** | Date-derived integer: two bumps on one day collide, and order would come from the clock, which DR-092 rejected as the ordering key |
| DQ-5 migration path | **None**: every adopter takes the override once | Silent stamp when bytes match: an unproven inference that would mint the record without a human, the fail-open direction DR-092 §4 refuses |

## Architecture

### The constants and the digest (FR-1, FR-2)

```ts
// harness-provenance.ts
export const TEMPLATE_EPOCH = 1;
export const TEMPLATE_EPOCH_DIGEST = '<64 hex>';

export interface TemplateCorpus {
  readonly baseline: GeneratedHashes;      // computeTemplateBaseline()
  readonly agentsSlashSection: string;     // buildAgentsSlashCommandSection()
}
export function liveTemplateCorpus(): TemplateCorpus;
export function templateCorpusDigest(corpus: TemplateCorpus): string;   // sha256, hex
export interface TemplateEpochCheck {
  readonly ok: boolean;
  readonly epoch: number;
  readonly recordedDigest: string;
  readonly computedDigest: string;
  readonly message: string;                // remedy text when !ok, '' when ok
}
export function checkTemplateEpoch(
  corpus?: TemplateCorpus,
  recorded?: { epoch: number; digest: string },
): TemplateEpochCheck;
```

The digest is SHA-256 over a canonical serialisation: output paths sorted, headings sorted
within each path, one `path\0heading\0hash\n` line per entry, then the AGENTS slash section
body after a fixed separator line. Sorting makes it independent of object key order, so a
refactor that reorders `TEMPLATES` does not force a bump.

The AGENTS slash section is in the digest because it is the third write path below, and its
body is generated in code, not in `TEMPLATES`. Leaving it out would let that section move
with no epoch change, which is the INV-4 failure in a smaller place.

`checkTemplateEpoch`'s failure message names both digests and the fix: "templates
changed - set `TEMPLATE_EPOCH` to <epoch+1> and `TEMPLATE_EPOCH_DIGEST` to <computed> in
packages/minspec/src/lib/harness-provenance.ts". The first version ships `TEMPLATE_EPOCH = 1`.

**Layout rule.** Each constant sits alone on one line, adjacent, in exactly the
`export const NAME = value;` form. Two branches that both bump the epoch from 41 to 42 for
different template changes then write different digest lines, and git refuses the second
merge as a conflict. A test pins the layout so this property cannot be lost by reformatting.

### The record (FR-3)

```ts
export const HARNESS_PROVENANCE_FILENAME = 'harness-provenance.json';
export interface HarnessProvenance {
  readonly templateEpoch: number;                              // load-bearing
  readonly writtenBy: { readonly version: string; readonly buildSha: string };  // diagnostic
  readonly writtenAt: string;                                  // ISO 8601, diagnostic
}
export type ProvenanceRead =
  | { readonly state: 'present'; readonly record: HarnessProvenance }
  | { readonly state: 'absent' }
  | { readonly state: 'unreadable'; readonly reason: string };
export function readHarnessProvenance(rootDir: string): ProvenanceRead;
export function writeHarnessProvenance(
  rootDir: string,
  epoch: number,
): void;
/** Called once by `activate`. Until then the diagnostic version is 'unknown'. */
export function setRunningVersion(version: string): void;
```

`readHarnessProvenance` returns `unreadable` for invalid JSON, a non-object, or a
`templateEpoch` that is not a positive safe integer. The diagnostic fields are optional on
read; a record missing them is still `present`. `writeHarnessProvenance` calls
`assertOptedIn` first, so it can never create `.minspec/` (constitution invariant 3), and
writes JSON with two-space indent and a trailing newline. It never runs git: the file is
committed by the human with the rest of the refresh, through the existing commit offer.
That offer stages only `SCAFFOLD_PATHSPECS`, so the record's path is added to the list.
Without that the record stays uncommitted, does not travel (FR-3), and the next clone is
`unknown` again.

`writtenBy` is filled in by `writeHarnessProvenance`: `buildSha()` for the build, and for the
version the value `activate` passes to `setRunningVersion` from
`context.extension?.packageJSON?.version` when it is a string. That keeps the lib vscode-free,
gives Initialize and refresh the same value, and leaves the ordinary refresh call as
`refreshHarnessFiles(folder)`, the one-argument form two existing tests pin.

### The verdict (FR-4, INV-2)

```ts
export type DirectionVerdict =
  | { readonly kind: 'ahead'; readonly bundle: number; readonly repo: number }
  | { readonly kind: 'level'; readonly bundle: number }
  | { readonly kind: 'behind'; readonly bundle: number; readonly repo: number }
  | { readonly kind: 'unknown'; readonly bundle: number; readonly reason: 'absent' | 'unreadable'; readonly detail?: string };
export function decideDirection(read: ProvenanceRead, bundleEpoch?: number): DirectionVerdict;
export function holdsWrites(v: DirectionVerdict): boolean;   // behind | unknown
```

Pure: it takes the already-read record, so the verdict table is tested without a
filesystem. `bundleEpoch` defaults to `TEMPLATE_EPOCH`. Production callers in `scaffold.ts`
pass the imported `TEMPLATE_EPOCH` explicitly, to this and to `writeHarnessProvenance`. The
first bundle's epoch is 1 and a recorded 0 is `unknown`, so `ahead` cannot be staged from a
record alone; passing the import lets a test replace that one export (`vi.mock` with the
other exports kept) and drive a real refresh at epoch 5.

### The hold, at each write path (FR-4, FR-8, INV-1, INV-3)

`refreshHarnessFiles(rootDir, options?)` gains:

```ts
export interface RefreshOptions {
  /** Build-time switch, default off. The task that turns the hold on deletes it. */
  readonly enforceDirection?: boolean;
  /** Only honoured when the verdict is `unknown` (FR-6). */
  readonly overrideUnknown?: { readonly confirmedTargets: readonly string[] };
}
```

The verdict is computed right after `assertOptedIn`, before `writeScaffoldDefaults`.
`hold = holdsWrites(verdict) && !overrideAccepted`, and while the switch exists it must
also be on. A hold target names one withheld write. The list of them is the unit the
report, the baseline and the override all share:

| Target | The write it names |
|---|---|
| `<outputPath>#<heading>` | one Markdown section body |
| `<outputPath>#minspec:layout` | moving or respacing sections of one Markdown file |
| `<outputPath>` | one managed-region splice |
| `<outputPath>#minspec:re-scaffold` | the whole-file re-scaffold of one managed file whose markers are missing. Refresh never performs this write itself |
| `AGENTS.md#minspec:agents-slash-section` | the AGENTS.md slash section |

The managed-region and re-scaffold targets differ on purpose. If a user restores the markers
between the list and the confirm, the target changes from a file refresh leaves alone to
one it would write, so the confirmed list no longer matches and the run holds.

| Write | Under `hold` |
|---|---|
| Markdown file absent | Written (FR-8) |
| `mergeFile` heading absent from disk (append) | Written (FR-8), directly after the section before it in the template, where today's merge puts it |
| `mergeFile` existing heading in the "use new template" branch (`merge-refresh.ts:1051-1054`), written bytes would differ | Existing body kept; heading reported |
| same branch, written bytes would be the same | Existing body kept; nothing reported for the heading (DQ-3) |
| `mergeFile` existing heading, any other branch | Unchanged: those branches already keep the existing body |
| `mergeFile` section order and the blank lines between sections | Existing order and spacing kept; the layout target reported when today's merge would change them |
| Managed-region file absent | Written (FR-8) |
| Managed-region auto-heal | Written: it restores markers around a body equal to the running template, so no managed content moves |
| Managed-region splice where `updated !== original` | Not written; `outputPath` held |
| Managed file with missing markers that auto-heal cannot repair | Left untouched with its `missing-markers` warning, as today, **and** its re-scaffold target held, because the hold refuses the only write that warning offers |
| AGENTS.md slash section where the file existed before this run and the injected text differs | Not written; target `AGENTS.md#minspec:agents-slash-section` held. Done in `scaffold.ts` by calling `generateSlashCommandShims` with `agents: false` for that run, so `slash-commands.ts` is not edited. An AGENTS.md this run created gets its section as part of creation (FR-8) |
| `rescaffoldManagedRegionFile` on a file that exists | Refused under `hold`: writes nothing and throws `DirectionHeldError`, whose message is the hold text for that one target. The existing `catch` in `surfaceManagedRegionWarning` shows it. It does not return `false`, because that shows "not a MinSpec-managed region file", which would be untrue. A missing file is still created (FR-8) |
| Config defaults, `.gitignore`/`.gitattributes` backfill, constitution seeding, Claude hook registration, legacy-shim removal, `core.hooksPath` | Unchanged. None replaces MinSpec-owned template content with older template content |

`mergeFile` gains a fourth parameter, `options?: { holdReplacements?: boolean }`, default
`false`. With it set, the result carries one extra optional field:

```ts
readonly directionHeld?: { readonly headings: readonly string[]; readonly layout: boolean };
```

Without the option the field is absent, not empty. Every existing caller and test is
untouched, including AC-61, which pins the result's four fields. Its production consumer is
the refresh hold.

**When a heading is held (DQ-3).** In the "use new template" branch, the two candidate
sections are each rendered alone through `sectionsToMarkdown`, the real writer: the existing
body as `verbatim: true` and the template body as `verbatim: false`. The heading is reported
only when the two outputs differ. Blank runs the writer would collapse therefore never cause
a hold, and the collapse rule is called, not copied. No other comparison of the two bodies
is used: `hashSection` trims leading whitespace, so it would miss a change to the first
line's indentation and hide a real hold.

**What a held merge returns.** With no heading to append, `merged` is the `existing` string
itself, so the file is byte-identical. Otherwise the existing sections are joined back in
document order with no blank-run collapse. `parseSections` splits prepared text only at
heading lines, so that join gives the text back exactly. Each absent template section,
rendered alone, goes directly after the section before it in the template. Then
`restoreLineEndings` runs once, as today.

**When the layout is held.** The merge also renders today's section list, with the reported
headings keeping their existing bodies and every other section as today's merge would write
it. `layout` is true when that text, after `restoreLineEndings`, differs from the returned
`merged`. Any difference left is section order or spacing that the hold withheld, so it is
reported rather than skipped silently (FR-5). Spacing counts because it changes bytes: the
first refresh after Initialize removes extra blank lines from CLAUDE.md and AGENTS.md. A
project with no record that has never been refreshed will see those two targets once.

**What the manifest records for a kept body.** This branch takes two kinds of section:

- **Proven** (the recorded baseline hash equals the hash of the body on disk): MinSpec wrote
  these bytes. The recorder hashes them from disk, as it does today.
- **Not proven**: the branch also takes an empty or comment-only body with no matching
  baseline, because it has no authored content to lose. The comment may be the user's. When
  such a body is held, the heading goes to `unauthoredHeadings` through `recordNothing` and
  is not added to `hashedThisRun`, so the manifest records **nothing** for it. Hashing it
  from disk would claim the user's comment as MinSpec's output (the #1697 rule). An older
  entry for the heading is dropped. The section stays open to updates: while it has no
  authored content, the first refresh that is not held takes the template.

A heading that is kept but not reported is recorded as today, because its written bytes are
the template's own.

INV-3 holds by construction: `hold` only ever turns a write into a keep. No branch reads
`verdict.kind === 'ahead'` as permission; DR-089's authorship decisions run exactly as
today and the hold applies after them. A held run can only record less in the manifest,
never claim more.

### The notice (FR-5)

One `ManagedRegionWarning` per held refresh, new `kind: 'direction-held'`, with
`outputPaths` listing each held file once (real paths, which the surfacing layer can open),
a new optional field `heldTargets` with the full target list, and a new optional field
`direction` carrying the verdict. It is placed first in the returned list, ahead of
`preservedNotices`, because it explains every other notice in a held run. `refreshSummaryMessage` (`init.ts`) gains a
branch so the toast says templates were held, never "Refreshed harness files."
`surfaceManagedRegionWarning` gains a `direction-held` branch that shows the message as a
warning with `Open file(s)` only. Without it the notice would reach the default branch, which
offers "Re-scaffold (overwrite)".

One function, `directionHeldMessage(verdict, targets)` in `harness-provenance.ts`, builds
the text for both the notice and `DirectionHeldError`. It puts the reserved targets in words:
"CLAUDE.md (section order and spacing)", "AGENTS.md (slash-command section)" and "<path>
(markers missing: Re-scaffold is held)".

Message text, by verdict:

- **behind**: "MinSpec held N harness updates. This project's harness files were written by
  template epoch R; the installed MinSpec carries epoch B, which is older. Writing would
  revert them. Update the MinSpec extension, then run Refresh Harness Files again. Held:
  <targets>."
- **unknown**: "MinSpec held N harness updates. This project has no readable
  .minspec/harness-provenance.json (<absent | unreadable: detail>), so MinSpec cannot tell
  whether its templates (epoch B) are newer than the files on disk. Run MinSpec: Refresh
  Harness Files and choose Review and write to see the list and confirm once. Held:
  <targets>."

A refresh with zero held targets raises no notice, whatever the verdict: nothing was
withheld, so there is nothing to act on (DQ-5: no record is minted for it either).

**No refusal without a way out.** Every refresh write the hold withholds is a target, and so
is every re-scaffold a refresh offers. So a run that shows a `missing-markers` warning under
a hold always has at least one target, even when that file is the only difference. The notice
is then raised, and on `unknown` the interactive command offers the override. Accepting it
writes the record, which makes the verdict `level`, and the re-scaffold action then works.

### The record write after a refresh (FR-3, DQ-2)

| Verdict | Record after the run |
|---|---|
| ahead | Written with the bundle epoch |
| level | Untouched |
| behind | Untouched |
| unknown, held | Untouched |
| unknown, override accepted | Written with the bundle epoch, including when every confirmed target is a re-scaffold target and the run changed no file. DQ-2 makes the record part of the override, and without it those re-scaffolds would stay refused |

Written last, after `recordVerifyAndSaveManifest`, so a throw earlier in the refresh leaves
the old record in place.

`generateHarnessFiles` (Initialize) writes the record only when no record exists and every
Markdown and managed-region target was created by this run, which is the first-adoption
case. Managed-region targets are those whose `condition` holds for the detected tools, and
their existence is read before `generateManagedRegionTemplates` runs. If any target already existed it writes nothing, so an Initialize re-run with a
stale bundle cannot mint a record for content it did not write; the next refresh is then
`unknown`, the fail-closed state.

### The drift baseline under a hold (FR-7)

`saveTemplateBaseline` is still called, with `computeTemplateBaseline()` overlaid: for each
held target, the recorded value becomes `HELD_BASELINE_SENTINEL` (`'held:direction-gate'`).
Markdown headings overlay `baseline[path][heading]`. A managed-region target and a
re-scaffold target both overlay `baseline[path][tpl.name]`. The layout and AGENTS slash
targets are stored under their own names, `baseline[path]['minspec:layout']` and
`baseline['AGENTS.md']['minspec:agents-slash-section']`. The call moves from before the
managed-region step to after the AGENTS slash step, because the target list is not complete
until then. A throw in between leaves the old baseline in place.

The sentinel never equals a SHA-256 hex string, so the existing loop in `hasHarnessDrift`
reads `recorded !== now` and returns true for a Markdown heading and for either managed-file
target. The layout and AGENTS keys are not in `computeTemplateBaseline()`, nor is a
heading the raw template does not list, so the loop never visits them. One exported helper,
`baselineHasHeldEntry(baseline)`, returns true when any recorded value is the sentinel, and
both `hasHarnessDrift` and `harnessDriftSignature` call it, so every target kind keeps
the signal true. The signature adds a `held` line keyed by the held targets, so a dismissed
prompt re-asks when the held set changes and not otherwise.

The bootstrap prompt text ("Harness templates updated since last refresh") is left as is.
Clicking it runs the refresh, which raises the hold notice that explains the state.

### The override (FR-6, DQ-2)

Interactive command only. `initRefreshCommand`:

1. Calls `refreshHarnessFiles(folder)`.
2. If the result carries a `direction-held` notice whose verdict is `unknown`, and
   `deps.origin !== 'auto-bootstrap'`, it writes the held target list to the MinSpec output
   channel (shown without taking focus) and shows a non-modal warning with the actions
   `Review and write` and `Keep files`. The text is built from the target list, and a
   sentence with no targets is left out: "MinSpec cannot confirm that its templates are newer
   than these harness files. Review and write replaces MinSpec's content in N places. It does
   not touch M files whose markers are missing; afterwards you can replace each of those
   whole with Re-scaffold. It records epoch B in .minspec/harness-provenance.json, so later
   refreshes will not ask again. The list is in the MinSpec output panel." N counts every
   target except the re-scaffold targets, and M counts those.
3. `Review and write` calls
   `refreshHarnessFiles(folder, { overrideUnknown: { confirmedTargets } })`, with the notice's
   `heldTargets` as `confirmedTargets`. The summary toast comes from this second run. The
   command then shows the first run's notices except `direction-held` and `missing-markers`,
   followed by all of the second run's, with each (kind, paths) pair shown once. The first run
   may have removed paths from the git index or changed a file's mode, and only that run
   reports it, so dropping its notices would hide a git action.

If the user picks `Keep files` or dismisses the warning, the first run's notices are shown as
usual, and nothing more is written. The override never re-scaffolds a file itself. That
overwrites user content outside MinSpec's section, so it keeps its own consent click.

Inside `refreshHarnessFiles` the override is accepted only if the verdict is still
`unknown` **and** a dry computation of the targets that would be held equals
`confirmedTargets` as a set. Otherwise the run holds again and the notice says the list
changed since it was confirmed. The dry computation is a pure pass over the same inputs
(render, `mergeFile` with `holdReplacements: true`, the splice and missing-markers checks,
and the AGENTS.md check on the text the held merge would leave) that writes nothing; it is the same code the real pass uses, called with a `dryRun` flag, so the two cannot
disagree.

`behind` never offers an override: the fix is updating the extension.

### Auto-bootstrap cannot override (FR-6)

The refresh step in `BOOTSTRAP_STEPS` gains `commandArg: { origin: 'auto-bootstrap' }`.
`runBootstrap` already passes `commandArg` as the command's second argument, which is
`initRefreshCommand`'s `deps`. `deps.origin` is added to that type. With it set, step 2
above shows the hold notice and stops: no `Review and write` action exists on that path. A
`missing-markers` warning on that path can still show its re-scaffold button, but the hold
refuses the click. `auto-bootstrap.test.ts:622` pins the argument as `undefined`, so the task
that adds it edits that one assertion.

### The epoch gate on every surface (FR-2, INV-4, DQ-1)

| Surface | Call | Required on `main`? |
|---|---|---|
| `npm run validate` | Rule 31 in `scripts/validate-frontmatter.ts`: `checkTemplateEpoch()`; `fail(...)` with its message when `!ok`. No `try { } catch { stay silent }`: a throw is itself a failure (the Rule 12 / #871 shape) | yes, CI `lint` |
| vitest | `harness-provenance.test.ts`: `expect(checkTemplateEpoch().ok).toBe(true)` on the live corpus | yes, CI `test` |
| packaging | `scripts/check-template-epoch.ts`, run from `prepackage` after the supply-chain check | n/a, local and release |
| merge order | `scripts/check-template-epoch.ts --base <ref>` in a new workflow (below) | advisory until added to the ruleset |

The two required surfaces are independent witnesses with one implementation: a
`core.hooksPath` gap cannot disable either, and each is in a different required job.

**Merge-order check (Risks row 2, DR-092 §2).** The layout rule makes the common collision a
git conflict. It does not catch a branch that resolves that conflict by keeping main's
epoch with a new digest. `check-template-epoch.ts --base origin/main` reads the base's two
constants from `git show <ref>:packages/minspec/src/lib/harness-provenance.ts` by regex and
fails when the head digest differs from the base digest but the head epoch is not exactly
base + 1, or when the head epoch is below the base epoch. It runs in
`.github/workflows/template-epoch-order.yml`, on every pull request to `main`, with no
`paths:` filter, exiting 0 when the file is unchanged, modelled on
`.github/workflows/dr-id-collision.yml`. Git is used here because this is a repo script,
not the extension; FR-9 covers the extension's refresh path.

### Tier 0 (FR-9, INV-5)

`harness-provenance.ts` imports only `fs`, `path`, `crypto`, `merge-refresh.ts`,
`template-registry.ts`, `slash-commands.ts`, `opt-in.ts` and `build-provenance.ts`. The test
mocks `child_process`, `http`, `https`, `net` and `dns` so every export throws, then runs
`decideDirection` over a real record read, `checkTemplateEpoch`, and a held
`refreshHarnessFiles` on a temp directory with no `.git`. The held refresh is the full path
FR-9 names. `refreshHarnessFiles` can still call git in `ensureHooksPath`,
`recordExecutableBitInIndex` and the gitignore untrack step, all best-effort today. They are
not exported, so a module mock cannot stub them; the throwing `child_process` mock already
makes any git call they make fail. The test asserts the verdict and hold are unchanged, and
that the record read, verdict and epoch check make no `child_process` call at all, so a
swallowed git call there would still turn it red.

## Files

| File | Change | In requirements.md? |
|---|---|---|
| `packages/minspec/src/lib/harness-provenance.ts` | new | `implements` |
| `packages/minspec/tests/harness-provenance.test.ts` | new | `implements` |
| `packages/minspec/tests/harness-refresh-direction.test.ts` | new | `implements` |
| `packages/minspec/src/lib/merge-refresh.ts` | `mergeFile` option + optional `directionHeld` | `affects` |
| `packages/minspec/src/lib/scaffold.ts` | verdict, holds, re-scaffold refusal, notice, baseline overlay, record writes | `affects` |
| `packages/minspec/src/lib/auto-bootstrap.ts` | sentinel helper, `commandArg` origin | `affects` |
| `packages/minspec/src/commands/init.ts` | record path in `SCAFFOLD_PATHSPECS`, hold notice, override flow, summary toast, `deps.origin` | `affects` |
| `packages/minspec/src/extension.ts` | `activate` passes its version to `setRunningVersion` | not listed. FR-3's `writtenBy.version`; one call |
| `packages/minspec/tests/extension.test.ts` | one new case for that call | not listed. Its test |
| `packages/minspec/tests/auto-bootstrap.test.ts` | one assertion gains the origin argument | not listed. It pins the old value |
| `packages/minspec/tests/project-name-1529.test.ts` | one fixture gains a record | not listed. It needs a refresh that writes, from a project that has no record |
| `scripts/validate-frontmatter.ts` | Rule 31 | `affects` |
| `.github/workflows/ci.yml` | **no change needed**: its `lint` job already runs `npm run validate`, and `test` already runs vitest. Listed in `affects` at Specify; this plan found no edit is required | `affects` |
| `scripts/check-template-epoch.ts` | new: package gate and merge-order mode | not listed. Needed for DQ-1 and the Risks row; a script calling `checkTemplateEpoch`, no rule of its own |
| `packages/minspec/package.json` | `prepackage` runs the script | not listed. DQ-1 |
| `.github/workflows/template-epoch-order.yml` | new | not listed. Risks row 2 / DR-092 §2 |

`slash-commands.ts`, `template-registry.ts` and `build-provenance.ts` are read, not edited.

## Invariants, and how each is tested

| Invariant | Test |
|---|---|
| INV-1 stale bundle never replaces newer content | `harness-refresh-direction.test.ts`: the sealbox regression (a managed region carrying a block the bundle's template lacks, record at epoch bundle+1); every managed file byte-identical after refresh. Run first against unchanged code to see it red |
| INV-2 unknown fails closed | same file: absent record, unreadable JSON, `templateEpoch: "42"`, `templateEpoch: -1` each hold exactly like behind |
| INV-3 additive to DR-089 | same file: the DR-089 preservation fixtures from `merge-refresh.test.ts` re-run with verdict `ahead` give byte-identical output to today; plus a property case: under `holdReplacements`, taking the added template sections out of `mergeFile`'s output gives back `existing` exactly |
| INV-4 epoch cannot silently fail to move | `harness-provenance.test.ts`: `checkTemplateEpoch` red on a corpus with one template body changed and the old digest; green on the live corpus. The validate surface is proved end to end once, by hand, in task 2's pull request (edit a template in a scratch copy, run `npm run validate`, quote the red line) |
| INV-5 no network | the module-mock test in *Tier 0* |
| INV-6 no `.minspec/`, no change | `refreshHarnessFiles` and `writeHarnessProvenance` both throw `NotOptedInError` in a folder without `.minspec/` and leave it empty |

Every new check carries a negative control in the same test that shows it can go red.

## Build order

Each task is its own pull request, and main must be safe after every one. A hold on main is
safe only if the project can have a record, the drift baseline keeps the hold visible, and
the action the notice names exists. So the parts are built in this order:

1. **The epoch and its gate**: constants, digest, validate rule.
2. **The record**: read, write and verdict. Initialize and an `ahead` refresh then start
   writing records, and nothing holds yet. A `behind` or `unknown` refresh still writes as
   today and leaves the record alone, so it never claims an epoch the bundle did not have.
3. **The hold, off**: `mergeFile`'s option, the drift reader, the holds in `scaffold.ts`
   with their notice and baseline overlay, the override, and the command flow. The holds run
   only when a caller passes `enforceDirection: true`, which only tests do. Production
   refresh behaves as it does today, and no user can see the notice. The drift reader lands
   before anything writes the sentinel. The origin marker on the bootstrap step lands before
   a hold can reach it.
4. **The hold, on**: one task deletes `enforceDirection` and makes the hold unconditional.
   Refresh holds, the AGENTS.md hold, the re-scaffold refusal, the visible baseline and the
   working override all reach main in that one pull request. The end-to-end tests run there
   through the real command, without the switch.
5. **The extra surfaces**: Tier 0 proof, package gate, merge-order check.

Deleting the switch leaves no option that can turn the gate off.

## Design decisions and the rejected alternatives

- **Thread one boolean into the existing write sites** rather than a second "planner" pass
  that decides every write up front. A planner would be cleaner in the abstract but would
  restate `mergeFile`'s decisions, the duplicate-predicate drift this repo has paid for
  before. The dry run for the override reuses the real pass with a flag for the same reason.
- **Sentinel in the baseline** rather than leaving the held entries at their prior value.
  The prior value can equal the running bundle's hash (a second machine whose last refresh
  used the same stale bundle), which would read as no drift while a hold is live.
- **A default-off switch, deleted by the task that turns the hold on.** Rejected:
  - *Landing each hold live.* Main would hide holds, or name an action that does not exist,
    until later tasks land.
  - *One pull request for the hold, baseline and override.* It is safe, but too large for one
    T1/T2 task or a useful review.
  - *A packaging freeze.* It depends on people remembering it, and it does not protect anyone
    who builds from main.
  - *Parameters on unexported functions, with no switch.* No test could reach the hold
    through `refreshHarnessFiles` before it went live.
- **The re-scaffold is a hold target**, so a missing-markers file raises the notice and the
  override. Rejected:
  - *Letting re-scaffold through on `unknown`.* Its button is reachable from the
    auto-bootstrap refresh, which FR-6 bars from overriding, and it drops a refusal.
  - *Having the override re-scaffold the file.* One click would also overwrite user content
    outside MinSpec's section.
  - *Offering the override on every `unknown` refresh.* With nothing withheld, there is
    nothing to list (FR-6).
  - *A second confirmation inside re-scaffold.* It would be a second override. Recording the
    epoch after one file would also let that file vouch for targets nobody confirmed.
- **Comparing sections through the real writer.** Rejected:
  - *Comparing raw bodies.* It holds blank runs that never reach disk, against DQ-3.
  - *Comparing `hashSection` of the collapsed body.* It trims, so it misses a change to the
    first line's indentation.
- **Keeping the file's layout under a hold.** Rejected:
  - *Keeping only the bodies.* A stale bundle could still move sections, so the file would
    not be byte-identical as the first acceptance criterion requires.
  - *Keeping the layout without reporting it.* That is a silent skip, against FR-5.
- **The version comes from `activate`.** Rejected:
  - *Passing it as a refresh option.* It changes a call that two tests pin, and Initialize
    still needs its own source.
  - *Reading `vscode.extensions` in the refresh command.* Four existing suites that run the
    command replace `vscode` with mocks that have no `extensions` export.
  - *Importing `package.json`.* The TypeScript config has no `resolveJsonModule` and sets
    `rootDir` to `src`; the import fails with TS2732.
- **Git merge conflict plus a base comparison** for epoch collisions, rather than an
  append-only epoch-to-digest ledger in source. The ledger needs the same base comparison to
  catch an edited history line, so it adds a second structure without removing the check.
- **AGENTS slash section gated and digested.** requirements.md names two write paths; a
  third exists. Leaving it ungated would leave INV-1 false for one section of one file.

## Follow-ups (tracked)

- **SPEC-063** (clean uninstall inventory) gains the `.minspec/harness-provenance.json` row.
  Its owner is SPEC-063, already named in DR-092 *Follow-ups*; no code inventory exists to
  edit yet (grep of `packages/minspec/src` at a799afcc, when this plan was first written, found none).
- **Correcting sealbox's `minspec-ci-parity` remedy text** is cross-repo and Out of Scope in
  requirements.md; DR-092 *Follow-ups* item (d) carries it.
- **Making `template-epoch-order` a required check** is a ruleset edit, a founder act, the
  same step `dr-id-collision.yml` documents in its header. The workflow's header says so.
- **Rollback behaviour** (an older bundle meeting the record) cannot be changed by this spec
  and is stated in DR-092 *Consequences*; no task.
