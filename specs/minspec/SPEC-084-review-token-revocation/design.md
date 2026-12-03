---
id: SPEC-084
type: design
# tier lives on requirements.md, the single tier-carrying approvable. A tier on a sibling
# document is read by spec-gate.py as a second, unapproved spec. (SPEC-084 is T3.)
# status and phases here carry the current phase state. requirements.md stays frozen at its
# approved hash (approval sidecar under .minspec/approvals/), so its own phases lag. This file
# has no approval record of its own: these two fields describe and never seal.
status: planning
product: minspec
epic: EPIC-009  # Team Readiness
implements: none
implements_reason: Plan document. requirements.md keeps its `implements: none` placeholder (implements is part of the approval hash, so it cannot be filled in without staling the approval); the files this spec owns are listed under "Components" below.
relates_to: [SPEC-034, DR-094, DR-066, DR-097, DR-112, DR-123, SPEC-054, SPEC-268, "#2335", "#1869"]
phases:
  specify: done
  clarify: done
  plan: done
  tasks: done
  implement: pending
---

# SPEC-084 - Design: revoke the review job's installation token when the run ends

Plan for [requirements.md](requirements.md). Citations of "today" are against `origin/main`
`5573b44c`, the commit this plan was written on. Nothing is built: no step in
`.github/workflows/ai-review.yml` calls `DELETE /installation/token`, and no merged pull request
touches this spec beyond its specification, Clarify record and approval (#3987, #4060, #4064,
#4065). Line numbers below are to that commit and will drift.

## What changed since the spec was written

The spec read main at `696dd202`. Since then SPEC-268 (review without an App, #2982) split the
review into two jobs that run the **same steps** through a YAML anchor (`&review-steps`,
`ai-review.yml:265`):

- `runner` (`:256`), the App arm, keeps `contents: read` and writes with the App token.
- `runner-actions` (`:1787`), the GITHUB_TOKEN arm, has write scopes and writes with
  `github.token`. In that arm the mint step is skipped (`if: steps.guard.outputs.identity ==
  'app'`, `:356`).

Every write step selects its token through one expression (`:212`, for example `:1733`). The
mint step is now at `:354`, the fail-closed backstop at `:1730` (still the last step), and the
two `if: always()` posting steps at `:1241` and `:1392`. The merge gate in the GITHUB_TOKEN arm
reads the `runner-actions` **job** conclusion (`.github/scripts/ai-review-guard.js:1351`). D-5
and D-7 below follow from this.

## Clarify answers (recorded in requirements.md, not decided here)

DQ-1 to DQ-5 each carry a recorded selection in requirements.md (#4060, under DR-123, the
agent-closes-Clarify decision), ratified by the approval in #4065: DQ-1 (A) the job revokes
directly, no broker route; DQ-2 (A) a failed revocation reds the job and the verdict stands;
DQ-3 (A) one explicit step covers both mint sources and the native action's own revocation is
switched off; DQ-4 (A) revocation gates SPEC-034 task 6.2; DQ-5 (A) no outside witness, a
missing receipt means not revoked. This plan builds those answers and reopens none of them.

## Evidence gathered for this plan (observed 2026-12-04, not recalled)

- **P-6 observed from the pinned source.** `actions/create-github-app-token` at
  `f2acddfb5195534d487896a656232b016a682f3c` (v1.9.0): `action.yml` declares a
  `skip-token-revoke` input and a `post: dist/post.cjs` hook; `lib/post.js` returns early when
  that input is truthy, skips when its saved `expiresAt` has passed, and on a failed
  `DELETE /installation/token` calls `core.warning`, so the job stays green. The action's
  outputs are `token`, `installation-id` and `app-slug` only: it does not expose the token's
  expiry. This settles P-6 as true and is recorded again with the FR-13 observations (task 1.1).
- **`ai-review-runner`'s jobs are not required checks here.** `GET
  repos/AIClarityAU/minspec/rules/branches/main` lists the required contexts `lint`, `test`,
  `MinSpec SDD validation`, `ai-review`, `ready-to-merge`, `build`. The `ai-review` context is
  the explicit check-run posted at `:1240`, not the job. Adopters' default required set is
  `['MinSpec SDD validation']` (`packages/minspec/src/lib/ruleset-advisor.ts:81`). DQ-2's
  "the Plan must check" is answered: in this repo and in a default adopter, a red `runner` job
  blocks no merge.
- **P-7 not observed.** `@octokit/auth-app` is not installed in this checkout. FR-11's test
  does not depend on it (D-9), so it stays an observation for task 1.1, not a premise.

## Decisions

Each entry was **chosen by the planning agent on its recommendation; not a founder decision.**
They are the choices requirements.md leaves to the Plan (FR-9's budget, FR-10's testability,
FR-13's recording, DQ-2's required-check check) and the ones the SPEC-268 split forces. Each
can be undone in under a day by reverting one pull request, and none contradicts an approved
sentence in requirements.md.

- **D-1, the logic is inline bash in the workflow step, between region markers.** The script
  sits between `# >>> revoke-installation-token` and `# <<< revoke-installation-token`, uses
  only `bash`, `curl` and `date` from the runner image, and is extracted and run by a test with
  those three as PATH stubs, the pattern of `packages/minspec/tests/ai-review-verdict-carry-glue.test.ts`
  and the `backstop-verdict-clear` region (`:1757-1764`). That is how FR-10 holds: the step
  reads nothing from the workspace, so a failed base checkout cannot stop it. *Rejected:* a
  script under `.github/scripts/` run from the base checkout, which the checkout failure path
  (`:415`) would disable, the exact case FR-10 names; and `actions/github-script` or any other
  action, a new supply-chain dependency holding a bearer credential, which requirements.md
  already rejects.
- **D-2, the step's input contract is three environment variables.** `REVOKE_TOKEN` (the token),
  `REVOKE_MINT_OUTCOME` (the mint step's `outcome`), and `REVOKE_LATEST_EXPIRY` (epoch seconds,
  the latest moment the token can be valid, possibly empty). The broker path, when SPEC-034
  task 1.4b builds it, feeds the same three from its own mint step (its response carries
  `expires_at`, `packages/broker/src/mint.ts:196`), so DQ-3's "one explicit step" stays one
  step. *Rejected:* a second step per mint source, which is two classifications for one fact.
- **D-3, `REVOKE_LATEST_EXPIRY` for the native mint comes from a timestamp step right after it.**
  The native action does not output the expiry (evidence above). A new step `Record App token
  mint time`, `id: app-token-time`, running only when the mint succeeded, writes
  `latest_expiry = (time after the mint) + 3600 + 120`. GitHub sets expiry one hour after
  creation and creation precedes that timestamp, so this is an upper bound; the 120 seconds
  cover runner-to-GitHub clock skew (the broker handles the same skew in `mint.ts:57-60`). The
  step classifies `expired` only when now is past that bound, so an early `401` is always
  `failed`, never `expired`. If the value is empty (the timestamp step did not run), `expired`
  is impossible and the summary line states the latest validity as now plus one hour, which
  can only overstate (INV-8). *Rejected:* a timestamp taken before the mint, which is a lower
  bound and would let `expired` be claimed while the token is still live; and decoding the
  expiry from the token, which GitHub does not encode.
- **D-4, the probe is `GET $GITHUB_API_URL/installation/repositories?per_page=1`.** It answers
  only to an installation token, so a `200` proves the token still works and a `401` proves it
  does not. `revoked` needs `204` then `401` (FR-5); any other probe answer, including `403`,
  is `failed`. *Rejected:* `GET /rate_limit`, whose handling of a bad credential is less clearly
  tied to the installation; and `GET /repos/{repo}`, which on a public repo can succeed for
  reasons other than the token. P-3 is observed against this exact call in task 1.1.
- **D-5, the step never touches `github.token`.** `REVOKE_TOKEN` is
  `steps.app-token.outputs.token` and nothing else, not the arm-selection expression the write
  steps use. In the GITHUB_TOKEN arm the mint is skipped, so the outcome is `nothing-to-revoke`
  and the step exits zero. *Rejected:* reusing the selection expression, which in that arm
  would send `DELETE /installation/token` with the workflow's own token, a credential this spec
  does not cover and GitHub already expires at job end.
- **D-6, a failed revocation can red only the App-arm job, which no gate reads (DQ-2 check).**
  From the evidence above: `runner` is not a required context here or in a default adopter, and
  the merge gate reads the `runner-actions` job conclusion, which D-5 keeps green. A T0 test
  pins the second half: with the mint outcome `skipped`, the step exits zero whatever the token
  variable holds. If either premise changes (an adopter requires the `runner` job, or the App
  arm grows a job-conclusion witness), DQ-2 (A) becomes merge-gating in effect; the step's
  comment says so, so the next editor sees it. *Rejected:* `continue-on-error` to make the
  question moot, which FR-6 forbids.
- **D-7, placement: the revocation step is the last entry of `&review-steps`, after the
  fail-closed backstop.** Both jobs get it through the anchor, and its condition is
  `if: always()`, so it runs on success, failure and cancellation (FR-1). A failure in it cannot
  trigger the backstop, which has already been evaluated (INV-4). The mint step gains
  `skip-token-revoke: true` in the same change and never in a separate one: switching off the
  action's post-job revocation without the replacement leaves no revocation at all, and the
  replacement without the switch-off leaves a second, later consumer that FR-2 forbids (post
  hooks run after every main step). A T0 test asserts the two appear together or not at all.
  *Rejected:* placing it before the backstop, which removes the only identity that can post
  `ai-review:changes` on an errored run (FR-2).
- **D-8, budget: 10 seconds per request, three attempts, 60 seconds in total, enforced inside
  the script.** Each `curl` has `--connect-timeout 5 --max-time 10`. Only transport errors,
  `429` and `5xx` are retried, after 2 and then 4 seconds; a `401` or `403` is never retried.
  Before each attempt and before the probe, the script checks a deadline 50 seconds from its
  start and ends as `failed` if it would pass it, which keeps the worst case (three revocation
  attempts, two waits, one probe) under 60 seconds. The step also carries `timeout-minutes: 2`
  as an outer bound only. *Rejected:* relying on `timeout-minutes` alone, which kills the step
  without a receipt; AC-6 requires the step itself to end as `failed` inside the budget.
- **D-9, FR-11 is a test plus a comment; the broker's code does not change.** A new test drives
  `makeInstallationTokenFactory` twice for one repository with `@octokit/auth-app` replaced by a
  double that caches per instance, the behaviour P-7 describes, and asserts two constructions,
  two mint calls and two distinct tokens. It is shown red against a deliberately module-scoped
  `createAppAuth` first (AC-7). Because the double simulates the cache, the test is meaningful
  whether or not P-7 holds. A comment at `packages/broker/src/app-auth.ts:52` states why the
  construction stays per call. *Rejected:* a code change to the broker, which nothing requires
  today and which would widen a key-custody diff.
- **D-10, the FR-13 observations live in one file in this spec folder.** `observations.md`
  records, for P-1 to P-7, what was run, when, against what, and what came back, with secrets and
  token values never written. P-1 to P-3 and P-7 are observed before the workflow change merges
  (task 1.1); P-4 and P-5 are observed on the implementing pull request's own runs, because a
  `pull_request` run takes its workflow from the pull request's merge commit, so the new step
  runs there before merge (task 2.2). *Rejected:* attaching observations only to the pull
  request body (AC-9's minimum), which leaves no record in the tree once the pull request is
  closed.
- **D-11, task 1.1 mints its own two tokens and never revokes a shared one.** P-2 is observed
  with two fresh installation tokens minted for the observation, one revoked and the other
  probed. The token from `~/.claude/scripts/gh-app-token.sh` is never revoked: it may be a
  cached token shared by every live agent session, and revoking it would cut their GitHub
  identity until it is re-minted. *Rejected:* observing P-2 only through concurrent CI runs,
  which can show a failure but cannot prove its absence.
- **D-12, one workflow pull request, founder-pushed.** The step, the timestamp step,
  `skip-token-revoke`, the regenerated embedded template and the tests that extract the step
  land together: the byte-equality check (`packages/minspec/src/lib/ci-review-templates.ts:17-21`)
  fails if the workflow and its embedded copy land apart, and the extraction tests are red
  without the step. An agent cannot push `.github/workflows/` (DR-097), so the founder pushes
  that branch as one step; the bot then merges it under DR-112 (bot merges of machinery pull
  requests) once its gates pass. *Rejected:* splitting the tests into an earlier pull request,
  which would land red or skipped tests on main.

## Left for the founder

None blocks a build task. No question in requirements.md is open, and no decision above is a
tie, needs evidence the plan could not gather, is hard to undo, or is ruled out by an approved
sentence. The one human step is mechanical, not a decision: pushing the workflow branch in
task 2.1 (DR-097).

## Components

| File | Owner | Role |
|---|---|---|
| `.github/workflows/ai-review.yml` | this spec (the new steps only) | Mint switch-off, timestamp step, revocation step (FR-1 to FR-10, FR-12) |
| `packages/minspec/src/lib/ci-review-templates.ts` | generated | Embedded copy, regenerated by `node scripts/gen-ci-templates.mjs` (FR-14) |
| `packages/minspec/tests/ai-review-token-revoke.test.ts` | this spec | Structural and extracted-logic tests (AC-1 to AC-6, AC-8) |
| `packages/minspec/tests/broker-token-freshness.test.ts` | this spec | FR-11 (AC-7) |
| `packages/broker/src/app-auth.ts` | SPEC-034 (comment only here) | Why `createAppAuth` stays per call |
| `specs/minspec/SPEC-084-review-token-revocation/observations.md` | this spec | FR-13 records (D-10) |
| `docs/decisions/DR-094.md` | DR-094 (affected here) | FR-15 link; risk wording only after AC-9 |
| `specs/minspec/SPEC-034-oidc-review-broker/tasks.md` | SPEC-034 (affected here) | DQ-4 gate on task 6.2; D-2 contract on task 1.4b |

## The step, in order

1. If `REVOKE_MINT_OUTCOME` is not `success`: receipt `nothing-to-revoke`, exit 0.
2. If the token is empty: `failed` (FR-7).
3. `DELETE $GITHUB_API_URL/installation/token` with `Authorization: Bearer` from the
   environment, under D-8's budget.
4. `204`: probe (D-4). Probe `401` gives `revoked`; anything else gives `failed`.
5. `401` to the revocation call: `expired` if now is past `REVOKE_LATEST_EXPIRY`, else `failed`.
6. Anything else: `failed`.
7. Every path writes exactly one `$GITHUB_STEP_SUMMARY` line naming the outcome (FR-8). `failed`
   adds an `::error` annotation, a summary line containing "not revoked" and the latest validity
   time in UTC, and exits 1 (FR-6). `expired` says no reduction was achieved.

The script uses `set -uo pipefail`, never `set -x`, never `curl -v`, never prints a header, and
captures each `curl` exit code and status explicitly (FR-6, FR-12, AC-5). `GITHUB_API_URL` is the
only base URL (FR-3).

## Risks

- **R-1, a GitHub incident reds every App-arm run.** Accepted by DQ-2 (A); D-6 shows it blocks no
  merge here. The summary line says the token was not revoked and until when.
- **R-2, the anchor makes the step run in adopters' GITHUB_TOKEN-arm repos too.** It reports
  `nothing-to-revoke` there, which is true. FR-8's receipt holds in both arms.
- **R-3, the first live runs are on the implementing pull request.** If the step misbehaves there,
  the pull request stays open; main is unaffected until merge (D-10).
