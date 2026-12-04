---
id: SPEC-498
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-003  # SDD Core Methodology - the ai-review merge gate (same epic as SPEC-182 and SPEC-293)
aspects: [ai-review, reuse, staleness, provenance, no-silent-gate]
depends_on: []
relates_to: ["#1647", "#1688", "#2142", "#2635", DR-104, DR-097, DR-110, SPEC-291, SPEC-292, SPEC-293]
implements: none
implements_reason: >-
  Specify phase only. Which files this spec will own is decided at Plan. Expected surface:
  .github/scripts/ai-review-guard.js, scripts/review-branch.sh, their tests and the generated CI templates.
phases:
  specify: in-progress
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# SPEC-498: A carried or reused ai-review verdict is bound to the whole review prompt

> **This is a SPECIFICATION ONLY.** Written for issue #1647 (key ai-review verdict caching on a
> hash of the review prompt). Nothing is built until a human reads it, resolves
> [Decisions needed (Clarify)](#decisions-needed-clarify), and approves it.

Design rests on DR-104 (an ai-review pass is carried across a push that changes nothing the voters
are given) and DR-097 (per-voter reuse bound to one head SHA).

## In plain terms

**Most of what the issue asks for already exists.** Editing a reviewer role prompt already stops an
old pass being carried to a new push. The issue was written from the pattern, not from the code,
and asked for that check first. What is left is narrower: keep that true when the prompt gains new
inputs (one planned design would break it), and close two unused reuse functions that never look
at the prompt.

## What the code does today (read at `5573b44c`)

| # | Fact | Evidence |
|---|---|---|
| 1 | The one live cross-commit reuse is the **verdict carry**, wired into the workflow on 2026-10-13 (commit `31b4c826d`). | `.github/workflows/ai-review.yml`, step `carry`, calls `planVerdictCarry` |
| 2 | A carry needs two equal hashes: the **input** (the diff plus approval facts) and the **panel key** (the reviewer). | `.github/scripts/ai-review-guard.js`, `decideVerdictCarry` |
| 3 | The panel key covers the blobs, at the base commit, of the workflow, the guard, the review scripts, all four role prompts, and the coverage setting. | same file, `PANEL_KEY_PATHS`, `reviewPanelKey` |
| 4 | A test pins that every file `review-branch.sh` loads through `${SCRIPT_DIR}/` is in the key. It sees no other way of loading a file. | `packages/minspec/tests/ai-review-verdict-carry.test.ts`, "the reviewer's identity list is pinned" |
| 5 | The comment above `PANEL_KEY_PATHS` says no shipped test checks the list. Fact 4 shows that is stale. | `ai-review-guard.js`, "NOT BOUND, AND SAID SO" |
| 6 | `selectVotersToRun` (per-voter reuse) keys on head SHA and patch fingerprint, **not** the reviewer. No workflow or script calls it. | `ai-review-guard.js`; grep of `.github/`, `scripts/`, `packages/*/src` excluding tests and generated templates |
| 7 | `findReattestableVerdict` keys on the patch fingerprint only, **not** the reviewer. No workflow or script calls it. The workflow still records the fingerprint it would read. | same grep; `ai-review.yml`, `renderPatchFingerprint` |
| 8 | The voters run `--model opus`, an alias. The key binds that text and the pinned CLI version, not the model the alias resolves to. Whether the alias can move under a pinned CLI is **unverified**. | `scripts/review-branch.sh`, `run_reviewer` |
| 9 | SPEC-292 (one repo policy file that every review loads) plans to put policy and constitution text into each voter's prompt, outside the input hash and without adding it to the panel key. Its design records the result: a base policy change does not re-review open pull requests (risk R3). Not built: `review-branch.sh` has no `policy_load`. | `specs/minspec/SPEC-292-repo-policy-file/design.md`, measured point 3, Decisions, R3 |

## Problem

A stored verdict is only as trustworthy as the inputs bound into its key. Today the key is a
hand-kept file list whose test sees one loading style (fact 4). A new prompt input loaded another
way would be left out without any check failing, and fact 9 is a planned instance. Facts 6 and 7
are the same fault waiting for a caller.

**Root cause of the residual gap:** the key is defined by listing files rather than checked against
what a voter is actually handed, so no gate rejects an unbound prompt input.

## Scope

In: the keys of ai-review verdict carry and reuse, and the check that keeps them complete.

Out:

- **Retaining sampled hashes so score movement means quality change.** ai-review samples nothing
  and keeps no score. Scoring belongs to SPEC-291 (reviewer eval set), which replays every case
  and records a prompt revision hash (its FR4), so sample turnover does not arise there.
- **A one-shot "accept the existing cache as baseline" flag.** The feared rollout cost has passed:
  the key has been live since fact 1. See Invariants for the cost of changing its composition.
- Other verdict stores (the triage `bodyHash` cache of DR-070), moved-hunk carries (#2635), and
  project context the CLI loads by convention (DR-104, Decision 3, unchanged).

## Functional requirements

- **FR-1 Completeness rule.** Every piece of repository-supplied text that can reach a voter's
  system prompt or user prompt, other than the reviewable input already hashed, MUST be bound into
  the carry key. A change to it at the base refuses the carry.
- **FR-2 Checked by behaviour.** A test MUST run the real `review-branch.sh` for every role with a
  stub CLI that records the prompts, and MUST fail when text from a file outside the key reaches
  them, however the script loaded it (file read, `git show`, sourced helper). It asserts on the
  recorded prompts, never on script source text.
- **FR-3 No keyless reuse.** No function that returns a reusable verdict may do so without
  matching the reviewer key. This applies to `selectVotersToRun` and `findReattestableVerdict`:
  each either requires an equal key (a missing key reuses nothing) or is removed (D4).
- **FR-4 Fail toward reviewing.** A prompt input that cannot be read, or a record with no
  readable key, yields a full panel run with the reason in the run log. A file that may
  legitimately be absent hashes as "absent", so adding or deleting it changes the key.
- **FR-5 Adopter parity.** The generated CI templates are regenerated so adopter repos get the
  same key. Nothing changes in a repo without MinSpec's scaffolded review stack.
- **FR-6 True comments.** The stale statement in fact 5 is corrected, naming the FR-2 test.

## Acceptance criteria

- [ ] AC-1 (FR-1) For each of the four role files, changing it at the base turns an otherwise
      carryable push into a full review. Existing behaviour, kept.
- [ ] AC-2 (FR-2) A mutant of `review-branch.sh` that inlines an unlisted file by `git show` into
      the user prompt makes the test fail; the same for a plain read into the system prompt.
- [ ] AC-3 (FR-2) The unmutated script passes, and the test fails if no prompt was recorded.
- [ ] AC-4 (FR-3) With equal head and patch but a different or missing reviewer key, neither
      function returns a reusable verdict; or neither function exists.
- [ ] AC-5 (FR-4) Adding, editing and deleting an optional prompt input each yields a different
      key from the one before.
- [ ] AC-6 (FR-5) The template drift check passes with the regenerated files.
- [ ] AC-7 `npm test`, `npm run lint` and `npm run validate` pass.

## Invariants this must not break

- Constitution invariant 1 (offline core): the key is computed from local git objects and the
  tests need no network or model call.
- Constitution invariant 2 (no silent gate): an uncomputable key never carries and never passes.
- Constitution invariant 3 (blast radius): no change outside repositories carrying the stack.
- DR-104: only a pass is carried; a re-run never carries; a carry stays visibly labelled; the key
  is computed by the trusted base checkout, never from the pull request head.
- DR-097: per-voter reuse, if kept, stays bound to one head SHA.
- A record written under an older key composition causes at most one full review per open pull
  request, on that request's next push. It does not re-review every open request at once.

## Decisions needed (Clarify)

**D1 - Is anything left worth building?**
- **(a) (rec) Build the narrow residual above.** Cost: T3 ceremony and a machinery pull request
  needing your merge, for a gap that has not yet produced a wrong carry that I know of.
- (b) Close #1647 as already met, and add one requirement to SPEC-292 to bind its policy text.
  Cost: cheapest, but the next new prompt input has no gate.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**D2 - SPEC-292's policy and constitution text: bound into the key?** This contradicts a recorded
choice in SPEC-292's design, so it is yours.
- **(a) (rec) Bind both.** It is review prompt text, which is what #1647 asks to bind. Cost: any
  edit to either file forces a full panel on each open pull request's next push, even one that
  would otherwise carry. SPEC-292's design (Decisions, R3) must be amended. For scale, the
  constitution changed in one commit between 2026-11-04 and `5573b44c`; the policy file does not
  exist yet, so its rate is unknown.
- (b) Keep SPEC-292's choice and list both as named exceptions in the FR-2 test. Cost: a pass can
  be carried although the rules the voters judge by have changed.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**D3 - A pass already standing on an unchanged head when the prompt changes.** The key is checked
only on a push, so that pass stays until the branch moves.
- **(a) (rec) Leave it.** DR-104 records that `main` requires a branch to be up to date before
  merge, and that update is a push which checks the key. Cost: an admin merge, or an adopter
  without that rule, can merge on a pass from the old reviewer. The live ruleset was not read.
- (b) Void standing passes on every open pull request when a prompt file lands on `main`. Cost:
  the all-at-once spend the issue warns about, on every prompt edit, plus a new workflow only you
  can push.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**D4 - The two unused reuse functions (facts 6 and 7).**
- **(a) (rec) Require the key in `selectVotersToRun`; remove `findReattestableVerdict`.** DR-097
  is accepted, so its function stays. Cost: removal touches the churn report's text that names it,
  and a later wish for re-attestation starts again.
- (b) Require the key in both. Cost: maintains an unused path.
- (c) Remove both. Cost: undoes the code of an accepted decision, which would need a new record.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**D5 - The model behind the `opus` alias.**
- **(a) (rec) Name a full model id in `review-branch.sh`,** so a model change is a script edit the
  key already sees. Cost: model upgrades become manual, and a retired id fails every review
  until bumped.
- (b) Keep the alias and record it as a known unbound input. Cost: a pass from an older model can
  be carried.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

## Alternatives rejected

- **Hash the assembled prompt instead of listing files.** It contains commit ids and the working
  directory, which change on every push, so it needs a normaliser, and a normaliser is a place a
  change can hide. It also misses the CLI pin and the vote-combining rules the workflow holds.
- **Hash the whole base tree.** Nearly every base update would refuse the carry, undoing DR-104.

No new decision record is proposed. D2 (a) amends a SPEC-292 design; the rest is reversible in
under a day.

## Follow-ups (tracked)

- None filed by this Specify pass. Under D1 (b), the SPEC-292 requirement is tracked on #1647.
