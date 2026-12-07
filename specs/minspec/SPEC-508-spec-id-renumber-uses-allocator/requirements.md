---
id: SPEC-508
type: requirements
title: A spec-id renumber or a kept spec id is checked against open PRs by the parent, never picked by the agent
status: specifying
tier: T3
product: minspec
created: 2026-12-04
epic: EPIC-002  # Signpost Integrity - two specs under one id make every id-keyed answer unreliable
aspects: [spec-id, allocation, concurrency, dispatch, remediation, no-silent-gate, fail-closed]
depends_on: [DR-066, DR-076]  # DR-066 fail-closed gates; DR-076 specify-only dispatch
relates_to: [SPEC-227, SPEC-297, SPEC-486, SPEC-044, SPEC-273, "#4173", "#3164", "#1327", "#3023", "#3042", "#1120", "#4131", "#4135", "#4147", "#4149"]
affects: [scripts/dispatch-issue.sh, scripts/remediate-pr.sh]  # co-edited, not owned (SPEC-038 single-owner)
implements: none
implements_reason: >-
  Specify phase only. Which new files (a renumber command and its tests) this spec owns is
  fixed at Plan, after the Decisions.
phases:
  specify: done
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# SPEC-508: A spec-id renumber or a kept spec id is checked against open PRs

> **SPECIFICATION ONLY.** Nothing is built by the dispatch that produced this. A human
> reads it, answers [Decisions needed (Clarify)](#decisions-needed-clarify), and approves
> it before any code changes.

Materializes [#4173](https://github.com/AIClarityAU/minspec/issues/4173). No DR: every
choice is a change to dev-time scripts that can be undone in under a day. Rests on DR-066
(fail-closed gates) and DR-076 (specify-only dispatch).

## In plain terms

Every spec needs a unique number. A script (`scripts/next-spec-id.ts`) can pick a free one
because it can see every open pull request. Two paths skip it. A second dispatch of the
same issue is told to keep the old number, even if someone else has taken it since. And an
agent asked to fix the red check cannot see open pull requests, so it picks a number that
looks free and is not. After this spec, the parent script (which has network access) does
the checking and the renumbering. The agent never chooses.

## Context - what the code does today (read at `origin/main` `43d90b4d`)

- **Re-dispatch.** `scripts/dispatch-issue.sh:1577-1587` builds `SPEC_ID_TEXT`. The
  allocated-id wording ends "If a spec for this issue already exists, keep ITS id", with no
  condition on whether that id is still free.
- **Allocator callers.** A search of `scripts/**/*.sh` finds one call to
  `next-spec-id.ts`: `dispatch-issue.sh:1581`. Neither remediation path calls it.
- **Sweep remediation.** `scripts/remediate-pr.sh`, `agent-remediate-checks` branch (from
  about line 1345), puts only the failing check **names** in the prompt and says to
  reproduce with `npm test`, `lint`, `build` and `validate`. Log text is deliberately not
  fed in (untrusted channel).
- **Creator-shepherd.** `shepherd_fix` (`dispatch-issue.sh`, about line 2443) passes the
  classifier's action token and review feedback. It passes no check name and no id.
- **The check.** `.github/workflows/dr-id-collision.yml` has one job, named
  `DR id uniqueness`, and its script (`scripts/check-dr-id-collision.ts`) decides both DR
  ids and spec ids (#1327, `decideSpecIdCollision`).
- **The decision.** `decideSpecIdCollision` (`scripts/lib/spec-id-claims.ts`) is pure: an
  id held by another directory on the base fails; between two open PRs the higher-numbered
  one yields; a directory the PR vacates holds no id.
- **Whether the check is required.** The issue calls it required. The workflow header and
  CLAUDE.md call it advisory. I did not read the live ruleset (no network). This spec
  does not depend on the answer.

The incident table and commits (`b5f15ae3`, `ca58c3bb`) are taken from the issue and were
not re-verified here.

## Root cause (mechanism plus missing gate)

**Mechanism.** Two paths let a spec id be chosen without the open-PR view: the re-dispatch
prompt carries a stale id forward unconditionally, and remediation hands a networkless
agent a check name that it cannot reproduce, so it picks from its own checkout.

**Missing gate.** Nothing between that choice and the push compares the id with `main` and
the open PRs. The only comparison happens in CI, after publishing, and its "Next free id"
output never reaches either path.

## Relationship to existing specs

| Spec | Covers | What this spec adds or must not redo |
|---|---|---|
| SPEC-227 | Allocator and cross-PR gate | Reused unchanged. No second allocator, no second collision predicate. |
| SPEC-297 | Publish-time id guard for **specify-only** dispatch; fail closed when the allocator fails | Not redone. This spec covers the kept id and the two **remediation** paths, which SPEC-297 puts out of scope. See DQ-3 for the one overlap. |
| SPEC-486 | DR-id allocator (`next-dr-id.ts`) and `renumber-dr.ts` | DR ids stay there. Neither script exists on `main` yet. This spec only stops an agent from guessing a DR id (FR-7). |

## Functional requirements

- **FR-1 (a kept id must be free).** Before a Specify dispatch builds its prompt, the
  parent finds the spec directories this issue's existing branch adds relative to `main`.
  For each, it applies the same decision as the CI gate (`decideSpecIdCollision`) against
  `main` and the open PRs, excluding this branch's own PR. With no PR yet, every other open
  PR counts as earlier. The prompt then states exactly one of: "keep SPEC-X" (free), or
  "SPEC-X is now held by <path or PR>; use SPEC-Y" where SPEC-Y was claimed through
  `next-spec-id.ts`. The unconditional "keep ITS id" sentence is removed.
- **FR-2 (the stale directory is renamed by the parent).** When FR-1 finds a held id, the
  parent renames it with the FR-4 command in the agent's worktree before launch, so the
  agent starts on the new id. A spec that `main` already holds under the same directory
  path is not a collision and is not renamed.
- **FR-3 (remediation asks the parent's own question).** When the `DR id uniqueness` check
  is red, both remediation paths (the drain sweep and the creator-shepherd) run the
  spec-id decision themselves in the parent, with network, from the parent's own checkout.
  They never parse CI log text. This happens before the rerun-first step and before any
  agent is launched. If the spec half is clean, the existing flow continues unchanged,
  subject to FR-7.
- **FR-4 (renumbering is deterministic).** If the spec half finds a clash, the parent
  claims one id per clashing directory through `next-spec-id.ts` and renames without an
  agent (DQ-1). The command:
  1. renames the `SPEC-N-slug` directory, keeping the slug;
  2. rewrites `id:` in every shard and the `# SPEC-N` heading;
  3. rewrites references to the full old directory name in files the PR itself adds or
     changes;
  4. leaves bare `SPEC-N` mentions alone, because they may mean the spec that rightly
     holds the id, and lists each with `file:line` in the PR comment;
  5. commits with a conventional message naming old and new id and the holder of the old.
- **FR-5 (never move a signed spec).** The command refuses when the directory has an
  approval record under `.minspec/approvals/`, or is already on `main`. A refusal goes to
  a human with the reason. No record is moved, rewritten or created.
- **FR-6 (no unchecked new id leaves an agent).** Before either remediation path pushes
  agent commits, and before a specify re-dispatch publishes, any spec directory those
  commits add or rename must pass the FR-1 decision. If not, nothing is pushed and the
  refusal names the id, its holder and the next free id. Where SPEC-297's guard is built,
  this uses that same function.
- **FR-7 (DR half: no guess).** If the red check's DR-id decision finds a clash, no agent
  is launched to renumber it. The parent hands the PR to a human with the gate's own
  message. This stands until SPEC-486's `renumber-dr.ts` exists, when it may replace the
  hand-off.
- **FR-8 (fail closed and visibly).** If the parent cannot run the decision, claim an id,
  rename, or push, it launches no agent for that failure, publishes no partial rename, and
  posts a comment saying what failed. No `|| true`, no fallback to a local-tree read.
- **FR-9 (existing limits apply).** A mechanical renumber is charged against the same
  attempt budget as an agent remediation, passes the egress guard, respects the claim and
  lease check, the automation-branch scope guard, and the refusal to push onto delegated-
  approval branches. Conflicting PRs are still left to a human.
- **FR-10 (the check's name is matched in one place).** The string `DR id uniqueness` is
  held in one definition used by both paths, so a later job rename (DQ-2) is one edit. A
  test fails if it differs from the job `name:` in the workflow file.

## Acceptance criteria

All with stubbed `gh` and fixture repositories; no test reaches the network.

- **AC-1 (FR-1, FR-2).** Branch adds `SPEC-137-a`; `main` holds `SPEC-137-b`. The prompt
  names a claimed free id, the worktree holds only the renamed directory, and "keep ITS
  id" does not appear. The test fails against today's script.
- **AC-2 (FR-1).** Same branch with SPEC-137 free everywhere: the id is kept.
- **AC-3 (FR-1).** The id is held only by another open PR: it is reassigned.
- **AC-4 (FR-3, FR-4).** A PR with the red check and a spec clash is renumbered and pushed
  with no agent launched. The new id is above every id on `main` and every open PR.
- **AC-5 (FR-4).** A mention of the old id that refers to the other spec is unchanged and
  is listed in the comment.
- **AC-6 (FR-5).** With an approval record present, nothing is renamed or pushed.
- **AC-7 (FR-6).** A stub agent that renames a spec onto an id held by an open PR (the
  #4131 case) has its push refused.
- **AC-8 (FR-7).** A DR-id clash launches no agent and hands off with the gate message.
- **AC-9 (FR-8).** With `gh` stubbed to fail, or the allocator to exit 1: no agent, no
  push, a visible comment.
- **AC-10 (FR-3).** Check red for an infrastructure fault and both decisions clean: the
  existing rerun-first behaviour is unchanged.
- **AC-11 (FR-9, FR-10).** Attempt-cap and delegated-branch refusals apply to a mechanical
  renumber; the name test fails when the two strings differ.

## Invariants (must not break)

1. **Offline core.** All of this is dev-time machinery in `scripts/`. Nothing is added to
   `packages/`.
2. **No silent gate.** The collision gate is not weakened, skipped or rerun into green.
   Every unreadable witness stops the path visibly.
3. **Blast radius.** This repository's dispatcher only; nothing MinSpec ships changes.
4. **Agents get no credential and no network.** Every `gh` read, claim and push stays in
   the parent, and CI log text still never enters a prompt.
5. **Signed text stays signed.** No approval record is touched (FR-5).
6. **One predicate.** CI and the parent decide "is this id free" with the same function.

## Out of scope

- Renumbering #4131, #4135 or #4147 by hand. The issue lists the ids claimed for that.
  One of them, SPEC-479, already has a directory on `main`
  (`SPEC-479-approval-pointer-truth`), so re-check each before use.
- A DR-id allocator or DR renumber command (SPEC-486).
- Making the check required (SPEC-486 FR-1) or editing the ruleset.
- Cross-machine claims (stated limit of `next-spec-id.ts`).

## Decisions needed (Clarify)

### DQ-1 - Who performs the rename?

- **(a) (rec) The parent, deterministically (FR-4).** Cost: bare prose mentions of the old
  id are only listed, not fixed, so a renamed spec can still say the old number until
  someone edits it.
- **(b) An agent, given an exact claimed id in its prompt.** It can judge which mentions
  to change. Cost: spends tokens on mechanical work, and the id is again only prose until
  FR-6 catches a miss.

### DQ-2 - Rename the job to "DR and spec id uniqueness"?

- **(a) (rec) No, not in this work.** Cost: the name keeps hiding that a failure can be
  about spec ids.
- **(b) Yes.** Clearer name. Cost: a founder push to a workflow file, plus a ruleset edit
  at the same moment if the check is required; a mismatch leaves every PR waiting on a
  check that never reports.

### DQ-3 - SPEC-297 would refuse a legitimately kept id

SPEC-297 FR-1 allows only the reserved id, or an id whose directory already existed on the
branch's **base**. A re-dispatch that keeps a free id from an unmerged earlier draft is
neither. SPEC-297 is at `planning`.

- **(a) (rec) This spec widens the allowed set:** an id FR-1 here judged free and told the
  agent to keep also passes. Cost: SPEC-297's text then understates the rule; its Plan
  must cite this spec, and editing it may need re-approval.
- **(b) Amend SPEC-297 FR-1 first.** One place states the rule. Cost: another approval
  read, and this work waits for it.
- **(c) Always take a new id on re-dispatch.** No conflict. Cost: ids churn on every
  re-dispatch and open references to the old one rot.

## Traceability

Issue #4173. Parked from runner item drid-red-1127. Related: SPEC-227, SPEC-297, SPEC-486,
#3164 (allocator), #1327 (spec ids in the DR check), #3042 (rerun-first).
