---
id: SPEC-492
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-009  # Team Readiness — guardrails a shared repo must carry
depends_on: [SPEC-268]  # SPEC-268 split the secret set into the three categories this spec checks
relates_to: [SPEC-033, SPEC-034, SPEC-268, DR-115, "#825", "#796", "#819", "#559", "#666", "#2982", "#4078"]
implements: none
implements_reason: >-
  Creates no file this spec would own: it extends an existing test and modifies shared files.
affects: [packages/minspec/tests/reviewer-secrets-enforcement.test.ts, packages/minspec/src/lib/ruleset-advisor.ts]
---

# MinSpec — Whole-file reviewer-secret coverage + one shared activation constant — Requirements

Issue: [#825](https://github.com/AIClarityAU/minspec/issues/825). Completes the partial gate from
#819 (the #796 follow-up). Rests on [DR-115](../../../docs/decisions/DR-115.md) (App secrets are
optional). No new DR: nothing here is hard to undo in under a day.

> **Renumbered.** An earlier draft of this spec used `SPEC-137`. That id now belongs to
> `SPEC-137-error-log-diagnostics` on `main`, so this one is `SPEC-492`.

All code facts below were read from `origin/main` at the time of writing (2026-12-04).

## Problem

Reviewer secret names are written out by hand in many places. The set has also changed shape since
#825 was filed: SPEC-268 and #4078 split it into three constants in `ruleset-advisor.ts`.

| Constant | Names |
|---|---|
| `REVIEWER_SECRETS` (gates the review) | `CLAUDE_CODE_OAUTH_TOKEN` |
| `REVIEWER_IDENTITY_SECRETS` (choose who posts) | `MINSPEC_APP_ID`, `MINSPEC_APP_PRIVATE_KEY` |
| `REVIEWER_OPTIONAL_SECRETS` | `ANTHROPIC_API_KEY`, `MINSPEC_REVIEW_APP_ID`, `MINSPEC_REVIEW_APP_PRIVATE_KEY` |

What is checked today:

- `reviewer-secrets-enforcement.test.ts` binds the `secrets.<NAME>` references in `ai-review.yml`
  and its shipped copy to the union of the three constants.
- `adopter-secret-allowlist.test.ts` checks that every scaffolded workflow's `secrets.*` are
  declared, limits where identity secrets may be used, and runs the shipped guard with only the
  Claude secret set.

Neither reads the prose an operator follows: the `ACTIVATION` header, the `::notice::`,
`::warning` and `::error` messages, or SPEC-033 FR-4's checklist. A rename can leave any of them
naming the old secret with every test green. An operator then sets a wrong-named secret. For the
required secret the review skips, `ai-review` is required but never produced, and merges deadlock
(the #559 shape).

**The drift is already present.** SPEC-033 FR-4 still lists `MINSPEC_APP_ID` and
`MINSPEC_APP_PRIVATE_KEY` as plain prerequisites. SPEC-268 made them optional.

So the issue's wording, "the secret set appears in" all four places, no longer fits: the guard's
skip test and its notice rightly name only the gating secret. Each place needs its own expected set.

## Functional requirements

- **FR-1 — Per-region expected sets.** The enforcement test asserts the following for
  `ai-review.yml`. Expected sets are derived from the constants, not retyped as a second list.

  | Region | Must name |
  |---|---|
  | `ACTIVATION` header comment | gating, identity and review-App secrets (`ANTHROPIC_API_KEY`: see D-3) |
  | `arm` step `env:` | identity secrets |
  | `guard` step `env:` | gating, identity and review-App secrets |
  | `guard` skip test (the `if [ -z … ]` that sets `configured=false`) | exactly the gating secrets, resolved from variable to secret through the step's `env:` |
  | "AI reviewer not configured" `::notice` | every gating secret |
  | "half-configured" `::warning` lines | each identity secret, matching the variable that line's branch found empty or set |
  | "Review App not configured" `::error` | both review-App secrets |

- **FR-2 — No stale names.** In every FR-1 region, each upper-case underscore-joined token must be
  a declared secret or appear on an explicit list of known non-secret names (for example
  `AI_REVIEW_BOT_LOGINS`, `AI_REVIEW_APP`, `GITHUB_TOKEN`). Anything else fails and is named. The
  rule does not guess from a suffix such as `_KEY`, so a rename to an unusual name cannot slip by.
- **FR-3 — Review-App pair is nameable.** The test must be able to tell the review-App secrets
  from the failover key without retyping them. The pair gets its own exported constant, which
  `REVIEWER_OPTIONAL_SECRETS` includes, and `describeReviewerSecrets` uses it instead of its two
  string literals.
- **FR-4 — Shipped copy.** FR-1 and FR-2 run against the decoded `AI_REVIEW_WORKFLOW` as well, so
  the copy scaffolded into other repos is held to the same rule.
- **FR-5 — One source for the checklist.** One TS export beside the constants describes the
  activation checklist: each secret, whether it is required or optional, and the condition. A pure
  function renders it. SPEC-033 FR-4's surface, when built, uses that function. How SPEC-033's
  prose stops being a second copy is D-1.
- **FR-6 — Checklist cannot omit a secret.** A test fails if any name in the three constants is
  absent from the checklist export (unless D-3 exempts it), if the export holds a name in none of
  them, or if its required/optional marking disagrees with `REVIEWER_SECRETS`.
- **FR-7 — Fail visibly.** If a region cannot be located, or extracts as empty, the test fails and
  names the region. A missing region never reads as "nothing to check".

## Acceptance criteria

- **AC-1** Renaming any one secret in its constant only turns the test red and names each stale
  region (FR-1).
- **AC-2** After an otherwise complete rename, leaving the old name in any single FR-1 region turns
  the test red. This is proven one region at a time (FR-1, FR-2).
- **AC-3** Adding an identity secret's variable to the guard's skip test turns the test red (FR-1).
- **AC-4** The AC-2 mutations applied to `AI_REVIEW_WORKFLOW` turn the test red (FR-4).
- **AC-5** Adding a secret to a constant without a checklist entry turns the test red (FR-6).
- **AC-6** Deleting the `ACTIVATION` header, renaming a step id, or rewording a message title so a
  region is not found fails with that region's name (FR-7).
- **AC-7** On the unmutated tree the test passes, and the existing assertions in both test files
  still pass unchanged.

## Invariants

- **INV-1** No silent gate (constitution invariant 2): an unreadable file or missing region fails.
- **INV-2** Tests read local files only; no network and no new dependency (constitution invariant 1).
- **INV-3** The three secret sets stay disjoint. Their membership and the probe's results,
  including its user-facing sentences, are unchanged.
- **INV-4** `ADOPTER_REQUIRED_SECRETS` does not grow.
- **INV-5** `ai-review.yml` runtime behaviour is unchanged. Any edit to it is comment-only, with
  the shipped copy regenerated by `scripts/gen-ci-templates.mjs`, never by hand.

## Out of scope

- Secret names in places outside FR-1: other comments and messages in `ai-review.yml`, and
  `ready-to-merge.yml`'s header (see D-4).
- Building SPEC-033's governance command or any other UI.
- Changing which secrets exist (SPEC-034's broker would do that).

## Decisions needed (Clarify)

- **D-1 — What happens to SPEC-033 FR-4's hand-written list?**
  - **(a, rec) Remove the secret names from FR-4 and point to the FR-5 export.** Nothing is left to
    drift. Cost: a reader must open code to see the list, and the body edit means SPEC-033, which
    has an approval record, needs re-approval.
  - (b) Keep the list in FR-4 and add a test comparing it to the export. Cost: a test parsing spec
    prose is fragile, and every secret change then re-stales SPEC-033's approval.
  **Recorded selection:** (a), remove the secret names from SPEC-033 FR-4 and point to the FR-5 export - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **D-2 — Is the `ACTIVATION` header checked or generated?**
  - **(a, rec) Checked** (FR-1, FR-2). Cost: it stays hand-written, so only names are guaranteed,
    not that the surrounding instructions are right.
  - (b) Generated from the export. Cost: a new generator writing into a workflow file, for a long
    comment that is mostly explanation.
  **Recorded selection:** (a), checked - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **D-3 — `ANTHROPIC_API_KEY` is not in the `ACTIVATION` header today.**
  - **(a, rec) Add a short optional step for it to the header** and require it like the others.
    Cost: touches `ai-review.yml` (comment only), so the PR is a machinery PR needing a human merge.
  - (b) Exempt it, with the reason recorded in the test. Cost: that name can go stale unnoticed,
    except in `secrets.*` references.
  **Recorded selection:** (a), add a short optional step for `ANTHROPIC_API_KEY` to the header - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **D-4 — How far does "whole-file" reach?**
  - **(a, rec) The named regions in FR-1.** Cost: a stale name in another comment or message, or in
    `ready-to-merge.yml`'s header, is not caught.
  - (b) Apply FR-2 to every line of both workflows. Cost: a long non-secret allowlist that most
    workflow edits would have to touch.
  **Recorded selection:** (a), the named regions in FR-1 - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **D-5 — Is the render function (FR-5) built before it has a caller?**
  - **(a, rec) Yes, with its test,** because #825 asks for it. Cost: unused production code until
    SPEC-033's surface is built.
  - (b) Ship only the data and FR-6, and leave rendering to SPEC-033. Cost: #825's second item is
    only partly delivered, and SPEC-033 must be told to use the export.
  **Recorded selection:** (a), yes, built with its test - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
