---
id: SPEC-516
type: requirements
status: planning
tier: T3
product: minspec
epic: EPIC-006  # Trust, Consent & Supply Chain — silent-gate incident family
aspects: [ci, gates, ready-to-merge, ai-review, silent-failure, provenance]
relates_to: [DR-066, DR-054, SPEC-031, SPEC-054, SPEC-069, SPEC-071]
implements: [packages/minspec/tests/ready-to-merge-pass-witness.test.ts]  # NEW — the labelled T0 suite of FR-6
affects: [.github/workflows/ready-to-merge.yml, .github/workflows/ai-review.yml, .github/scripts/ai-review-guard.js, .github/scripts/ai-review-guard.test.js, packages/minspec/src/lib/ci-review-templates.ts]  # modified, not owned (ai-review.yml is owned by SPEC-031)
phases:
  specify: done
  clarify: done
  plan: in-progress
  tasks: pending
  implement: pending
---

# SPEC-516: `ready-to-merge` goes green on a genuine `ai-review:pass`, and says why when it does not

Issue: #810 (`ready-to-merge` status red on genuine `ai-review:pass` PRs; sibling of #560,
required check pinned to the wrong App id).
Design basis: [DR-066](../../../docs/decisions/DR-066.md) (no silent gate), constitution
invariant 2. No new DR: nothing here is hard to reverse.

## Problem

The required context `ready-to-merge` is a commit status written by `ready-to-merge.yml`.
Its only accepted SHA-bound witness was the `ai-review/pass` commit status, posted
best-effort by `ai-review.yml`. The post failed (recorded in the workflow's own comments
as a 403: App installation lacking `statuses: write`), the failure was swallowed, the label
landed anyway, and the gate could not be satisfied. Every merge needed `--admin`, which
bypasses the whole required gate.

## Current state

**The main defect is already fixed in the tree** by `de74a8dfc` (#854, accept the
`ai-review` check-run as a head-bound witness). This spec covers only what is left.

Checked in this worktree at `c2cffae49`:

| Item | State | Evidence |
|---|---|---|
| Either witness is accepted | built | `verifyHeadPassWitness`, `ai-review-guard.js:1554`; called at `ready-to-merge.yml:380` |
| Gate may read check-runs | built | `checks: read`, `ready-to-merge.yml:119` |
| Guard cases: check-run only, status only, neither, other SHA, wrong App | tested | `ai-review-guard.test.js` `#810` tests; 185/185 pass under `node --test`, which CI runs (`ci.yml:113`) |
| Shipped gate script goes `success` with a check-run and no status | exercised incidentally, on the `synchronize` path only | `ai-review-verdict-carry-glue.test.ts`, "ALREADY carries the reviewer's completed pass" |
| Job name no longer collides with the status | built and tested | `jobs.gate`; `ruleset-advisor.test.ts` "job check-run never shadows its own gate name" |
| Issue's second candidate cause (SHA unbinding) | not supported by the code | producer and verifier both use `pull_request.head.sha` (`ai-review.yml:1249`, `ready-to-merge.yml:366`) |

Not verified (no network on this dispatch): whether the App now holds `statuses: write`,
and whether recent non-machinery passes merge without `--admin`.

### Gaps that remain

- **G1 One read failure hides both witnesses.** Statuses and check-runs are read inside one
  `try`, statuses first (`ready-to-merge.yml:363-399`). If the status read throws, a good
  check-run is never read and the gate goes red.
- **G2 The red reason is cut before it names the second witness.** With both witnesses
  absent, `decideStatus` currently returns (computed, not inferred):
  ``ai-review:pass not bound to this commit — not bound to this head — no `ai-review` check-run on the current head commit — the greenlight doe…``
  The `ai-review/pass` status is never mentioned.
- **G3 A failed status post is nearly invisible and its cause is guessed.** The post
  discards stderr (`>/dev/null 2>&1`) and emits only an Actions warning that assumes a
  missing permission (`ai-review.yml:1331-1335`). The run stays green.
- **G4 The check-run post is also best-effort.** It warns and exits 0
  (`ai-review.yml`, step "Post honest `ai-review` verdict check-run"). Both producers can
  fail on a green run. The gate stays red (fail closed), but the review run does not say so.
- **G5 The DR-066 lint does not see these posts.** `check-swallowed-gate-signal.ts` scans
  `.sh` files and `package.json` scripts, not workflow `run:` blocks (its header).
- **G6 No labelled end-to-end test** for the `labeled` event, the one that fires on a
  fresh verdict.

The two witnesses are independent only against a **permission** gap (`statuses: write`
versus `checks: write`). One job and one App token write both, so they are not two
independent producers.

## Functional requirements

- **FR-1** (built; must be preserved) For a non-machinery PR whose head carries a
  provenance-verified `ai-review:pass`, `ready-to-merge` is `success` when at least one
  valid witness exists on the current head SHA.
- **FR-2** (built; must be preserved) Each witness is bound to the head SHA and checked
  against the reviewer allowlist. A stale-SHA, wrong-actor or non-success witness never
  counts.
- **FR-3** (G1) The two witnesses are read independently. A failed read of one does not
  prevent reading or accepting the other. If no readable witness verifies, the result is
  `failure`, and a failed read is reported as unreadable, not as absent.
- **FR-4** (G2) Within GitHub's 140-character limit, the `failure` description names
  **both** witnesses and, for each, whether it is absent, unreadable or rejected. The full
  reasons appear untruncated in the run log.
- **FR-5** (G3, G4) A failed post of either witness records the actual error (HTTP status
  and message, no token or secret) and is surfaced on the surface chosen in DN-1. The
  warning must not state a cause it did not observe. One failed post does not fail the
  review. Failure of **both** is handled per DN-2.
- **FR-6** (G6) A T0 suite (offline) executes the shipped `ready-to-merge.yml` script
  against a fake API on the `labeled` event: (a) check-run only gives `success`; (b) status
  only gives `success`; (c) neither gives `failure` satisfying FR-4; (d) witness on another
  SHA gives `failure`; (e) machinery witnesses (status `failure`, check-run `neutral`) give
  `failure`; (f) either read throwing, with the other witness good, gives `success`; (g)
  both reads throwing gives `failure`.
- **FR-7** Recurrence is detected: a non-machinery, unheld, verified-pass PR with a red
  `ready-to-merge` is reported somewhere a human sees. Home chosen in DN-3.
- **FR-8** Any change to the workflows or guard is regenerated into
  `ci-review-templates.ts` (`scripts/gen-ci-templates.mjs`) in the same PR.

G5 is not closed here; see Out of scope.

## Acceptance criteria

- **AC-1** FR-6 cases (a)–(g) pass under `npx vitest run`, and the guard tests pass under
  `node --test .github/scripts/ai-review-guard.test.js`.
- **AC-2** Mutation checks: dropping the check-run channel turns (a) red; putting both reads
  back in one `try` turns (f) red.
- **AC-3** With both witnesses absent, the description is at most 140 characters and
  contains both `ai-review/pass` and the `ai-review` check-run.
- **AC-4** With the status post forced to 403, the run shows the 403 on the DN-1 surface
  and the gate is still `success` through the check-run.
- **AC-5** After merge, one real non-machinery pass is observed with `ready-to-merge` =
  `success`, mergeable without `--admin`; the PR number is recorded on #810. This must be a
  later PR, because the gate runs the base branch's guard.

## Invariants this must not break

- Offline core (invariant 1): tests are fixture-only.
- No silent gate (invariant 2): no new swallowed write of a gate signal; a missing or
  unreadable witness never yields `success`; the status context stays `ready-to-merge`.
- Blast radius (invariant 3): the templates ship only to repos that opted in (`.minspec/`).
  A newer workflow with an older base guard must still post a status.
- SHA binding (#466, #776) is never weakened to a label or timestamp.
- Self-forge defence: the gate keeps loading the guard from the trusted base commit.
- Machinery PRs stay held red (#596); `hold:*` labels stay decisive.
- The gate status is always posted, and `ready-to-merge.yml` remains its only writer.

## Delivery constraint

The build edits `.github/`, so it is a machinery PR and needs a human merge. The App holds
no `workflows` permission (stated in `check-swallowed-gate-signal.ts`'s header), so an
agent may be unable to push the workflow edits; a human applies them if so.

## Decisions needed (Clarify)

- **DN-1 Where a failed witness post shows (FR-5).**
  - A) Job summary plus the existing verdict comment **(rec)**: the author sees it. Cost:
    the check-run step runs before the comment step, so its outcome must be passed between
    steps, and the comment can itself fail.
  - B) Job summary only: no extra plumbing to the PR. Cost: invisible unless the run is
    opened.
  - C) Keep warnings, add only the real error: smallest. Cost: leaves G3 mostly as is.
- **DN-2 Both witness posts fail on a genuine non-machinery pass (FR-5).**
  - A) Fail the review job after the verdict label is applied **(rec)**: red where the
    cause is. Cost: the existing `if: failure()` backstop would turn the verdict into
    `ai-review:changes`; the build must exclude this case from it, which touches the
    fail-closed path.
  - B) Leave the run green and rely on the gate's reason (FR-4): no change to the
    fail-closed path. Cost: a green review run next to a gate that cannot pass.
- **DN-3 Home of the recurrence check (FR-7).**
  - A) Add it to SPEC-071 (required-check drift witness) **(rec)**: one place for gate
    drift. Cost: SPEC-071 is still `planning`, so FR-7 waits on it, and SPEC-071's text
    would need amending.
  - B) A scheduled workflow in this spec: ships now. Cost: more CI to maintain, and the
    owned-file list must grow before approval.
  - C) Drop FR-7: the labelled test is the only guard. Cost: a live permission or ruleset
    change would again go unnoticed.
- **DN-4 Grant `statuses: write` to the App**, if it is still missing (check first). Only a
  human can. Granting **(rec)** makes both witnesses live; cost: a wider App write scope.
  Not granting leaves the check-run as the only working witness.
- **DN-5 Scope.**
  - A) Build FR-3 to FR-6 and FR-8, with FR-7 per DN-3 **(rec)**. Cost: another machinery
    PR for a problem whose main symptom is already addressed.
  - B) Observe AC-5, close #810, and file G1–G6 separately. Cheapest. Cost: the gaps lose
    their single owner and may sit.

## Out of scope

- Teaching the DR-066 lint to scan workflow `run:` blocks (G5). It is a repo-wide lint
  change, related to SPEC-054 (gate-signal linter). **No issue is filed yet**: this
  dispatch cannot reach GitHub.
- Machinery-PR holding (#596), `--admin` bypass policy, and the auto-merge driver.
- Whether a newer failing status should veto a passing check-run. Current behaviour (either
  suffices) is deliberate and tested.
