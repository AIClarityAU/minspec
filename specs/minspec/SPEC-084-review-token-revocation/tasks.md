---
id: SPEC-084
type: tasks
# tier lives on requirements.md, the single tier-carrying approvable. A tier on a sibling
# document is read by spec-gate.py as a second, unapproved spec. (SPEC-084 is T3.)
# status and phases here carry the current phase state. requirements.md stays frozen at its
# approved hash (approval sidecar under .minspec/approvals/), so its own phases lag. This file
# has no approval record of its own: these two fields describe and never seal.
status: planning
product: minspec
epic: EPIC-009  # Team Readiness
relates_to: [SPEC-034, DR-094, DR-097, DR-112, "#2335"]
phases:
  specify: done
  clarify: done
  plan: done
  tasks: done
  implement: pending
---

# SPEC-084 - Tasks

The order below is the order of work. Each task is one agent run: one concern, a few files, its
own test. It names the requirement IDs it satisfies, the files it touches, what it needs first,
and what an outside observer checks to call it done. The plan is [design.md](design.md) (D-1 to
D-12 are its decisions); the contract is [requirements.md](requirements.md).

Every backticked path in this file is a file this change edits or creates. Files it only reads
are named in prose, so the spec gate's ownership signal stays as narrow as the change.

Nothing is paused and no founder decision blocks any task. Groups 1 and 3 are ordinary pull
requests. Task 2.1 edits the workflows folder, which an agent cannot push (DR-097): the agent
commits the branch and the founder pushes it as one step. Each test is written red first, then
made green in the same run, and the run's pull request quotes the red.

## 1 - Before the workflow change

- [ ] **1.1** (FR-13, D-10, D-11) `specs/minspec/SPEC-084-review-token-revocation/observations.md`
  (new) - observe P-1, P-2, P-3 and P-7 and record each with what was run, when, against which
  API base, and the status codes that came back; never a token value. P-1 and P-3: one freshly
  minted installation token, `DELETE /installation/token` then the D-4 probe
  (`GET /installation/repositories?per_page=1`). P-2: two freshly minted tokens for the same
  installation, revoke one, probe both. The tokens are minted for this run only; never revoke the
  token `~/.claude/scripts/gh-app-token.sh` returns (D-11). If no fresh-mint path is available to
  the agent, stop and report that, rather than reuse a shared token. P-7: read
  `@octokit/auth-app`'s installation-token cache in the version the broker's lockfile pins and
  quote the lines. Copy in the P-6 observation from design.md's evidence section.
  *Needs:* nothing.
  *Done when:* the file records all four with a dated command and its result. If P-1 or P-2 is
  false, stop: requirements.md says the design does not stand, and Clarify reopens DQ-1.
- [ ] **1.2** (FR-11, AC-7, D-9) `packages/minspec/tests/broker-token-freshness.test.ts` (new) and
  `packages/broker/src/app-auth.ts` (comment only) - two exchanges through
  `makeInstallationTokenFactory` for one repository, with `@octokit/auth-app` replaced by a double
  that caches per instance, assert two `createAppAuth` constructions, two mint calls and two
  distinct tokens. Add a comment at the `createAppAuth` call stating that construction stays per
  call because the job revokes its token (SPEC-084 FR-11).
  *Needs:* nothing.
  *Done when:* green, and red against a temporary module-scoped `createAppAuth`; the pull request
  quotes that red. The existing `broker-app-auth.test.ts` and `broker-handler.test.ts` pass
  unchanged.

## 2 - The workflow change (founder-pushed, then a bot merge under DR-112)

- [ ] **2.1** (FR-1 to FR-10, FR-12, FR-14, AC-1 to AC-6, AC-8, D-1 to D-8, D-12)
  `.github/workflows/ai-review.yml`, `packages/minspec/src/lib/ci-review-templates.ts`
  (regenerated), `packages/minspec/tests/ai-review-token-revoke.test.ts` (new) - one change:
  `skip-token-revoke: true` on the mint step; the `Record App token mint time` step
  (`id: app-token-time`, D-3) right after it; and the revocation step as the last entry of
  `&review-steps`, `if: always()`, `timeout-minutes: 2`, its script between
  `# >>> revoke-installation-token` / `# <<< revoke-installation-token` markers, following
  design.md "The step, in order". The step's comment states D-6's two premises. Regenerate the
  embedded copy with `node scripts/gen-ci-templates.mjs`. Tests, in the new file:
  structure (AC-1: exactly one revocation step, `always()`, after every step that references
  `steps.app-token`, with a self-check that moving a token-using step below it fails; D-7: the
  revocation step and `skip-token-revoke` appear together or not at all; AC-5: no `${{ }}` in the
  script, the token taken from `env:`, only `GITHUB_API_URL` as a base, no `set -x`, no `curl -v`;
  D-5: `REVOKE_TOKEN` is `steps.app-token.outputs.token` alone; FR-6: no `continue-on-error`).
  Logic, by extracting the region and running it with `curl` and `date` as PATH stubs: every
  AC-2 case; AC-3 for each `failed` case (exit non-zero, `::error`, a summary line with "not
  revoked" and a time, no unqualified "revoked"); AC-4 (mint success plus empty token gives
  `failed`; mint `failure` or `skipped` gives `nothing-to-revoke` and exit 0); D-6 (mint `skipped`
  exits 0 whatever `REVOKE_TOKEN` holds); D-3 (empty expiry never yields `expired`); AC-6 (a
  hanging stub ends `failed` inside 60 seconds, and a `401` or `403` is never retried).
  *Needs:* 1.1 with P-1 and P-2 observed true.
  *Done when:* the new tests are green and quoted red first; `npm run check:swallowed-gate`,
  `npm run validate` (template byte-equality, AC-8) and the existing ai-review workflow tests pass.
  The agent commits the branch and reports it; the founder pushes it.
- [ ] **2.2** (FR-13, AC-9 first half, D-10) `specs/minspec/SPEC-084-review-token-revocation/observations.md` -
  on 2.1's own pull request runs, before merge, record one each of: a success run, a run made to
  fail on purpose by a throwaway commit that is reverted before merge, and a run cancelled by a
  superseding push. For each: the summary receipt, and a probe made afterwards with that run's
  token refused (P-1, P-3, P-5); the verdict label's sender still the bot and `ready-to-merge`
  unchanged (P-4, SPEC-034 AC-8). Attach the same records to the pull request body.
  *Needs:* 2.1 pushed.
  *Done when:* all three receipts read `revoked` and each later probe got `401`. Any other result
  keeps 2.1 open and goes back to 2.1.

## 3 - After the merge

- [ ] **3.1** (FR-8, FR-15, AC-10, DQ-4, D-2) `docs/decisions/DR-094.md`,
  `specs/minspec/SPEC-034-oidc-review-broker/tasks.md` - link this spec beside #2335 in DR-094's
  `## Follow-ups (tracked)`; narrow its accepted-risk wording to the run's duration with the
  residual risk stated as requirements.md "Residual risk" states it, only now that AC-9's
  observation exists. In SPEC-034's tasks, add to task 6.2 that SPEC-084's revocation must be live
  on the broker path before any outside repo authenticates (DQ-4), and to task 1.4b that its mint
  step feeds the revocation step's three inputs (D-2). Search the tree for any claim that review
  tokens "are revoked" without the qualifier, and fix each.
  *Needs:* 2.1 merged, 2.2 recorded.
  *Done when:* `npm run validate` passes and the search finds no unqualified claim.
