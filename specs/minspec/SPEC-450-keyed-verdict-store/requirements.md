---
id: SPEC-450
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-010  # Reviewer Across All Approvables - this is the substrate incremental re-review is built on
aspects: [reviewer, verdict-store, cache-key, tier-0, offline, no-silent-gate, never-wrong]
depends_on: [SPEC-031]
relates_to: [SPEC-031, SPEC-498, SPEC-293, DR-079, DR-104, DR-097, DR-003, "#653", "#453", "#1647"]
# Ownership declared in Specify, before approval mints a hash (SPEC-038). New: the pure
# lookup module and its test. Modified: review-pr.sh (record write) and shared index
# (export), .gitignore (machine-local store).
implements: [packages/shared/src/verdict-store.ts, packages/shared/tests/verdict-store.test.ts]
affects: [packages/shared/src/index.ts, scripts/review-pr.sh, .gitignore]
phases:
  specify: done
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# SPEC-450: Keyed verdict store - a cached review pass is valid only for the exact bytes, rubric and voter that produced it

## In plain terms

Today every dev-time re-review through `scripts/review-pr.sh` re-runs from scratch and
remembers nothing. (The CI ai-review path is different: it already carries a verdict across
a push that changes nothing the voters see - see "Relation to the CI reuse machinery"
below.) Incremental
re-review (#453) needs to ask "did voter V already pass *these exact bytes* under
*this exact rubric*?". This spec adds only the memory and the question: a small
machine-local record of each verdict, and one pure function that answers the question
and says "no" whenever the answer is not provably yes. Nothing consumes it yet.

**Issue:** [#653](https://github.com/AIClarityAU/minspec/issues/653) - prerequisite for
[#453](https://github.com/AIClarityAU/minspec/issues/453) (voter-skip, delta re-scoping).
**Design rests on:** SPEC-031 (the reviewer), DR-079 (verdict travels out of band as a
structured object - the record is written from that object, never parsed from prose).

## Relation to the CI reuse machinery

This spec does not add a second reuse scheme next to the CI one; it covers the path the CI
one does not reach. Read at `.github/scripts/ai-review-guard.js` on the branch base:

- **Live in CI - verdict carry (DR-104).** `planVerdictCarry` (line 1513), called from the
  `carry` step of `.github/workflows/ai-review.yml` (line 436), carries a pass when the
  input hash and the panel key (`reviewPanelKey`, line 990, over the blobs in
  `PANEL_KEY_PATHS`, line 947) both match. It is SHA-bound and rebuilt per run from git
  objects; it keeps no store.
- **Present, unwired - per-voter reuse (DR-097).** `selectVotersToRun` (line 745) and
  `findReattestableVerdict` (line 816) key on head SHA and patch fingerprint, not on the
  reviewer. No workflow or script calls them.
- **SPEC-498** (`specifying`, #1647) binds the CI carry to the whole review prompt instead of
  a hand-kept file list, and closes the two unwired functions above.
- **SPEC-293** (`planning`, round cap and convergent re-review) changes how CI re-reviews
  converge across rounds; it does not add a dev-time store.

Neither touches `scripts/review-pr.sh`, which has no reuse today. SPEC-450 is that path's
substrate. Its key follows the same principle as SPEC-498: hash the bytes a voter is
actually handed (FR-2), never a list of files believed to feed it. Whether the two share
one exported hash function is Decisions needed item 6. Every choice here is revertible in
under a day, so no DR is minted (DR-359 filter); the reconciliation lives in this section
and in SPEC-498's plan.

## Scope

One sentence: record every voter verdict under a three-part key, and provide a pure,
fail-closed lookup; skip/delta *consumption* is out of scope (stays in #453).

## The gate this closes (RCDD)

Bad state made un-representable: a cached "pass" that no longer corresponds to what
was reviewed. Mechanism: a store keyed on less than everything that decides the verdict
returns a pass produced for different input (content drift) or by a different reviewer
(rubric drift) - the app-pin bug class, a silent bypass. In `scripts/review-pr.sh` the
verdict depends on more than the diff: the failing-check status (the prompt instructs the
model to request changes on a failing non-`ready-to-merge` check, `scripts/review-pr.sh:171`
- an instruction, not a deterministic force like the truncation backstop), the PR title, file list and body, the
inline rubric text in the prompt, the verdict schema, and the system-prompt role file
(plus any project instruction file the harness loads into the reviewer's context). A
key over the diff alone would replay a pass after a check turns red or the PR body
changes. So the key's input component is the COMPLETE model input (FR-2), not the diff.
The gate is that key plus the lookup's fail-closed rule (FR-3, FR-4), not the data.

## Functional requirements

- **FR-1 Record shape.** A verdict record is
  `{ voterId, roleVersion, bytesHash, verdict, headSha, reviewedAt }`. `verdict` is the
  gate's two values (`pass` | `changes`). `headSha` and `reviewedAt` are provenance
  only and are never part of the key.
- **FR-2 Key components.**
  - `bytesHash` = hash of the COMPLETE input fed to the voter, as one canonical
    serialisation: the full prompt text exactly as passed on stdin (so it carries the
    diff after any truncation, the truncation note, the check-status block, title, file
    list, PR body and the inline rubric text) PLUS the verdict schema JSON, PLUS the
    content of any project instruction file the harness loads into the reviewer's
    context (e.g. `CLAUDE.md`; the plan fixes whether it is loaded, and if it is, it is
    hashed). It is never the PR number or head SHA. Any input that can change the
    verdict and is not in this hash is a spec defect (INV-4). Consequence: a pass
    recorded while checks were green does not match once a check goes red.
  - `roleVersion` = hash of the content of the voter's role (system-prompt) file (e.g.
    `scripts/roles/reviewer.md`), so any edit to that rubric invalidates its old passes.
    Rubric text that lives outside the role file (the inline prompt rubric, the schema)
    is covered by `bytesHash` above, not by this component.
  - `voterId` = stable name of the voter (role plus any model/profile discriminator
    the plan fixes; see Decisions needed).
  - The hash function and its hex encoding are one exported function, so writer and
    reader cannot disagree.
- **FR-3 Lookup.** `findValidVerdict(store, voterId, bytesHash, roleVersion) ->
  VerdictRecord | null` in `@aiclarity/shared`: pure, deterministic, no `vscode`, no
  network, no clock, no LLM. Returns the matching record (the whole record, not just its `verdict` field) only when all three components are
  present and strictly equal.
- **FR-4 Fail closed on missing and malformed.** A stored record lacking any key
  component, with an empty/non-string component, or with an unrecognised `verdict`
  never satisfies a lookup. A lookup argument that is empty/undefined returns `null`
  (never matches an empty stored component). A malformed store returns `null`, never
  throws into the caller's pass path. `reviewedAt` is part of record validity: a
  record whose `reviewedAt` is missing, not a string, or not a parseable ISO-8601
  timestamp is malformed and is ignored by lookup (it can neither win nor be ordered),
  so an unparseable timestamp can never let an older `pass` outrank a newer `changes`.
- **FR-5 Newest matching record wins, whatever its verdict.** If several valid records
  match, the most recent `reviewedAt` decides; if the deciding record is `changes`, the
  result is that `changes` record (a later failure supersedes an earlier pass). The
  lookup does not filter to passes: the consumer (#453) must act only on `verdict ===
  'pass'` (Decisions needed item 4, settled as option (a)). Result is deterministic for
  a given store (tie-break on equal `reviewedAt` defined in plan, fail-closed: prefer
  `changes`).
- **FR-6 Storage.** Machine-local and gitignored (same posture as `.minspec/auto-drain`
  and the proposed `.minspec/review-coverage` in #453), not committed `config.json`.
  Exact path decided in plan. A cached pass is machine state, not shared ground truth.
- **FR-7 Write on every verdict.** `review-pr.sh` appends a record for every voter
  verdict it obtains from the structured output (DR-079), including `changes`. A
  failed write is surfaced as a visible warning and never changes the label decision;
  the store is advisory to the label (nothing consumes it in this spec).
- **FR-8 Unparseable and truncated runs record nothing.** One rule: a run with no clean
  verdict (the fail-closed-to-changes path) and a truncated-diff run (forced `changes`
  by the truncation backstop, #427) write NO record at all. (FR-7's "every verdict"
  means every verdict obtained from the structured output on a non-truncated run.)

## Acceptance criteria (tests first, T0/T1)

1. Content drift: same `(voterId, roleVersion)`, different `bytesHash` -> `null`.
2. Rubric drift: same `bytesHash`, different `roleVersion` -> `null`.
3. Voter mismatch: same bytes and rubric, different `voterId` -> `null`.
4. Exact match on all three -> the stored record (the whole record, FR-3).
5. Asymmetry: a record missing `roleVersion` (likewise `bytesHash`, `voterId`) never
   satisfies a lookup, even when the other two match; same for empty-string values.
6. Empty/undefined lookup arguments -> `null` even if a stored record has empty fields.
7. Malformed store (not an array/object, junk entries) -> `null`, no throw.
8. Newer `changes` supersedes older `pass` for the same key (FR-5).
9. Editing a role file changes `roleVersion`; editing one byte of the diff changes
   `bytesHash`; identical input hashes identically (determinism).
10. `review-pr.sh` writes one record per obtained verdict and none on the no-verdict or
    truncation paths (FR-7, FR-8).
11. Input drift: same diff, role file and voter, but a changed check-status block, PR
    body, title, file list, inline rubric text or schema -> a different `bytesHash`,
    so a lookup returns `null` (FR-2).
12. Timestamp validity: a newer `changes` record with a missing/unparseable `reviewedAt`
    is ignored as malformed and never lets an older `pass` be ranked above a valid
    newer `changes`; equal `reviewedAt` between `pass` and `changes` resolves to
    `changes` (FR-4, FR-5).

## Invariants this must not break

- **INV-1 Offline (constitution 1).** No network; pure module.
- **INV-2 No silent gate (constitution 2).** Missing/errored/malformed witness yields
  `null` (no reuse) visibly - never a pass; write failures warn, not `|| true`.
- **INV-3 Blast radius (constitution 3).** The store lives under `.minspec/` and is
  created only in a repo that opted in.
- **INV-4 Never a false pass.** No code path turns absence, mismatch, or parse error
  into a reusable pass.
- **INV-5 Label unchanged.** This spec does not alter how `ai-review:pass|changes` is
  decided (review-decide.sh) or add any consumer of the store.

## Out of scope

Voter-skip, delta/closure re-scoping, store expiry/pruning policy beyond what plan
needs to bound growth, multi-machine sharing (#453).

## Decisions needed (Clarify)

1. **Store format.** (a) JSON-lines append log **(rec)** - append is race-tolerant with
   concurrent sessions, trivially greppable; cost: needs periodic pruning and
   last-wins read logic. (b) single JSON file - simpler read; cost: concurrent
   writers clobber each other (the repo already hit multi-writer overwrites).
2. **Hash.** (a) sha256 hex **(rec)** - collision-safe, matches the repo's other hashes;
   cost: none material. (b) git blob hash - already available in shell; cost: ties
   the key to git object format and does not cover text with a header.
3. **`voterId` granularity.** (a) role name only **(rec)**, keeps skip useful across
   model upgrades; cost: a pass by a weaker model is reused for a stronger one.
   (b) role + model id - strictest; cost: every model bump invalidates all passes.
4. **Is a cached `changes` ever reusable?** Settled in FR-5 as (a): lookup returns the
   newest matching record whatever its verdict **(rec)**, and the consumer (#453)
   decides; cost: consumer must be disciplined to only skip on `pass`. Rejected (b)
   (passes only): it loses the FR-5 supersede signal inside the pure function.
5. **Retention.** Bound by count or age, or leave to #453? Rec: bound by count in
   plan; cost: a very old pass is silently forgotten (safe direction).
6. **One hash function with SPEC-498?** (a) SPEC-450's exported key-hash function (FR-2)
   is the one SPEC-498's whole-prompt hash also calls, whichever plan lands first
   **(rec)** - one definition of "the bytes a voter saw", so the dev-time and CI keys
   cannot drift; cost: couples the two plans, and the shared function must live in
   `@aiclarity/shared` where the CI guard (plain JS) can load it. (b) Each path keeps its
   own hash; cost: two predicates for one concept, the drift class the repo has hit before.
