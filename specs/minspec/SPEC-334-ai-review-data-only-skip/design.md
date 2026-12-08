---
id: SPEC-334
type: design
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

# SPEC-334 - Design: skip the paid ai-review panel on data-only pushes (Plan)

Plan for [requirements.md](requirements.md), which this Plan reads and never edits. Its
approval record on `origin/main` (delegated under DLG-001, #3818) stores `specHash`
`0ecf31b6...`, which equals the computed hash (`npx tsx scripts/facts.ts hash SPEC-334`,
checked 2026-12-08). The three recorded Clarify selections stand: Decision 1 (a)
`action_required`, Decision 2 (a) a JavaScript regular expression, Decision 3 (a) only a
recorded pass anchors.

## Shape: seam first, caller second

The work lands in two slices, the order DR-104's verdict carry used (#1688):

1. **The seam slice (bot-pushable).** Two pure functions in
   `.github/scripts/ai-review-guard.js`, their tests in `ai-review-guard.test.js`, and the
   regenerated `ci-review-templates.ts`. Nothing calls them yet, so nothing changes for any
   repo (AC-1 holds trivially).
2. **The caller slice (founder push).** One step in `.github/workflows/ai-review.yml`, the
   voters' `if:` gate, the skip-apply block, a glue test, docs, and the regenerated
   template. The review App has no `workflows` permission, so a human pushes it. It must
   land after slice 1 is on `main`, because the workflow loads the guard from the trusted
   base checkout; a base guard without the seam is detected and the full panel runs (FR-8).

## The seam (FR-8)

Two calls, because the git commands depend on which anchor was chosen.

### `planDataSkipAnchor(raw)` - is a skip considered, and from which commit?

Input is raw text the step gathers and does not read:
`dataPathsRaw` (`vars.AI_REVIEW_DATA_PATHS`), `action`, `runAttempt`, `carry`
(`steps.carry.outputs.carry`), `headSha`, `candidatesText`
(`git rev-list --topo-order --max-count=21 <head> ^<base>`), `checkRunsBySha` (a JSON
object mapping each candidate after the head to its check-runs API response text, one
request each, the same query the carry step makes), and `allowlistRaw`.

Order of refusals, each with a one-line reason for the FR-13 log line:

1. Pattern empty: off, and says so (FR-1). Pattern does not compile: off, with a
   `warning` string naming `AI_REVIEW_DATA_PATHS` that the step emits as `::warning`
   (FR-3).
2. `carry == yes`: a carry wins (FR-5.1). `runAttempt != 1`: a re-run reviews (FR-5.2).
3. `opened` / `reopened`: mode `merge-base`, so the step diffs from
   `git merge-base <base> <head>` (FR-6). Any other action but `synchronize`: off.
4. `synchronize`: the candidate list must parse as commit shas and start at the head.
   `--topo-order` guarantees that; without it a clock-skewed merge could sort first, which
   is a refusal, not a guess. The allowlist must be non-empty.
5. Walk the candidates after the head, newest first, at most `DATA_SKIP_MAX_COMMITS` (20).
   For each: a missing, unparseable or not provably whole listing (`wholeCheckRunListing`)
   stops the walk with no anchor (FR-7, AC-10). Otherwise `latestHeadRound` decides; the
   first commit whose latest round is a complete, allowlisted, recorded pass is the anchor.
   Anything else (a cancelled round, a `changes` round, a skip, no round) is walked past.

Walking past only ever moves the anchor older, and an older anchor only widens the change
set that must be data. That is why AC-4 (cancelled code round) and AC-8 (an earlier skip)
need no special case: neither leaves a pass record, so neither anchors.

### `planDataSkip(raw)` - skip or not?

Input: the first call's `plan`, `dataPathsRaw` again, `headSha`, `anchorSha`, and the raw
results of two git commands the step runs against that anchor:
`git merge-base --is-ancestor <anchor> <head>` (exit code only, FR-5.4) and
`git diff --name-only --no-renames -z <anchor> <head>` (exit code and stdout, FR-5.5).

It refuses unless: the plan says consider; the pattern still compiles; in mode `anchor`
the diffed commit equals the planned anchor; the anchor is not the head; both exit codes
are exactly `0`; and the NUL-separated list is non-empty, has no empty entry, and every
path is data. `-z` is used so no path is quoted or split, and `--no-renames` reports both
sides of a rename (code moved into a data directory is seen).

A path is data when the pattern matches it and it matches neither `MACHINERY_PATH_RE`
(the guard's copy of the canonical machinery predicate, already pinned to
`machinery-paths.ts` by a test, so no new copy is made) nor `^(specs|docs/decisions)/`
(FR-4).

On a skip it returns `conclusion: action_required`, the title
`AI review: data only since <short> - not reviewed`, a summary that says "not a pass" and
"re-run to review", lists the paths (capped at 50), and ends with the marker
`data-skip:v1 anchor=<sha> head=<sha>` (FR-9, FR-11). It returns no label and no status
field (FR-10).

### Why a skip can never parse as a pass (FR-11)

Three independent reasons, each tested:

1. The conclusion is `action_required`. `latestHeadRound` accepts only `success` or
   `neutral`, and `verifyHeadPassCheckRun` only `success`.
2. The output carries no `review-round:` record, so `parseRoundRecord` returns null and
   neither the carry nor the anchor search can read it as a pass.
3. Paths are attacker-influenced text. A path is printed only if it matches
   `^[A-Za-z0-9._/@+=,-]{1,300}$`, which has no colon, so no file name can plant a
   `review-round:` record or a second marker, and none can inject markdown. Other paths
   are counted, not shown. The test plants a path that is a valid round record and checks
   all three.

## The caller (slice 2, not in this pull request)

- A step `data-skip` right after `carry`, `continue-on-error: true`, writing `skip=no` on
  every path except the one skip path (invariant 2), and the FR-13 line
  `ai-review data-only skip: YES|no - <reason>`. It loads the base guard and treats a guard
  without `planDataSkip` as `skip=no` (FR-8). It fetches all candidate listings (at most
  20 REST calls, no inference spend) rather than stopping early, which keeps the glue
  branch-free.
- The voter steps gain `&& steps.data-skip.outputs.skip != 'yes'` beside the carry test.
- A skip-apply block posts one `ai-review` check-run on the head with the seam's
  conclusion, title and summary, writes no verdict label, no `ai-review/pass` status and
  no round record, and removes `ai-review:pending` the way the end of a round already does.
  The #359 staleness strip is untouched (FR-10).
- `AI_REVIEW_DATA_PATHS` documented beside `AI_REVIEW_COVERAGE` in the workflow header,
  stating "JavaScript regular expression, anchor it with `^` and `$`" (Decision 2, FR-14).
- A glue test that executes the step block verbatim, the way
  `packages/minspec/tests/ai-review-verdict-carry-glue.test.ts` does for the carry, plus the
  AC-11 test that `ai-review-retry.yml` selects only `ai-review:blocked`.

## Alternatives rejected (DR-086 section 4)

- **One seam call taking a callback for git.** Rejected: the guard is I/O-free by design,
  and a callback would put process spawning inside the tested module.
- **Pass the walk to the step (fetch until a pass, then stop).** Rejected: that is anchor
  logic in untested workflow glue, the exact thing FR-8 forbids. Fetching all 20 listings
  costs a few REST calls and no tokens.
- **Use the PR commits API for candidates.** Rejected: it lists oldest first and pages at
  100, so the newest commits of a long PR are on a page that has to be found. `git
  rev-list <head> ^<base>` in the full-history base checkout is the same set, local and
  newest first.
- **Allow an unreadable listing to be skipped over to an older pass.** It would be safe
  (older anchor, wider set), but "could not read" would then quietly become "nothing
  there". Refused, matching FR-7.
- **Reject the whole skip when any path has unusual characters.** Rejected: the path test
  already decides data-ness; only its printing is the risk, so such paths are counted, not
  shown.

## Risks

- A pattern that is not anchored (`news/`) matches `src/news/x.ts`. The cost is bounded:
  a skip is never a pass, so the worst case is a PR that needs a re-run before merge, and
  machinery, specs and decision records can never be skipped. The docs say to anchor it.
- The adopter's pattern runs in the guard. It is admin-set, matched against short paths,
  and a throw is caught as "not data".

## Decision record

None minted, as the requirements state: every part reverts in under a day.
