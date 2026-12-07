---
id: SPEC-488
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-006  # Trust, Consent & Supply Chain - ai-review / ready-to-merge gate integrity
aspects: [ci, gates, ai-review, ssot, deadlock, fail-closed]
relates_to: [SPEC-054, SPEC-182, DR-003, DR-066, DR-113, "#822"]
implements: []
phases:
  specify: in-progress
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# MinSpec - one source of truth for ai-review verdict labels and the pass-status context (Requirements)

> Materializes **[#822](https://github.com/AIClarityAU/minspec/issues/822)** (items A3, the
> re-typed label set, and A4, the colon/slash pair, of the #796 drift survey; parked from PR #819).
> No new DR: the mechanism choices below are reversible in under a day. The design rests on
> DR-066 (no silent gate) and DR-113 (head/base skew between workflow and guard).

All `file:line` citations are against `origin/main` at `5573b44c0`.

## One-Sentence Scope

Finish the second half of #822: have shell and workflow code read the ai-review labels and
pass-status context from `.github/scripts/ai-review-guard.js` wherever it can, and extend the
existing drift test to cover what it misses.

**Half of the issue is already built.** `packages/minspec/tests/verdict-label-enforcement.test.ts`
(commit `7b749b224`, 2026-07-17, #840) is the drift test the issue asks for. Its header leaves the
read-from-the-guard refactor as the part "tracked separately". This spec covers that remainder.

## Context

| Guard constant (`ai-review-guard.js`) | Value |
|---|---|
| `PASS` `:33`, `CHANGES` `:34`, `BLOCKED` `:53`, `PENDING` `:2360` | `ai-review:pass` / `changes` / `blocked` / `pending` |
| `VERDICT_LABELS` `:2361` | those four |
| `CARRIED` `:932` | `ai-review:carried` (disclosure label, not a verdict) |
| `PASS_STATUS_CONTEXT` `:40` | `ai-review/pass` (slash, not colon) |

All seven are already in the guard's `module.exports`.

Literal copies outside the guard (non-comment occurrences; wider than the issue lists):

| Group | Files | How it can follow the guard |
|---|---|---|
| Shell producers and readers | `scripts/review-decide.sh`, `scripts/review-pr.sh`, `scripts/dispatch-issue.sh`, `scripts/remediate-pr.sh`, `scripts/review-churn-report.sh` | read at run time |
| Workflows | `.github/workflows/ai-review.yml` (including `-f context="ai-review/pass"` `:1536`), `ai-review-retry.yml:65` | read at run time, with limits (FR-3, FR-4) |
| TypeScript | `scripts/lib/delegated-merge.ts:122,302`, `scripts/lib/alta-approval-only.ts:317-320`, `scripts/lib/issue-template-labels.ts:18`, `scripts/lib/gate-manifest.ts:110`, `packages/shared/src/next-task.ts:177-179` | checked by test; `next-task.ts` ships in the extension, where this repo's guard is not available |

The table comes from a text search and is not claimed complete; FR-5 makes the test find files itself.

**Failure mode.** Rename a label in the guard and miss a producer: the producer applies the old
label, `ready-to-merge` never recognises it, and no PR merges. Mistype the status context: the
head-SHA status witness is not found (`verifyHeadPassStatus`, `:1882`). The issue says this turns
`ready-to-merge` red on genuine passes. That is **not** established for current code: a second
witness, the `ai-review` check-run, is also read (`verifyHeadPassWitness`, `:2021`), so the typo may
only remove one of two witnesses without any red. The test must catch it either way.

**Current gate: `verdict-label-enforcement.test.ts`.** It requires the guard, walks
`.github/workflows` (`.yml`, `.yaml`), `scripts` (`.sh`, `.md`) and `.github/scripts` (`.js`, guard
excluded), and fails on an unknown label, a wrong `ai-review/<word>`, or a colon/slash mix-up at a
label or status write. So the issue's "Current gate: none" is out of date.

What it does not cover, from reading it:

- TypeScript files under `scripts/lib` and `packages/*/src` (the TypeScript row above).
- It types `ai-review:pending` itself, although the guard now exports `PENDING`.
- It finds writes only when the value is a typed literal. It also requires at least one typed label
  write and one typed status write, so converting them all to variables turns it red.
- It does not require converted files to stay converted.

## Functional Requirements

- **FR-1 (one definition).** The guard constants above are the definition. No value changes.
- **FR-2 (shell reads).** The shell files in the table obtain labels from the guard, resolved once
  per script. If the read fails, or returns anything that is not the expected `ai-review:` value,
  the script exits non-zero with a message naming the guard. It never emits or applies an empty
  label and never falls back to a typed pass literal. `review-decide.sh` already resolves `GUARD`
  (`:45-46`) but today can decide a verdict without it; after this change a missing guard is an error.
  Every caller of a converted script must treat that error as not-passed.
- **FR-3 (workflow reads after checkout).** Steps in `ai-review.yml` that run after
  `Checkout TRUSTED base` (`:415`) take labels and the status context from the guard, including the
  voter `case` arms (`:1009-1011`) and the normalising `case` (`:1476`). A failed read fails the step.
- **FR-4 (sites that cannot depend on the guard).** These keep literals, each marked and checked by
  FR-5:
  - `Clear stale pass at run start` (`:371`) runs **before** the checkout.
  - The fail-closed steps that run when the workflow has errored, including the literal fallback in
    `backstop-verdict-clear` (`:1757-1764`): the base checkout may be what failed.
  - Any guard-free witness path required by DR-113 section 1.
  - `ai-review-retry.yml`, which has no checkout step (see Clarify D2).
- **FR-5 (extend the existing drift test; do not add a second one).**
  `verdict-label-enforcement.test.ts` keeps every assertion it has today and also:
  (a) scans `.ts` files under `scripts/` and `packages/*/src/`;
  (b) takes `PENDING` from the guard instead of typing it;
  (c) recognises label and status writes whose value is read from the guard, and checks that the
  variable used at the pass-status write is the one filled from `PASS_STATUS_CONTEXT`;
  (d) fails when a converted file regains a typed label outside the FR-4 marked sites.
  Rules for comments, prose, generated files (`ci-review-templates.ts`, `template-registry.ts`
  prose) and fixtures are written in the test. Finding no files or no write sites stays a failure.
- **FR-6 (no head/base skew).** The workflow YAML runs from the PR head and the guard from the base
  (DR-113). The head workflow must call or read only what the base guard already exports. If Plan
  needs a new export, it lands in an earlier PR than its first caller.
- **FR-7 (shipped copies).** The guard, `review-decide.sh`, `ai-review.yml`, `ai-review-retry.yml`
  and `ready-to-merge.yml` are shipped to adopters (`template-registry.ts`,
  `scripts/gen-ci-templates.mjs`). Regenerate the embedded copies in the same change. Anything a
  converted shipped file needs must also be shipped. An adopter holding a new script with an older
  guard must get a visible error, not a silent verdict.
- **FR-8 (existing checks keep seeing the writes).** `check-gate-signals.ts`, `gate-manifest.ts` and
  the tests that read these files as text must still recognise the status write and the label steps
  after literals become variables. None may be weakened or end up matching nothing.

## Acceptance Criteria

- **AC-1.** With a guard copy whose `PASS` value differs, each converted script's output follows the
  new value (FR-2). The FR-3 workflow steps are shown to do the same by executing their blocks.
- **AC-2.** With the same mutation, the drift test fails and names every unconverted copy, including
  the FR-4 sites and the TypeScript copies.
- **AC-3.** Filling the pass-status variable from `PASS` instead of `PASS_STATUS_CONTEXT`, or typing
  `context="ai-review:pass"`, fails the drift test.
- **AC-4.** A typed pass label added back to a converted file fails the drift test, and so does an
  unknown label in a `.ts` file under `scripts/lib/`.
- **AC-5.** With the guard missing or throwing, `review-decide.sh` exits non-zero and prints no pass
  label; the converted workflow steps fail visibly and apply no pass label or success status. The
  fail-closed steps (FR-4) still run.
- **AC-6.** With current values, labels applied and statuses posted are unchanged.
- **AC-7.** AC-3 and AC-4 are observed red with the mutation and green without it. No assertion the
  drift test has today is removed or made weaker.
- **AC-8.** `npm test`, `npm run validate` (including the embedded-template staleness check) and
  `npm run lint` pass.

## Invariants

- **Invariant 1 (offline).** Reading the guard is a local file read; no network call is added.
- **Invariant 2 (no silent gate).** No swallowed error on the label read; no new single point whose
  failure removes both a verdict and its fail-closed backstop; the test cannot pass by scanning nothing.
- **Invariant 3 (blast radius).** Adopter-visible changes happen only through the shipped harness
  files in a repo that opted in; no new effect outside it.
- **Trusted control plane.** The guard is read only from the trusted base checkout in CI, never from
  PR-head content.
- Label and context **values** do not change, so labels on open PRs keep working.
- `review-decide.sh` keeps its stdout contract (one label line).
- No new dependency.

## Decisions needed (Clarify)

- **D1 - Is the refactor still worth doing, now that the drift test exists?** Both defects in the
  issue are already caught in CI for the shell and workflow files.
  - (a) **(rec)** Convert shell and post-checkout workflow steps, and extend the test. Cost: not a
    true single source (the FR-4 and TypeScript literals remain), the verdict path gains a hard
    dependency on `node` and the guard loading, and today's literal-based checks must be reworked.
  - (b) No conversion; only add FR-5 (a) and (b) to the test and close #822. Much smaller, with no
    new runtime dependency or adopter skew. Cost: a rename still needs many hand edits, and the
    issue's "make guard.js the SSOT" is not delivered. If chosen, FR-2, FR-3, FR-6 to FR-8,
    FR-5 (c) and (d), and the ACs about conversion drop out.
  - (c) Generate a constants file the shell and YAML source. Cost: another generated artifact to
    keep fresh and ship, and it does not help the pre-checkout step.
- **D2 - `ai-review-retry.yml`.** (a) **(rec)** keep its one literal under the test. Cost: it stays a
  typed copy. (b) add a checkout and read the guard. Cost: a new way for the hourly retry to fail.
- **D3 - Test first, or one change?** (a) **(rec)** extend the test in one PR, then convert in a
  second. Cost: two merges of gate files. (b) one PR. Cost: a large diff in which the test and the
  code it checks change together.

## Risks

- A PR changing `ai-review.yml` runs its own YAML, so a mistake can break the review of that PR; the
  base-side scripts it changes are first exercised after merge.
- A scan too broad over prose is noisy and invites disabling; too narrow, it misses labels built by
  string concatenation. The latter is not detectable by this test and is accepted.
- The gate files fall under the machinery paths (`machinery-paths.ts:66-67`), so expect the human
  merge gate on the implementing PRs.

## Out of Scope

- Changing any label or context value, or the colon/slash convention.
- Other labels (`needs-human-review`, `awaiting-approval`) and other status contexts.
- Other enumerations from the #796 survey.
- Files under `scripts/host-patches/` (patches for tooling outside this repo); the test excludes them.

## Traceability

Issue #822 · #840 (drift test, `7b749b224`) · #796 / PR #819 (parent survey) · #559 (sibling deadlock) · SPEC-054 (gate-signal
linter) · SPEC-182 and DR-113 (ai-review witness, head/base skew) · DR-066 · DR-003.
