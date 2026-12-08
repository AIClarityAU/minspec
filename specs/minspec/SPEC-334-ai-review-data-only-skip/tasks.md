---
id: SPEC-334
type: tasks
# tier lives on requirements.md, the single tier-carrying approvable. A tier on a sibling
# document is read by spec-gate.py as a second, unapproved spec. (SPEC-334 is T3.)
# status and phases mirror requirements.md. This file has no approval record of its own:
# only requirements.md carries one, so these two fields describe and never seal.
status: planning
product: minspec
epic: EPIC-010  # Reviewer Across All Approvables - cost of the ai-review panel on pushes that change no code
relates_to: ["#3568", "#1688", "#359", "#480", "DR-104"]
phases:
  specify: done
  clarify: done
  plan: in-progress
  tasks: pending
  implement: pending
---

# SPEC-334 - Tasks

Build order. The plan is [design.md](design.md); the contract is
[requirements.md](requirements.md), which no task edits. Boxes are ticked only when the
code is on `main`.

## Section 1 - the seam slice (bot-pushable; #3568 pull request)

- [ ] T1 `planDataSkipAnchor` and `planDataSkip` in `.github/scripts/ai-review-guard.js`,
  with `compileDataPathPattern`, `isDataPath` and the constants, exported (FR-1 to FR-11,
  FR-13 reasons).
- [ ] T2 Tests in `.github/scripts/ai-review-guard.test.js` for AC-2 to AC-10 and AC-12 at
  the seam, the FR-11 planted-record path, the `DATA_SKIP_MAX_COMMITS` bound, FR-6, and
  the second call refusing any input it cannot tie to the first.
- [ ] T3 Mutation check (AC-12 and beyond): flipping the conclusion to `neutral` or
  `success`, dropping either never-data rule, accepting any found round as anchor,
  skipping an unreadable listing, printing any path, or ignoring the ancestry exit code
  each fails at least one test.
- [ ] T4 Regenerate `packages/minspec/src/lib/ci-review-templates.ts`
  (`node scripts/gen-ci-templates.mjs`).

## Section 2 - the caller slice (founder push; after Section 1 is on main)

- [ ] T5 `data-skip` step in `.github/workflows/ai-review.yml` after `carry`:
  `continue-on-error: true`, `skip=no` on every path but one, the FR-13 log line, a
  `::warning` when the plan carries one, and `skip=no` when the base guard has no
  `planDataSkip`.
- [ ] T6 Voter steps gated on `steps.data-skip.outputs.skip != 'yes'`; the skip-apply block
  posts the `action_required` check-run, clears `ai-review:pending`, and writes no verdict
  label, status or round record.
- [ ] T7 Glue test executing the step block verbatim (pattern of
  `packages/minspec/tests/ai-review-verdict-carry-glue.test.ts`), covering AC-1 (unset
  variable: no output change) and AC-6 (bad pattern: warning, not red).
- [ ] T8 AC-11 test: `ai-review-retry.yml` selects only `ai-review:blocked`, and the skip
  path never writes it.
- [ ] T9 Document `AI_REVIEW_DATA_PATHS` beside `AI_REVIEW_COVERAGE` in the workflow header
  (JavaScript regex, anchor it), regenerate the template (FR-14).
