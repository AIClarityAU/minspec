---
id: SPEC-501
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-002  # Signpost Integrity - a decision held in an issue comment is a register that does not know about its own decisions
aspects: [dr-create, dr-index, headless, agent-authoring, derived-artifact, no-silent-gate, blast-radius]
relates_to: [SPEC-076, SPEC-486, SPEC-096, DR-029, DR-074, DR-086, DR-108, "#1948", "#2182", "#754", "#896", "#191", "#220", "#366", "#3164"]
# Ownership is declared only for files every Clarify answer needs. Plan phase measures
# the rest (the extension-side change to `createAdr` depends on DQ-2 and DQ-3).
implements: [scripts/new-dr.ts]
affects: [package.json]  # one npm-script line; no dependency change
---

# SPEC-501: An agent can create a proposed decision record without the Command Palette

> **SPECIFICATION ONLY.** The dispatch that produced this built nothing. A human reads it,
> answers **Decisions needed (Clarify)**, and approves it through the normal
> spec-approval gate before any code changes. No DR is minted here. The one choice that
> would need a DR is DQ-1 option (b), shipping a CLI inside the extension, and this spec
> does not recommend it (FR-11).

Materializes **[#1948](https://github.com/AIClarityAU/minspec/issues/1948)**: *"No
headless path to create a DR, so an agent cannot author one even though the methodology
says it should."* Found in AIClarityAU/memory-fabric#29, where a drafted DR-002 sits in
an issue comment because the session correctly refused to hand-write the file. That DR
blocks AIClarityAU/memory-fabric#13.

This is the **write** half of the pair that SPEC-076 (headless signpost reader, `done`)
opened. SPEC-076 is the read half and names #1948 as its sibling
(`specs/minspec/SPEC-076-headless-signpost-reader/requirements.md:22-26`). This spec follows SPEC-076's shape on purpose: a
dev-time `npm run` script that calls the same library functions as the palette, refuses a
root without `.minspec/`, and prints JSON.

## One-Sentence Scope

Add `npm run new-dr -- --root <path> --title <title> [--body-file <file>] [--id DR-NNN]`,
which creates one `status: proposed` decision record and updates its `INDEX.md` entry by
calling the same `adr-manager.ts` functions as **MinSpec: Create Architecture Decision
Record**. It refuses a root that has not opted in, a duplicate id, and an unacknowledged
near-duplicate title, and it cannot set any status other than `proposed`.

## Context

### What blocks an agent today (verified on this worktree's base, `5573b44c`, `file:line`)

- **The palette command is the only caller that creates a DR.**
  `createAdrCommand` (`packages/minspec/src/commands/adr.ts:78-128`) asks for a title with
  `showInputBox`, runs the modal dedup gate `confirmNoDuplicate` (`adr.ts:43-67`), then
  calls `createAdr` (`adr.ts:110`). The T4 auto-prompt (`adr.ts:453-506`) is the second
  caller, and it also needs the editor.
- **`createAdr` itself needs no editor.** `packages/minspec/src/lib/adr-manager.ts:608-623`
  resolves the decisions folder, calls `ensureDirectory` (the SPEC-096 opt-in guard), takes
  `nextAdrNumber` (`:107`, local `max + 1`), and writes the template from
  `generateAdrContent` (`:567-605`). `adr-manager.ts` has no `vscode` import (its imports
  are at `:1-10`). `scripts/lib/delegated-approval.ts:69` already imports
  `setAdrStatus` and `regenerateDrIndex` from it headlessly, so a script can reach this
  module today. That import is the precedent, as `facts.ts` was for SPEC-076.
- **The palette never updates INDEX.md itself. The editor's file watcher does.** After a
  DR file appears, `extension.ts:617-639` waits 300 ms and calls
  `regenerateDrIndexEntries` for the changed ids (`:633`), or `regenerateDrIndex` (`:632`)
  for a full rebuild. That watcher exists only while the extension runs. So a DR written
  outside the editor gets no INDEX entry, and **Rule 8** of the validator
  (`scripts/validate-frontmatter.ts:563-576`, FATAL) then fails the build: every DR needs
  an INDEX entry whose status matches. This is the "real constraint" the issue describes.
  The watcher also swallows its own errors (`extension.ts:634-636`, "best-effort"); this
  spec does not copy that.
- **`createAdr` writes only the empty template.** It takes a title and no body
  (`adr-manager.ts:608`). An agent that has already drafted a DR has no way to hand the
  text in; it would have to create the template and then overwrite it, which is the
  hand-written file the memory-fabric session refused to make.
- **`createAdr` opens the file with a plain write** (`fs.writeFileSync(filePath, ...)`,
  `adr-manager.ts:620`). If the computed `DR-NNN-<slug>.md` already exists, it is
  overwritten. In the palette that needs a human racing themselves. Two agents on one
  checkout could do it.
- **Numbering.** `nextAdrNumber` is local `max + 1`. In this repo CLAUDE.md ("Decision
  Register") says that number is a draft and the real one comes from the collision gate
  (`scripts/check-dr-id-collision.ts`), and SPEC-486 FR-2 (`specifying`) specifies an
  allocator, `scripts/next-dr-id.ts`, that does not exist yet. In an adopter repo with one
  session, local `max + 1` is the only number available and is usually right.

### Why creating a proposed DR is not a governance act

DR-029 (accepted) says the human "writes only the trigger prompt" and that "the LLM does
all writing" (`docs/decisions/DR-029.md:23-25`). What is reserved for a human is
**acceptance**: `scripts/lib/autonomy.ts:70` lists "T3/T4 spec approval and DR acceptance"
as human acts, and DR-108 (accepted) only lets a *delegation* clear that class. Creating a
`status: proposed` record accepts nothing. This spec keeps that boundary as a hard rule
(FR-4), so the new path cannot be used to accept a decision.

### Root cause (mechanism plus missing piece)

The two steps that must not be done by hand, choosing the number and updating INDEX.md,
are reachable only through the extension host: the number through a palette command, the
INDEX through a file watcher that runs only inside the editor. No script calls them
together. The validator (Rule 8) correctly rejects a hand-written DR, so the gate works;
what is missing is a non-editor caller that satisfies it. SPEC-076 found the same pattern
on the read side: the library was editor-free, and only the caller was missing.

## Functional requirements

- **FR-1 (one implementation, two callers).** The script MUST create the record by calling
  `createAdr` from `packages/minspec/src/lib/adr-manager.ts`, and MUST update the INDEX by
  calling `regenerateDrIndexEntries` (or `regenerateDrIndex` where FR-6 says so) from the
  same module. It MUST NOT contain its own template, numbering, slug, frontmatter or INDEX
  rendering. Any new capability the script needs (an explicit id, a drafted body,
  exclusive create) is added to `createAdr` itself, so the palette command and the script
  keep calling one function. *Rationale: the issue's own stated cost of option one is
  "the CLI becomes a surface that can drift from the palette command unless one calls the
  other". SPEC-076 FR-1 answered the same risk the same way.*

- **FR-2 (refuse a root that never opted in).** Before any write, the script MUST check
  `<root>/.minspec/` with `assertOptedIn` (`packages/minspec/src/lib/opt-in.ts:107`) and,
  if it is missing, exit non-zero with the failure code `not-a-minspec-project`, write
  nothing, and create no directory. `ensureDirectory` inside `createAdr` already refuses to
  create `.minspec/`, but it would still create a missing `docs/decisions/` in a
  non-MinSpec repo. The explicit check closes that before it happens (constitution
  invariant 3).

- **FR-3 (exclusive create, never overwrite).** The record file MUST be created with an
  exclusive-create open (`O_EXCL`, the `wx` flag), so an existing file is never
  overwritten, whether it came from the computed number or from `--id`. The script MUST
  also refuse, before writing, when any file in the decisions folder already declares
  the same id (in its name or in its `id:` frontmatter), because two files can share an
  id while having different slugs. The refusal names the existing file. The palette path
  gets the same exclusive create, because it calls the same function (FR-1).

- **FR-4 (proposed only, never accepted).** The created record's frontmatter `status:` is
  always `proposed`, written by the template, never taken from input. The script has no
  flag that sets another status. If a supplied body (FR-5) contains its own frontmatter
  block, the script refuses it (reusing `detectDoubledFrontmatter`,
  `adr-manager.ts:531`). If the body's prose states a different status, the script refuses
  it with the same parity check the status commands use (`assertBodyStatusParity`,
  `adr-manager.ts:893`). Acceptance stays a palette act, or a DR-108 delegated act; this
  spec adds no path to it.

- **FR-5 (a drafted body goes in whole).** `--body-file <path>` supplies the text below
  the H1. The script writes the generated frontmatter and the `# DR-NNN: <title>` heading,
  then the file's contents verbatim, in place of the template sections. Without
  `--body-file`, it writes the standard template, the same as the palette. The body file
  is read as UTF-8 through `text-io` (as `regenerateDrIndex` reads INDEX.md), and an
  unreadable or empty file is a refusal, not a fallback to the template. The script does
  not check the body's section headings. The validator's existing DR rules are the
  check, and FR-7 runs them.

- **FR-6 (INDEX updated in the same run, for this entry only).** After the record is
  written, the script MUST update INDEX.md with
  `regenerateDrIndexEntries(root, [id])`. That changes only the new record's entry, the
  same narrow change the editor watcher makes (`extension.ts:633`, #896). It MUST NOT run
  a full `regenerateDrIndex` when an INDEX already exists, because a full rebuild rewrites
  every entry: it would "fix" unrelated drift as a side effect of creating one record,
  and it would widen the INDEX merge conflicts that SPEC-486 is about.
  `regenerateDrIndexEntries` already falls back to a full build when there is no INDEX
  yet (`adr-manager.ts:1374`). Curated summaries (#191) survive, because both functions
  keep them.

- **FR-7 (check the result, and undo on failure).** After FR-6, the script MUST run
  `validateDrIndexStatus` (`adr-manager.ts:1462`, the function behind Rule 8) on the
  decisions folder and fail if any drift names the new id. If the INDEX update or this
  check fails, the script MUST delete the record file it created in this run (and only
  that file), restore INDEX.md to its prior bytes, and exit non-zero with the reason. It
  never leaves a DR without its INDEX entry, and it never swallows the error as the
  editor watcher does (`extension.ts:634-636`). Drift on *other* ids that existed before
  the run is reported on stderr and does not fail the run, because this run did not cause
  it.

- **FR-8 (the dedup gate is a refusal, not a modal).** Before writing, the script MUST
  call `findSimilarAdrs` (`adr-manager.ts:1589`), the same check the palette's
  `confirmNoDuplicate` uses. If any in-force record is similar, it refuses, exits
  non-zero, and lists each similar id with its title and score. The run proceeds only
  when the caller passes `--not-duplicate-of DR-AAA[,DR-BBB]` naming **every** similar id
  the check returned. A flag that names some but not all of them is still a refusal.
  *Rationale: the palette's "Create anyway" is a human looking at the match. A blanket
  `--force` would let an agent skip the look. Naming each id makes the agent state that it
  saw each one, and the PR diff shows the claim.*

- **FR-9 (the number).** With `--id DR-NNN`, the script uses exactly that id (subject to
  FR-3). Without it, it uses `nextAdrNumber`, the palette's local `max + 1`. Either way
  the JSON output records where the number came from: `idSource: "explicit"` or
  `idSource: "local-max"`. When the root is this repository (detected by the presence of
  `scripts/check-dr-id-collision.ts` under the root) and no `--id` was given, the script
  also prints a stderr warning that the number is a draft and the collision gate names the
  real one, quoting CLAUDE.md's "Decision Register" rule. The script itself makes no
  network call and does not read open PRs (invariant 1). Once SPEC-486 FR-2's
  `next-dr-id.ts` exists, dispatch passes its id through `--id`. This spec does not call
  it.

- **FR-10 (output contract).** On stdout the script prints one JSON object and nothing
  else:
  `{ "ok": true, "id": "DR-NNN", "file": "<path relative to root>", "index": "<path>",
  "idSource": "explicit" | "local-max", "similarAcknowledged": ["DR-AAA"] }`, or on
  failure `{ "ok": false, "code": "<code>", "message": "<text>" }`. The failure codes form
  a closed set: `usage`, `not-a-minspec-project`, `id-taken`, `similar-exists`,
  `bad-body`, `index-update-failed`. Every failure is also one line on stderr. Exit `0` on
  success, `1` on a refusal or failure, `2` on a usage error. The JSON contains no
  timestamp beyond the record's own `date:`.

- **FR-11 (where it lives, and what it does not ship).** The script is
  `scripts/new-dr.ts`, run as `npm run new-dr -- ...` through `npx tsx`, the same as
  `npm run next-task` (SPEC-076) and `npm run facts`. It is dev-time tooling in this
  repository, takes the target project through `--root`, and is not packaged into the
  `.vsix`. It adds no `bin` entry and no dependency. Nothing here is copied into adopter
  repositories by `scaffold.ts` or the template registry. An agent working in an adopter
  repo (the memory-fabric case) uses it through a session that has this repository
  checked out, as the Chief-of-Staff loop already does for `next-task`. Shipping a CLI to
  adopters is DQ-1 option (b), not this spec.

- **FR-12 (does not commit, push, or open anything).** The script writes two files at most
  (the record and INDEX.md) and touches git not at all. It does not commit (DR-124's
  commit-on-approve is about approvals, and creation is not one), does not push, and does
  not open the editor. The caller commits the two files together.

## Acceptance criteria

- **AC-1 (FR-1, FR-6, the issue's own case).** In a fixture root with `.minspec/`, three
  existing DRs and a managed INDEX.md, `new-dr --title T --body-file B` creates
  `DR-004-<slug>.md` with `status: proposed`, the body of B under the H1, and an INDEX
  entry for DR-004. `npm run validate`'s Rule 8 check (`validateDrIndexStatus`) reports no
  drift on the result. The other three INDEX entries are byte-identical to before, even
  when one of them had drifted before the run (the control that shows FR-6 is scoped).
- **AC-2 (FR-1, palette parity).** For the same fixture and title, with no body, the
  record the script writes is byte-identical to what `createAdr` writes when called
  in-process with the same clock date. A test also asserts the
  script contains no template text and no `max + 1` logic of its own, so an inlined copy
  fails the build (the SPEC-076 AC-4 pattern).
- **AC-3 (FR-2).** A root without `.minspec/` returns `not-a-minspec-project`, exit `1`,
  and the root's directory listing is identical before and after (no `docs/decisions/`
  created).
- **AC-4 (FR-3).** `--id DR-002` where DR-002 exists returns `id-taken` naming the file,
  and the existing file is byte-identical afterwards. A second fixture where a file
  `DR-005-other.md` exists and `--id DR-005` with a different title is given also
  refuses, which shows the check is on the id, not on the file name. A test that makes
  `nextAdrNumber` return an id whose file already exists shows the exclusive create
  refuses instead of overwriting.
- **AC-5 (FR-4).** A body file starting with a `---` frontmatter block returns `bad-body`.
  A body whose status prose says "Accepted" returns `bad-body`. No flag combination
  produces a record whose `status:` is not `proposed` (asserted by enumerating the
  script's accepted flags).
- **AC-6 (FR-7).** With INDEX.md made unwritable (or the update stubbed to throw), the run
  returns `index-update-failed`, exit `1`, the new record file does not exist, and INDEX.md
  is byte-identical to before.
- **AC-7 (FR-8).** With an in-force DR titled close to the new title, the run returns
  `similar-exists` listing that id. Repeating with `--not-duplicate-of` naming it succeeds.
  With two similar records and a flag naming one, it still refuses. A superseded record
  with the same title does not trigger the refusal (same filter as the palette).
- **AC-8 (FR-9).** Without `--id`, `idSource` is `local-max`. With it, `explicit`. In a
  root containing `scripts/check-dr-id-collision.ts` and no `--id`, stderr carries the
  draft-number warning; in a root without that file it does not.
- **AC-9 (FR-10).** stdout parses as one JSON object with no other text on success and on
  each failure code, and each failure also reaches stderr.
- **AC-10 (FR-11, FR-12, offline and no editor).** The script's import closure contains no
  `vscode` module (a test walks it, as SPEC-076 INV-5 does). The script contains no
  `child_process`, `gh`, `git` or network call. The packaged `.vsix` file list does not
  contain `new-dr`.
- **AC-11 (the original blocker, end to end).** Pointed at a copy of memory-fabric's tree
  with the drafted DR-002 body from memory-fabric#29 as `--body-file`, the run creates
  the record and the INDEX entry, and that repo's own validator passes on the result.
  Recorded in the PR as the command and its output, not asserted from reading the code.

## Invariants this must not break

1. **Offline core (constitution invariant 1).** No network call, directly or transitively.
   The script reads and writes the target root's files only.
2. **No silent gate (constitution invariant 2).** Every refusal is visible on stderr and in
   the JSON, with a non-zero exit. The INDEX update is checked (FR-7), never best-effort.
   Rule 8 keeps its meaning and stays FATAL; this spec satisfies it and does not relax it.
   No step uses `DR_INDEX_GATE_OFF`.
3. **Blast radius (constitution invariant 3, DR-074).** The script writes only inside a
   root that has `.minspec/` (FR-2), and ships nothing to other repos (FR-11).
4. **Acceptance stays human or delegated (DR-029, DR-108, `autonomy.ts:70`).** The new
   path creates `proposed` records only (FR-4).
5. **One implementation of a DR.** Template, numbering, slug and INDEX rendering live only
   in `adr-manager.ts`; the palette and the script both call it (FR-1).
6. **Accepted DRs are never overwritten** (the #1209 near-miss recorded under #1226). FR-3
   applies to every caller of `createAdr`, the palette included.
7. **Curated INDEX summaries survive (#191, #220).** FR-6 changes one entry and keeps the
   rest.
8. **G-7, editor-native enforcement.** This adds a writer outside the editor, so it must
   enforce what the editor enforces at the same point: the opt-in check, the dedup check,
   and the INDEX entry. SPEC-076 INV-3 said "MinSpec still has no CLI that can advance a
   phase"; that stays true, because creating a proposed record advances no phase and
   accepts nothing.

## Decisions needed (Clarify)

**DQ-1. Where does the headless path live?**
- (a) **Dev-time script in this repo, `npm run new-dr -- --root <path>`, as SPEC-076 did
  for the read half (FR-11)** **(rec)**. Smallest change, no new shipped surface, no DR
  needed (deleting a script undoes it in minutes), and it serves the Chief-of-Staff loop
  that found the gap. Cost: an agent in an adopter repo can use it only from a session
  that also has this repository checked out. A third-party adopter without the monorepo
  still has only the palette.
- (b) Ship a CLI (`bin`) with the extension package so any adopter's agent can run it.
  Cost: it contradicts G-7 ("not bolted on as a separate CLI") and CLAUDE.md's "never
  suggest a `minspec` shell command", so it needs a DR that amends both. It also becomes
  a public surface with versioning to keep.
- (c) Leave creation human-only and add a palette command that takes a drafted body
  (issue option two). Cost: one human round trip per DR remains, which is the thing that
  blocks the autonomous lanes.

**DQ-2. Should the palette command get the same exclusive create and body support?**
- (a) **Yes, exclusive create applies to every caller, because it is inside `createAdr`
  (FR-3). Body support is a parameter the palette simply does not pass** **(rec)**.
  Cost: the change touches extension code (`adr-manager.ts`), so it goes through a `.vsix`
  rebuild and the extension's own tests, not just a script.
- (b) Script-only: the script writes its own file with `wx` and the palette keeps its plain
  write. Cost: two write paths for one artifact, which is the drift FR-1 exists to stop,
  and the palette keeps its overwrite hole.

**DQ-3. What does the script do without `--id` in this repository?**
- (a) **Use local `max + 1` and print a stderr warning that the number is a draft (FR-9)**
  **(rec)**. Same behaviour as the palette, and the collision gate still names the real
  number. Cost: the warning is advisory, and the collision gate is advisory too
  (SPEC-486 FR-1), so a wrong draft number can still reach a PR until SPEC-486 lands.
- (b) Require `--id` whenever the root has the collision-gate script. Cost: until
  SPEC-486's `next-dr-id.ts` exists there is no offline way for an agent to get a better
  number, so this would block DR creation in this repo, the opposite of the issue's goal.

**DQ-4. Is `--not-duplicate-of` naming each similar id the right override for the dedup
check (FR-8)?**
- (a) **Yes, name every similar id** **(rec)**. The PR diff shows which near-duplicates
  the agent claims to have read. Cost: the similarity check is a title-word overlap
  (Jaccard at 0.3, `adr-manager.ts:1559`), so a noisy match forces an extra flag, and an
  agent can still name the ids without reading them. It makes the claim visible; it does
  not prove the reading.
- (b) A plain `--force`. Cost: no record of which matches were seen.

## Out of scope

- DR acceptance, status changes, supersession, and amendment links. They stay palette (or
  DR-108 delegated) acts.
- DR id allocation across branches and PRs, and INDEX merge conflicts. Those are SPEC-486
  (`next-dr-id.ts`, the INDEX merge driver). This spec only takes an explicit `--id` so
  that allocator can feed it.
- Making the INDEX entry atomic with the DR commit (the #366 spec). This script writes both
  files in one run; committing them together is the caller's job (FR-12).
- Teaching adopter-repo agents that the script exists (a CLAUDE.md template line or
  skill). That ships prose to adopters and is a separate decision under DQ-1.
