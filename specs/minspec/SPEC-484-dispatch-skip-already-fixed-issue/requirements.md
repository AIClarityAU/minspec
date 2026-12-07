---
id: SPEC-484
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-002  # Signpost Integrity — dispatching an issue that already has a fix wastes an agent run and leaves a conflicting duplicate PR
relates_to: [SPEC-044, SPEC-073, SPEC-421, DR-066, DR-076, "#726", "#705", "#707", "#708", "#3161", "#3241", "#3452", "#3348", "#1628"]
affects: [scripts/dispatch-issue.sh, scripts/lib/issue-lease.sh, scripts/drain-inbox.sh]  # co-edited, not owned (SPEC-038 single-owner)
implements: none
implements_reason: >-
  Specify phase only. The parts already on main were built under #3161, #3241 and #3452, not
  under this spec; the residual requirements below are not built.
phases:
  specify: in-progress
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# MinSpec — Dispatch skips an issue that already has a fix: the remaining gaps (Requirements)

> **SPECIFICATION ONLY.** Materializes **[#726](https://github.com/AIClarityAU/minspec/issues/726)**.
> No DR: every choice is a same-day-reversible change to dev-time dispatch scripts. Rests on
> SPEC-044 (claim lease) and DR-066 (no silent gate).
>
> **Renumbered.** This draft was first written as SPEC-137. `main` has since given SPEC-137 to a
> different, approved spec (`SPEC-137-error-log-diagnostics`), so this one is now SPEC-484.

## One-Sentence Scope

Close the remaining ways dispatch can still produce a duplicate fix: a fix that lands while the
agent is working, a fix already merged while the issue stays open, a kill switch that also
disables the existing refusals, and a drain-side skip that anyone can trigger.

## Already built (do not redo)

Read from `origin/main` at `8482b0c9`; line numbers refer to that commit. Read as code, not run.

| #726 asks for | State | Where |
|---|---|---|
| Skip a CLOSED issue | Built | `lease_gate_open_unshipped`, `scripts/lib/issue-lease.sh:217` |
| Skip when an OPEN PR closes the issue (dispatcher) | Built (#3161): `closingIssuesReferences`, trusted authors only, fails closed | `lease_open_closing_prs`, same file; reached from `scripts/dispatch-issue.sh:1443` |
| Skip when an OPEN PR closes the issue (drain) | Built (#3241): closing references plus body keywords | `_pr_claims` / `_drop_pr_claimed`, `scripts/drain-inbox.sh` |
| Second concurrent dispatch no-ops | Built (SPEC-044): per-item `flock` and soft claim | `scripts/dispatch-issue.sh:1428-1450` |
| Own `agent/issue-N` already has work and an open PR | Built (#3452): stands down | `issue_branch_open_pr`, `scripts/lib/issue-branch.sh:52` |

The earlier draft of this spec asked for several of these. Those requirements are withdrawn.

## Remaining gaps

1. **No recheck at publish.** The main publish path runs the egress, specify-scope and
   workflow-push guards and then pushes (`scripts/dispatch-issue.sh:2813-2827`). None asks
   whether the issue was closed, or another PR opened or merged for it, during the build. The
   issue describes this window: a human fix landing as #707 while the agent worked. Whether that
   is the order #705 actually took is **unverified**.
2. **Merged fix, issue still open.** The claim-time gate reads OPEN PRs only. The drain's
   reconciler looks for merged PRs only for `agent-done` issues and only on head
   `agent/issue-N`, so a merged `fix/N-…` PR that did not close its issue is not seen.
3. **Claim kill switch disables the refusals.** `lease_gate_open_unshipped` sits inside
   `if MINSPEC_CLAIM_OFF != 1` (`scripts/dispatch-issue.sh:1428`), so switching the claim off
   also switches off the closed-issue and open-PR refusals.
4. **Drain skip trusts any author.** The dispatcher filters PR authors because the repo is
   public; `_pr_claims` does not. By that reading, a fork PR whose body says `Closes #N` removes
   #N from the drain queue while it stays open. It also reads at most 1000 PRs without
   detecting that the list was cut off.

## Functional Requirements

- **FR-1 (publish-time recheck).** After the agent exits and before the first push, dispatch
  re-reads the issue state and the PRs that close it. It publishes nothing if the issue is
  CLOSED, or a trusted-author PR other than one from this repository's `agent/issue-N` closes it
  and is OPEN, or was MERGED and not vetoed under FR-4. This applies to full and specify-only runs.
- **FR-2 (what a publish hold leaves behind).** The worktree and local commits are kept. The
  issue loses `agent-running` and gets one comment naming the reason, the other PR and the
  branch. It is not marked `agent-done`. The label it ends with is Decision 2.
- **FR-3 (merged-fix refusal at claim time).** If the issue is OPEN and a trusted-author MERGED
  PR closes it, dispatch declines before the claim and names the PR.
- **FR-4 (reopen veto).** A merged PR does not count when the issue was reopened after that PR
  merged: a human has rejected it as the fix (same rule as #1628).
- **FR-5 (what counts as closing).** A closing reference, or a closing keyword for N in the PR
  body. A bare mention or `Refs #N` never counts, and branch name alone never counts, so a
  merged specify-only PR (#3348) cannot block the later build dispatch.
- **FR-6 (one predicate).** Claim-time gate, publish recheck and drain skip apply the same
  definition of "closing" and the same author-trust filter. One shared implementation is
  preferred; otherwise one fixture table runs against all of them.
- **FR-7 (refusals survive the kill switch).** The closed-issue, shipped-marker, open-PR and
  merged-PR refusals run whether or not `MINSPEC_CLAIM_OFF=1`.
- **FR-8 (fail closed and visibly).** An errored, truncated or unparseable read declines (claim
  time), holds publication (publish time), or holds dispatch (drain), and says so. An untrusted
  PR's bad or oversized data must not trigger this for other issues.
- **FR-9 (declined is not a dispatch).** A claim-time decline uses `exit_declined` (#2641). A
  publish-time hold happens after the claim, so it still counts as a started run.
- **FR-10 (no comment spam).** A refusal that recurs each cycle posts at most one comment per
  issue and blocking PR.

## Acceptance Criteria

- **AC-1.** A trusted OPEN `fix/N-slug` PR with `Closes #N` appears between claim and publish:
  no push, no PR, `agent-running` removed, one comment naming that PR (FR-1, FR-2).
- **AC-2.** The issue is closed during the build: nothing is published (FR-1).
- **AC-3.** The only closing PR is this repository's own `agent/issue-N`: publication proceeds.
  A fork PR with the same head name gets no such exemption (FR-1).
- **AC-4.** Issue OPEN, trusted MERGED PR closes it, no later reopen: declined before any
  worktree exists. With a reopen after the merge: proceeds (FR-3, FR-4).
- **AC-5.** A merged spec PR carrying only `Refs #N` does not decline the build (FR-5).
- **AC-6.** An untrusted PR with `Closes #N` is ignored by the claim gate, publish recheck and
  drain skip alike (FR-6).
- **AC-7.** With `MINSPEC_CLAIM_OFF=1`, a closed issue and an issue with a trusted open closing
  PR are both still refused (FR-7).
- **AC-8.** For each of the three call sites, a failing read, invalid JSON and a truncated list
  produce a visible refusal or hold and never proceed (FR-8).
- **AC-9.** Two consecutive cycles against the same blocking PR leave one comment (FR-10).
- **AC-10.** Existing behaviour holds: the tests for #3161, #3241, #3452 and the SPEC-044
  stand-downs still pass.

Each new refusal test must be shown failing without its change.

## Invariants (must not break)

- Constitution 1 (offline core): the network reads stay in `scripts/`; none is added to `packages/`.
- Constitution 2 (no silent gate): FR-8.
- Constitution 3 (blast radius): nothing here ships to adopters.
- SPEC-044: the soft claim stays advisory; labels are never the authority for these decisions.
- A refusal deletes nothing: no branch, worktree or commit.

## Out of scope

- Runs that find the work already done and make no commit: SPEC-421.
- Worktree and branch reclaim: SPEC-384, SPEC-467.
- Rechecking on the later pushes to an already-open PR (shepherd and remediation paths).
- Detecting an equivalent fix that never references the issue.

## Decisions needed (Clarify)

1. **PRs that point at the issue only by branch name** (`fix/N-slug`, no keyword).
   - (a) **Closing reference or keyword only (rec).** Cost: such a duplicate is missed.
   - (b) Also match open PRs by branch name. Cost: spec, docs and partial-work branches would
     block the build. Whether #707 carried a closing reference is **unverified**.
  **Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
2. **Label after a publish-time hold.**
   - (a) **Add `needs-human-review` (rec):** someone must decide whether the unpublished work is
     worth anything. Cost: a manual step for what is usually a plain duplicate.
   - (b) Comment only. Cost: the finished work sits in a local worktree that nobody is asked to
     look at, and the issue has no state label.
  **Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
3. **Override for a deliberately competing fix.**
   - (a) **None (rec),** matching today's #3161 gate: close the other PR or remove its closing
     keyword. Cost: no way to run two competing fixes on purpose.
   - (b) An operator-only environment switch, logged when used, not settable from issue text or
     labels. Cost: a bypass that can be left set for a whole drain.
  **Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
4. **Is the residual worth building?** The main #726 request, skipping on an open closing PR, is
   already on `main`.
   - (a) **Build all four gaps (rec).** Cost: more `gh` reads per dispatch and a T3 change to
     the dispatcher.
   - (b) Build only gaps 3 and 4 (small) and drop the publish and merged-PR checks. Cost: the
     mid-build race described in #726 can still recur.
  **Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
