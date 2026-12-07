---
id: SPEC-500
type: requirements
status: planning
tier: T3
product: minspec
epic: EPIC-002  # Signpost Integrity - a `done` spec whose criteria are all unticked is a status nothing can confirm or refute
aspects: [validator, acceptance-criteria, lifecycle, close-out, signpost, no-silent-gate, tier-0]
relates_to: [DR-102, DR-003, DR-123, SPEC-130, SPEC-022, SPEC-341, "#1917", "#1595", "#1751", "#137", "#224", "#225", "#1800"]
# Ownership declared in Specify, before approval mints a hash (SPEC-051). The one NEW file
# is the rule's test. Everything else the build touches already exists and is owned
# elsewhere, so it is listed under `affects:`. INLINE list form on purpose (#1961).
implements: [packages/minspec/tests/acceptance-reconcile.test.ts]
affects: [packages/minspec/src/lib/spec-validator.ts, packages/minspec/src/lib/artifact-graph.ts, packages/minspec/src/lib/config.ts, scripts/validate-frontmatter.ts, scripts/lib/close-finished-specs.ts]
phases:
  specify: done
  clarify: done
  plan: in-progress
  tasks: pending
  implement: pending
---

# SPEC-500: A spec cannot claim `done` while its acceptance criteria are unticked

> **SPECIFICATION ONLY.** Nothing is built by the dispatch that produced this. A human
> reads it, checks the four questions under **Decisions needed (Clarify)**, and approves it
> through the normal spec-approval gate before any code changes.

Materializes **[#1917](https://github.com/AIClarityAU/minspec/issues/1917)** - *"a spec can
be marked done with none of its acceptance criteria ticked, and ticking them would void its
approval."*

**Half of #1917 is already decided elsewhere; this spec is the other half.** The issue's
recommended option has two parts:

1. *Tick state leaves the approval hash.* That is
   **[DR-102](../../../docs/decisions/DR-102.md)** (checkbox state leaves the canonical
   approval hash, `accepted` 2026-10-04) and its build spec **SPEC-130** (checkbox state
   leaves the approval hash, `status: planning`). SPEC-130 normalizes every ticked task-list
   line in the body, which covers the acceptance-criteria section #1917 asks for. The issue
   suggested folding this into #1800 (DR-088, ownership leaves the hash); DR-102 chose a
   separate step instead, and this spec does not reopen that.
2. *A reconciliation rule* - error on `done` with an unticked criterion; warn when every task
   is ticked but the criteria are not. **No spec covers this.** SPEC-130 lists "verifying
   that a ticked criterion is actually met" as out of scope, and SPEC-341 (per-repo severity
   elevation) only checks that criteria are *present*. This spec is that rule.

**No new decision record.** The rule is a validator check and a close-out predicate; removing
it is a revert of one pull request with no stored state to unwind, well under a day (DR-359
ADR filter). The one irreversible choice in this area, what the hash covers, is DR-102's.

**Id note.** SPEC-500 was reserved for this dispatch by the open-PR-aware allocator. No
earlier spec for #1917 exists (`grep -rl 1917 specs docs/decisions` returned nothing on
`5573b44c`).

**Tier note.** T3 (full spec cycle). Five existing source files plus one new test, one
config key, and a corpus backfill of five specs (DQ-2). It does not change the hash contract
(that is SPEC-130's T4 change), so it is not T4.

## One-Sentence Scope

Add a validator rule that refuses `done` on a spec whose acceptance-criteria checkboxes are
not all ticked, make the close-out predicate refuse to close such a spec, and bring the five
specs that violate it today into line - without voiding any approval.

## Context - what the code does today (read at `5573b44c`, 2026-12-04, not inferred)

- **Presence only.** `hasAcceptanceCriteria` (`packages/minspec/src/lib/spec-validator.ts:394-406`)
  returns true when a heading named `acceptance criteria`, `acceptance` or `success criteria`
  exists, or when `CHECKBOX_RE = /- \[[ xX]\]/` (`:392`) matches in the Specify or
  Requirements section. The regex matches ticked and unticked alike. The only rule built on
  it is `acceptance.missing` (`:683-690`), error at T3/T4. No rule reads tick state of
  criteria.
- **The close-out predicate ignores criteria.** `implementCloseoutKind` (`:1144-1165`)
  returns `finished` when `phases.implement: in-progress`, the approval is `approved`, every
  task is ticked (`readSpecTaskTally`, `artifact-graph.ts:406`) and every `implements:` path
  exists. The drain's writer `scripts/lib/close-finished-specs.ts` then writes
  `implement: done` + `status: done` (its PR body, `:325`). **So the machine closes specs
  today without looking at their acceptance criteria**; once a reconciliation rule exists,
  this writer would produce violations of it unless it shares the predicate.
- **Ticking voids approval today.** `canonicalizeSpec` (`packages/shared/src/canonical.ts:89-123`)
  strips only `status` and `phases`; it has no checkbox step. SPEC-130 adds one but is not
  built. Until it ships, ticking a criterion in an approved spec makes the approval `stale`.
- **Config precedent.** `implementCloseout?: 'warn' | 'error'` (`config.ts:85`, default
  `'warn'` at `:182`) sets the close-out rules' severity; `scripts/validate-frontmatter.ts:1118-1150`
  runs them over every `requirements.md`/`spec.md` with a no-silent-skip catch.
- **The portable validator** `.minspec/hooks/validate.py` (managed block `validate-py`)
  checks only `id:` and `type: domain` frontmatter. It has no section parser.

### Measured at `5573b44c`

Checkbox lines (task-list marker, then `[ ]` or `[x]`/`[X]`) inside any heading whose text
contains `acceptance` or `success criteria`, down to the next heading of the same or higher
level, on primary specs (`requirements.md` / single-file). Script run in the Specify session;
the Plan phase re-measures (FR-9).

| Spec | `status` | `phases.implement` | unticked | ticked | approval sidecar |
|---|---|---|---|---|---|
| SPEC-007 (epic grouping) | done | (absent) | 11 | 0 | yes |
| SPEC-029 (approval staleness UX) | done | done | 8 | 0 | yes |
| SPEC-085 (backlog fetch consent) | done | done | 11 | 0 | yes |
| SPEC-086 (remove scroogellm upsell) | done | done | 10 | 0 | yes |
| SPEC-096 (opt-in marker single creator) | done | done | 11 | 0 | yes |

Four more `done` specs (SPEC-038, SPEC-040, SPEC-043, SPEC-076) have an acceptance section
with **zero** checkboxes (criteria written as prose or tables). Of `implementing` primary
specs, 16 have every criterion unticked and none ticked, 1 is partial. #1917's 2026-09-11
table listed SPEC-007, SPEC-029 and SPEC-017. SPEC-085, SPEC-086 and SPEC-096 did not exist at
that commit (`fc5208e4`; SPEC-085's `requirements.md` was added 2026-10-01): they were written
and reached `done` since, the defect recurring three times while #1917 waited.

## Functional Requirements

- **FR-1 (criteria tally - one reader).** A pure function MUST return, for a spec body, the
  count of total and unticked acceptance-criteria items. An item is a line that is a
  task-list line by the same line rule `tallyTaskLines` uses (`artifact-graph.ts:359`),
  outside a fenced code block, inside a *criteria section*. A criteria section is a heading
  whose text, case-insensitively, contains one of the phrases `hasAcceptanceCriteria`
  already recognizes (`acceptance criteria`, `acceptance`, `success criteria`), and runs to
  the next heading of the same or a higher level (so its sub-headings are included). The
  phrase list MUST be one shared constant used by both `hasAcceptanceCriteria` and this
  tally, so presence and completeness cannot disagree on what the section is. The tally
  MUST report an unterminated fence, as `TaskTally` does.
- **FR-2 (`acceptance.done-unticked`).** On a primary spec (`isPrimarySpec`) whose
  `status` is `done` **or** whose `phases.implement` is `done`, the validator MUST emit
  `acceptance.done-unticked` when the FR-1 tally has at least one unticked item. The message
  MUST give the count (`N of M acceptance criteria unticked`) and the first unticked item's
  text. The fix hint MUST name both honest exits: tick each criterion that is met, citing
  its evidence in the commit; or move the status back until it is.
- **FR-3 (severity, and the hash trap).** The rule's severity comes from a new config key
  `acceptanceReconcile?: 'warn' | 'error'`, default per DQ-1. Independently of config, the
  rule MUST NOT be an error when ticking would void the approval: it computes
  `specHash(raw)` and `specHash(raw')`, where `raw'` is `raw` with every unticked criterion
  ticked, and if they differ it emits a **warning** whose message says that ticking would
  void the approval and names SPEC-130 as the fix. This keeps the rule from forcing an
  approval-voiding edit before SPEC-130 ships, and retires itself the moment it does, with
  no flag to remember to flip.
- **FR-4 (silent only where the count is not knowledge).** The rule is silent when the
  tally has zero items (criteria written without checkboxes, or no criteria section - the
  latter is `acceptance.missing`'s job) and when the fence is unterminated. It is never
  silent because the file could not be read: `validate-frontmatter.ts` reports that, as it
  does for the close-out rules (`:1140-1150`).
- **FR-5 (close-out shares the predicate).** `implementCloseoutKind` MUST NOT return
  `finished` while the FR-1 tally has an unticked item. In that state - every task ticked,
  code on disk, approved, criteria open - it returns a new kind, `criteria-open`, which
  `validateImplementCloseout` reports as `implement.criteria-open` (severity from
  `implementCloseout`). The fix hint says criteria are ticked by a human or agent with
  per-criterion evidence, never by the close-out writer. Because `close-finished-specs.ts`
  acts only on `finished`, it stops closing such specs with no change to its own logic
  beyond what the shared predicate returns; the Plan phase confirms this by reading it.
- **FR-6 (no writer ticks).** No code path added by this spec writes a checkbox. Ticks are
  claims (#1917 Limits; #1595's rule that a machine never ticks without per-item evidence).
- **FR-7 (single-file and split layouts).** In split layout the rule runs on
  `requirements.md` only (the file that carries criteria, as `acceptance.missing` does at
  `:682`). In single-file layout it runs on the spec file. Sibling `design.md`/`tasks.md`
  are never checked for criteria.
- **FR-8 (corpus backfill).** The implementing pull request MUST leave `npm run validate`
  free of `acceptance.done-unticked` errors on `main`, by the route DQ-2 selects. It MUST NOT
  add an exemption list.
- **FR-9 (re-measure).** The Plan phase recomputes the Measured table at its own commit and
  records it in `design.md`; the backfill (FR-8) works from that table, not this one.
- **FR-10 (portable validator).** Per DQ-3.

## Contract

```ts
// packages/minspec/src/lib/artifact-graph.ts (or spec-validator.ts - Plan decides)
export interface CriteriaTally {
  total: number;          // task-list lines inside criteria sections, outside fences
  remaining: number;      // of those, unticked
  firstOpen?: string;     // text of the first unticked item (taskItemText shape)
  unterminatedFence?: boolean;
}
export function tallyAcceptanceCriteria(body: string): CriteriaTally;

// packages/minspec/src/lib/config.ts
readonly acceptanceReconcile?: 'warn' | 'error';

// spec-validator.ts - new rule ids
'acceptance.done-unticked'   // FR-2/FR-3
'implement.criteria-open'    // FR-5; implementCloseoutKind gains 'criteria-open'
```

## Acceptance Criteria

- [ ] (FR-1) A body with criteria under `## Acceptance Criteria` and a `### Sub` heading
      below it counts both; a checkbox under the next `##` heading is not counted; a
      checkbox inside a fenced block in the section is not counted.
- [ ] (FR-1) `hasAcceptanceCriteria` and `tallyAcceptanceCriteria` read the phrase list from
      one constant (a test mutates the constant and both change).
- [ ] (FR-2) A primary spec at `status: done` with 1 of 3 criteria unticked yields
      `acceptance.done-unticked` naming `1 of 3` and the unticked item's text; the same spec
      at `phases.implement: done` with `status: implementing` also yields it.
- [ ] (FR-2) The same spec with all three ticked yields no finding; at `status: implementing`
      with none ticked yields no `acceptance.done-unticked`.
- [ ] (FR-3) With `acceptanceReconcile: 'error'` and today's canonicalizer, the finding is a
      warning whose message says ticking would void the approval; with a canonicalizer stub
      that normalizes ticks, it is an error. (Mutation: removing the hash comparison makes the
      first case an error and fails the test.)
- [ ] (FR-4) Zero checkboxes in the criteria section, and an unterminated fence, both yield
      no `acceptance.done-unticked`; an unreadable spec file is reported by
      `validate-frontmatter.ts`, not skipped.
- [ ] (FR-5) Every task ticked, code on disk, approved, one criterion unticked:
      `implementCloseoutKind` returns `criteria-open`, not `finished`, and
      `implement.criteria-open` is reported. With the criterion ticked it returns `finished`.
- [ ] (FR-5) `close-finished-specs.ts` given a `criteria-open` spec writes nothing for it.
- [ ] (FR-6) No file in the implementing diff writes a `[x]` into a spec, except the
      DQ-2 backfill edits, each of which cites evidence.
- [ ] (FR-7) A split-layout `tasks.md` with an `## Acceptance` heading is not checked.
- [ ] (FR-8) `npm run validate` on the implementing branch reports no
      `acceptance.done-unticked` error, and no exemption list exists.
- [ ] Tests run under `npx vitest` (the form CI uses), not only `npm test`.

## Invariants (must not break)

- **INV-1 (offline; constitution invariant 1).** The tally and rule are pure string
  functions plus the existing `specHash`; no network, no new dependency.
- **INV-2 (no silent gate; constitution invariant 2).** An unreadable file or unlistable
  corpus is reported, never dropped (FR-4). No exemption list (FR-8). The warning-cap of
  FR-3 is visible in the finding's own message, never a silent downgrade.
- **INV-3 (blast radius; constitution invariant 3).** Nothing new is written outside the
  repository being validated; the rule runs only where MinSpec's validator already runs.
- **INV-4 (no approval is voided by this spec).** This spec changes no hashed byte of any
  approved spec except under DQ-2's route, and that route ticks only after SPEC-130 makes
  ticks hash-neutral (verified by computing the hash before and after, per spec). The hash
  contract (`canonical.ts`, `canonical.py`) is not in this diff.
- **INV-5 (gate and writer agree).** One predicate decides "finished"; the validator and the
  close-out writer both call it (FR-5), as #1595 established.
- **INV-6 (presence rule unchanged).** `acceptance.missing` keeps its current behaviour and
  severity.

## Decisions needed (Clarify)

Each question names a recommended option. Under DR-123 (who closes Clarify on a T3 spec),
the `Recorded selection` lines below were copied by the agent that wrote this spec from the
option marked recommended; **no human chose them**, and approving this spec ratifies them.

### DQ-1 - Default severity of `acceptance.done-unticked`

- **Option A - default `'error'`, capped to warning by the FR-3 hash probe (rec).** Matches
  #1917's ask; the probe means it can never force an approval-voiding edit. **Cost: the
  rule's effective severity changes when SPEC-130 ships, without any config edit; a reader
  who sees a warning today and an error later must read the message to know why.**
- **Option B - default `'warn'`, ratchet to error by config later** (the `implementCloseout`
  precedent). Cost: the ratchet is a later human edit nothing schedules; the close-out
  ratchet is still at `warn` today, and the defect recurred three times while #1917 waited.
- **Option C - error, no probe.** Cost: before SPEC-130 ships, every finished spec must have
  its approval voided to pass validation - the trap #1917 names.

Recorded selection: **Option A** (agent-copied from the recommended option; no human chose it).

### DQ-2 - The five `done` specs that violate the rule today

- **Option A - verify-then-tick, demote what cannot be verified (rec).** After SPEC-130 is
  merged, the implementing pull request checks each of the ~51 criteria in SPEC-007,
  SPEC-029, SPEC-085, SPEC-086 and SPEC-096 against `main`, ticks only those it can cite
  (`file:line` or a test name, listed in the PR body per criterion), and moves any spec with
  an unverifiable criterion back to `implementing` / `phases.implement: in-progress`.
  The ai-review skeptic voter gets one falsifiable claim per tick. **Cost: the ticks are
  agent claims, not proof; and it makes this build wait for SPEC-130 to merge, or the
  ticks void five approvals.**
- **Option B - demote all five now, tick nothing.** Honest about what is unverified and needs
  no SPEC-130 ordering. Cost: five specs whose features probably shipped reappear as
  implementing work in the signpost, and someone verifies them later anyway.
- **Option C - grandfather them with an exemption list.** Cost: a permanent hole in the gate,
  which INV-2 forbids; listed only to be rejected.

Recorded selection: **Option A** (agent-copied from the recommended option; no human chose
it). Under Option A, if SPEC-130 has not merged when this spec is built, the build ships the
rule (which FR-3 caps to warning, so `main` stays green) and the backfill waits; it does not
tick early.

### DQ-3 - The portable `validate.py`

- **Option A - Node validator only in this spec; the portable twin is a follow-up (rec).**
  `validate.py` today has no section parser; adding one is a second implementation of
  heading-scoping, fence tracking and the task-line rule, which needs its own parity test.
  **Cost: an adopter who runs only the scaffolded pre-commit hook, not the extension's
  validator, gets no reconciliation check until the follow-up ships.**
- **Option B - add it to `validate.py` here, with a Node/Python parity test over the spec
  corpus.** Cost: widens a T3 change into a twin-parity surface (the SPEC-022 INV-2 pattern),
  roughly doubling the build.

Recorded selection: **Option A** (agent-copied from the recommended option; no human chose it).

### DQ-4 - Does a spec with criteria written as prose or a table count as reconciled?

Four `done` specs (SPEC-038, SPEC-040, SPEC-043, SPEC-076) have an acceptance section and no
checkboxes in it.

- **Option A - silent (rec).** FR-4: zero items is not knowledge. **Cost: a spec can escape
  the rule by writing its criteria as prose; the rule constrains checkbox criteria only.**
- **Option B - warn on `done` with a criteria section and zero checkboxes.** Cost: four
  immediate findings on specs that were never written in checkbox form, and an authoring
  rule ("criteria must be checkboxes") that no spec or DR has adopted.

Recorded selection: **Option A** (agent-copied from the recommended option; no human chose it).

## Out of Scope

- **What the hash covers.** DR-102 / SPEC-130. This spec reads `specHash`, never changes it.
- **Proving a ticked criterion is met.** A tick is a claim (#1917 Limits).
- **Tick state of criteria while `implementing`**, beyond FR-5's close-out case.
- **Where implementation progress lives for a spec without `tasks.md`** - #225.
- **SPEC-017 (trust dashboard)**, listed in #1917 at `implementing`: it is not `done`, so the
  rule does not apply; FR-5 covers it if its tasks are all ticked.

## Risks

| Risk | Likelihood · Impact | Mitigation |
|---|---|---|
| Built before SPEC-130, an error forces approval-voiding ticks | Medium · High | FR-3 probe caps to warning; DQ-2 backfill waits |
| Close-out writer keeps closing specs with open criteria | Certain without FR-5 · Medium | FR-5 shared predicate; AC on the writer |
| Agent ticks criteria it did not verify | Medium · Medium | DQ-2 per-criterion citation; ai-review skeptic voter |
| Heading phrase `acceptance` matches an unrelated heading | Low · Low | Same phrase list `acceptance.missing` already uses; FR-1 single constant |
| Measured table is stale by build time | Certain · Low | FR-9 re-measure |

## Follow-ups (tracked)

- Portable `validate.py` reconciliation rule (DQ-3 Option A). **Not yet filed** - the
  dispatch that wrote this spec has no network access; to be filed as an issue before this
  spec is approved, and its number written here.
- SPEC-130 (checkbox state leaves the approval hash) must merge before DQ-2's backfill -
  already tracked by SPEC-130 itself.

## Traceability

- Issue: #1917. Rationale for the hash half: DR-102. Close-out precedent: #1595, #1751.
- Closest neighbours: SPEC-130 (hash), SPEC-341 (presence severity), SPEC-022 (canonical hash).
