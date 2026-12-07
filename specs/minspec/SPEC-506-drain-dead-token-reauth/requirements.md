---
id: SPEC-506
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-007  # Agent Execute - the dev-time autonomous build/merge pipeline (same home as SPEC-235, the broker half of this fault)
aspects: [drain, credential, availability, token-refresh, lease, no-silent-gate]
depends_on: []
relates_to: [SPEC-235, SPEC-044, "#4164", "#2114", "#2090", "#2099", "#2066", "#2868", "#3176", "#3400", "#3501", "#3735", DR-003]
implements: none
implements_reason: >-
  Specify phase only. The files below are co-edited, not owned: drain-inbox.sh and
  issue-lease.sh are owned by SPEC-044. The test file is named at Plan.
affects: [scripts/lib/gh-bot.sh, scripts/drain-inbox.sh, scripts/lib/issue-lease.sh]
phases:
  specify: in-progress
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# SPEC-506: The drain replaces a dead token in its own shell instead of handing it to every child

> **SPECIFICATION ONLY.** Nothing is built until a human reads this, answers
> [Decisions needed (Clarify)](#decisions-needed-clarify) and approves it.

Materializes [#4164](https://github.com/AIClarityAU/minspec/issues/4164) (drain PR sweep keeps
handing a dead token to every `remediate-pr.sh` child). No decision record: every choice here
is reversed by reverting a script change, which is under the one-day DR filter.

## In plain terms

The drain holds one GitHub token and passes it to each helper script it starts. When that
token dies early, each helper finds out, gets a new one for itself, and exits. The drain never
learns, so the next helper starts on the same dead token. This spec makes the drain act on
what its helpers saw, and check an older token against GitHub before trusting it.

## Root cause

**Mechanism 1: the drain dates a token from when it first saw it.** `_gh_bot_adopt`
(`scripts/lib/gh-bot.sh:116`) starts the age clock when the value changes, and
`_gh_bot_token_is_stale` (`gh-bot.sh:171`) compares that clock with
`_GH_BOT_MAX_AGE`, 45 minutes. The broker serves a shared cached token (#2114) and returns
only the string, so a token can be dead while the drain reads it as young.

**Mechanism 2: the observation of death is made in a child and lost there.**
`remediate-pr.sh:890-892` calls `gh_bot_reauth_read` after a failed fetch. The new token lives
in that child's shell. `sweep_open_prs` (`scripts/drain-inbox.sh:1954`) greps the child's
output only for `ERROR: could not fetch PR`, which a successful retry never prints.

**Missing gate.** Nothing in the sweep turns a child's 401 into a re-mint in the drain's
shell, as the dispatch path does (#3176). Nothing checks a held token against GitHub.

**How a young token can be dead (inferred, not observed).** SPEC-235 records a broker cache
lifetime of 50 minutes (read there, not re-read from the host config here). A token adopted
late in that window has about 10 to 15 minutes of an hour left, yet the drain trusts it for
45. The log has no timestamps or token ages, so this cannot be confirmed from it. Revocation
or key rotation would produce the same symptom, and the requirements below cover both.

**What the drain log showed when this spec was written** (`/tmp/minspec-drain-inbox.log`,
2026-12-04; the issue's line numbers no longer match this file):

- 87 `WARNING: fetch of PR #N failed: ... HTTP 401` lines and 87 `Re-minted the read token`
  lines. The issue counted about 280 across more restarts.
- 13 lease reads failed with `HTTP 401`. Each was followed, for the same issue, by
  `succeeded after a token re-mint`. No `re-mint did not help` line appears. This bears on D3.

## Functional requirements

**FR-1. The sweep re-mints in the drain's shell on a child's 401 signal.** After each
`remediate-pr.sh` child in `sweep_open_prs`, if its captured output carries the signal chosen
in D1, the drain calls `gh_bot_reauth_read` in its own shell (never inside `$(...)`, a
pipeline or a subshell) before the next PR starts. This happens before any early return from
the loop, including the usage-limit return.

**FR-2. `gh_bot_warm_read` checks an older owned token against GitHub.** For a token this
library owns whose age is at least the probe threshold (default 600 seconds, a named
environment-overridable constant), it calls `gh api rate_limit` with that token. Cadence is D2.
The issue states this call does not count against the rate limit; I believe GitHub documents
that, unverified here. The probe uses `command gh`, so it cannot re-enter the `gh` wrapper.

**FR-3. Only a 401 means dead.** The probe's result is classified as follows:

| Result | Class | Action |
|---|---|---|
| success | live | keep the token |
| failure whose stderr names `HTTP 401` | dead | `gh_bot_reauth_read` in the caller's shell |
| any other failure (403, 429, 5xx, network) | unknown | keep the token, print one line with the reason |

That a dead installation token gets 401 from `rate_limit` is an assumption to confirm at Plan.

**FR-4. A dead token with no replacement is visible.** If FR-1 or FR-2 asks for a re-mint and
no different token is obtained, one line says which trigger asked and that the drain still
holds the same token. The existing failure verdicts (`_sweep_fetch_verdict`, #2868; the
dispatch auth stop, #3176) are unchanged. There is no retry loop.

**FR-5. Lease reads recover from a 401 where they do not already.** `lease_renew` and
`lease_verify_holds` already re-mint and retry once (#3501, #3735). The other readers do not:
the re-read in `lease_acquire`, `lease_release`, and `lease_reclaim_q`. Each gains one re-mint
and one retry, performed in the **caller's** shell, only when the failure is a 401. Placement
is D3. A read that still fails keeps its present fail-closed result.

**FR-6. A re-minted token must reach the write that follows it.** The retry of FR-5 must not
live only inside `lease_read_claims`. Every caller reads it as `claims="$(...)"`, a subshell,
so a token minted inside would die before the caller's `PATCH` or `DELETE`, and
`lease_renew`'s hand-back to its ticker (#3501) would never run.

**FR-7. Regression tests, one per mechanism.** Each uses a stub broker and a stub `gh` that
accepts or rejects by the `GH_TOKEN` value. No network, no real credential.

## Acceptance criteria

- **AC-1 (sweep, the T3 regression test).** The broker hands the drain token A, young by its
  clock and dead, then token B. The sweep covers two PRs. The first child prints the 401
  warning and recovers. The second child's **first** fetch carries B and prints no 401. Fails
  on the pre-change code. The probe threshold is set high so FR-2 cannot make it pass.
- **AC-2 (child that could not recover).** A child ending in `ERROR: could not fetch PR` with
  `HTTP 401` also triggers FR-1, and the failure is still counted in `SWEEP_FETCH_FAILURES`.
- **AC-3 (probe, dead).** An owned token past the threshold gets 401 from the probe:
  `gh_bot_warm_read` leaves the new token exported in the calling shell. Fails without FR-2.
- **AC-4 (probe, young).** Below the threshold, no probe call is made.
- **AC-5 (probe, unknown).** A 503 from the probe: same token, no broker call, one reason
  line, exit status 0 under `set -euo pipefail`.
- **AC-6 (not ours).** With an inherited unstamped `GH_TOKEN` or a `GITHUB_TOKEN`, neither
  FR-1 nor FR-2 replaces it, and no probe is made.
- **AC-7 (same token back).** The broker returns A again: the FR-4 line appears once per
  trigger and the sweep continues to its existing verdict.
- **AC-8 (lease).** For each of the three FR-5 callers: first read 401, broker has B, the
  operation succeeds, and for `lease_release` the `DELETE` carries B.
- **AC-9 (lease, non-401).** A 5xx on a lease read triggers no broker call.
- **AC-10 (no leak).** No new output line contains either stub token, and the probe writes
  nothing to stdout.

## Invariants (must not break)

1. **No silent gate (invariant 2).** A failed read is never turned into an empty queue or an
   absent claim. An unprovable claim read still fails closed (SPEC-044 INV-6).
2. **A caller's credential stays the caller's.** Only owned tokens are probed or replaced.
3. **Reads stay best-effort.** `gh_bot_warm_read` never aborts its caller. With no broker
   script (CI) it behaves as today.
4. **Sourcing stays offline.** No probe at source time or on the pure `--` seams.
5. **Writes still require a bot identity** (#1355). The write path is not changed.
6. **Child output is not a verdict.** It includes agent prose (the reason #3176 keys on exit
   status). The FR-1 signal may only request a re-mint. It never fails, stops or skips anything.
7. **Existing tests that count stubbed `gh` calls** must account for the probe explicitly, not
   by switching it off globally.
8. **Blast radius (invariant 3) and offline core (invariant 1).** Only this repo's dev-time
   scripts change. Nothing MinSpec ships to adopters changes.

## Out of scope

- The broker serving a dead token, and `--check` not authenticating: SPEC-235 (#2114).
- #2099 (Identity PASS while the token is dead).
- #3909 (re-dispatch blocked by an old worktree), the separate `CYCLE FAILED` in the log.
- Refreshing the token held by a child that is already running when the drain re-mints. It
  keeps its own recovery.
- A 401 on a lease **write**, such as the claim comment in `lease_acquire`. FR-2 narrows the
  window only where `gh_bot_warm_read` runs; no write retry is added here.

## Decisions needed (Clarify)

**D1. What in a child's output triggers the drain's re-mint?**

- (a) **Either string anywhere in the output, `Re-minted the read token` or `HTTP 401`, as the
  issue proposes (rec).** Also catches 401s from later calls in the child. Cost: agent prose
  that quotes either string causes a needless broker call. That call changes nothing unless
  the broker has a newer token, which is safe to adopt.
- (b) Only lines starting with `remediate-pr.sh`'s own `WARNING: fetch of PR #N failed` that
  name `HTTP 401`. Few false triggers. Cost: misses a token that dies after the child's fetch,
  and ties the drain to the exact wording.

**D2. How often is a token past the threshold probed?**

- (a) **On every `gh_bot_warm_read` call (rec).** A dead token is caught at the next call.
  Cost: one extra round trip per PR and per dispatch once the token is 10 minutes old.
- (b) At most once per 10 minutes. Fewer calls. Cost: a dead token can be handed to children
  for up to 10 minutes, so most of the symptom can recur on a fast sweep.

**D3. What happens to the issue's third fix, a retry on `lease_read_claims`?** The issue asks
for it in that function. FR-6 explains why that alone would not work, and the current log shows
every failed lease read already recovering.

- (a) **Add the retry to the three callers that lack it, through one shared helper that runs in
  the caller's shell (rec).** Closes the real gap. Cost: no 401 from these three callers was
  identified in the log, so this fixes a gap seen in code only.
- (b) Retry inside `lease_read_claims` and hand the token back through a file, as the renew
  ticker does. One place. Cost: a second token-on-disk path, and every caller must still adopt it.
- (c) Drop the third fix. Smallest change. Cost: a dead token at release can leave a claim
  comment behind until it expires, because `lease_release` returns success when its read fails.

## Follow-ups (tracked)

None.
