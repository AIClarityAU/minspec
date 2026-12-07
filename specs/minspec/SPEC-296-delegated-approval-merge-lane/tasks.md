---
id: SPEC-296
type: tasks
# tier lives on requirements.md, the single tier-carrying approvable. A tier on a sibling
# document is read by spec-gate.py as a second, unapproved spec. (SPEC-296 is T3.)
# status and phases mirror requirements.md. This file has no approval record of its own:
# only requirements.md carries one, so these two fields describe and never seal.
status: planning
product: minspec
epic: EPIC-003  # SDD Core Methodology - same epic as DR-119 (the delegated-approval merge lane record)
relates_to: ["#3379", "#3084", "#3212", "#3528", "#3949", "#4175", "DR-108", "DR-112", "DR-119"]
phases:
  specify: done
  clarify: done
  plan: in-progress
  tasks: pending
  implement: pending
---

# SPEC-296 - Tasks

The order below is the build order. The plan is [design.md](design.md); the contract is
[requirements.md](requirements.md), which no task edits.

Two build pull requests. Section 1 (the pure judge) lands first and changes no behaviour:
nothing calls the new module yet. Section 2 (the seam) wires it in and is the switch that
makes the lane live. Section 3 runs after section 2 merges.

Shared rules for every task:

- Each task is one agent run. Write the test first and see it fail on the code the task
  starts from; where a case already passes, say so and do not claim it failed first.
- Tests use throwaway git repositories and a stub `gh`. No test reads live GitHub, writes to
  a real pull request, or runs the real workflow.
- Never edit `scripts/lib/alta-approval-only.ts`, `packages/minspec/tests/alta-approval-only.test.ts`,
  `packages/minspec/tests/alta-self-merge.test.ts`, anything under `.github/`,
  `.minspec/delegations.json`, `.minspec/constitution.md`, `docs/decisions/DR-086.md` or
  `docs/decisions/DR-112.md` (invariants 1 and 2, AC-2, AC-3).
- No `|| true`, no swallowed `catch` on a read the lane decides on (constitution invariant 2).
  An unreadable fact is an error outcome, never a decline. Run `npm run check:swallowed-gate`.
- Never `--admin`, auto-merge or force in any code path; every merge carries `sha=<judged head>`.
- `scripts/**` is machinery, so its review and merge gates apply (bot-merge record DR-112
  section 3 path only).
- Before calling a task done: its named tests with `npx vitest run <files>`, then the whole
  `alta-self-merge.test.ts` and `alta-approval-only.test.ts` unmodified, `npm run validate`,
  `npm run lint`, and `npx tsc --noEmit` on each touched test file (tests sit outside every
  tsconfig include).

Test files named without a path are in `packages/minspec/tests/`.

## 1 - The pure judge (first build pull request; no behaviour change)

- [x] **1.1 Facts types and the guard table skeleton** (FR-1; AC-1).
  *Files:* `scripts/lib/delegated-approval-lane.ts`, `delegated-approval-lane.test.ts`.
  *Prerequisites:* none. *Test:* `LANE_GUARDS` ids and order equal the design's table
  (`repo`, `item-1` to `item-11`) with their phases; `judgeLane` returns `refused` with
  `error: true` and never throws when a guard throws; an input missing any fact is an error
  refusal. Facts carry `authorType` as `string | undefined`.
- [x] **1.2 Object guards: items 4, 5 and 6** (FR-5; AC-1).
  *Files:* as 1.1. *Prerequisites:* 1.1. *Test:* one fixture per refusal, each asserting its
  guard id: a third path; a record path that does not match the spec; a non-regular mode; spec
  added rather than modified; a body byte changed outside `status:`/`phases:`; base status
  `planning`; head status `specifying`; record hash equal to the head's but not the base tip's
  (the #3088 class); a body `**Status:**` rewrite (the #3362 class). A behind head is judged on
  its change from the merge base. Mutant: the table without the guard passes each fixture.
- [x] **1.3 Record, delegation and approvable: items 7 and 8** (FR-6; AC-1).
  *Files:* as 1.1. *Prerequisites:* 1.2. *Test:* unknown key; `approvedBy` or `actor` not the
  bot; `basis` not `delegation:<id>`; `act` not `spec-approval`; tier mismatch; a record with no
  actor fields (classifies `founder-legacy`, must refuse); `checkApprovalActor` failure against
  the base's delegations file; Clarify open on the base (the #3087/#3091 class);
  `specNotApprovable` refusing (injected predicate, asserted called with the judged base sha).
  Mutants as 1.2.
- [x] **1.4 Author, commits, labels: items 2 and 3, and `repo`** (FR-2, FR-3, FR-4; AC-1).
  *Files:* as 1.1. *Prerequisites:* 1.1. *Test:* type `User` with the bot login; type `Bot` with
  another login; draft; fork head; non-default base; a non-merge commit by another login;
  listing length short of `commits`; a merge commit whose own change touches the spec; each of
  `ai-review:changes`, `ai-review:blocked`, `needs-human-review` (D2 a), `hold:human` (the #3085
  class); no `ai-review:pass`; a hand-off comment; repo `AIClarityAU/memory-fabric`; any other
  repo. The branch name is varied in one fixture to show it is never read. Mutants as 1.2.
- [x] **1.5 Verdict re-read: item 9** (FR-6; AC-1).
  *Files:* as 1.1. *Prerequisites:* 1.3. *Test:* content PR unknown; not merged;
  `judgeHeadReviewPass` refusing; returned URL not the record's `verdictBy`; spec hash at the
  content PR's head not the record's. The reviewer is resolved from `REPOSITORY_REVIEWER_ENV`
  with environment overrides, as the drain's entry points do (#4175). Mutants as 1.2.
- [x] **1.6 `judgeChecks`: item 10 and the D1 ceiling** (FR-10; D1; AC-1).
  *Files:* as 1.1. *Prerequisites:* 1.1. *Test:* all green; a required check absent; a required
  check from the wrong App; a non-required check `failure` (the #3357 class); `neutral` and
  `skipped` pass; a `pending` status; zero checks refuses; pending with the head 44 minutes old
  is `pending`, 46 minutes old is `stale` (skipped by name). Mutant: removing the item-10 guard
  lets a red head through.
- [x] **1.7 Run-level guards: item 1 and the merge pin, item 11** (FR-2, FR-10; AC-1, AC-10).
  *Files:* as 1.1. *Prerequisites:* 1.1. *Test:* DR-119 `accepted` passes; `deprecated` is
  `lane: off`, not an error; unreadable frontmatter is an error; re-read base differs from the
  judged base refuses; `laneMergeArgs` always carries `sha=<judged head>`, `merge_method=squash`,
  the title with `(#n)` and the `Delegated-Approval-Lane:` trailer, and never an admin or
  auto-merge field. Mutants of both go red.
- [x] **1.8 Tripwire count** (FR-12, FR-13; AC-9).
  *Files:* `scripts/lib/delegated-approval-lane.ts`, `delegated-approval-lane-tripwire.test.ts`.
  *Prerequisites:* 1.1. *Test:* every AC-9 case on a real git history built in the test: a
  delegated and a founder re-approval over a lane record count 0; a layout move counts 0; a
  deletion counts 1; a revert that also deletes counts 1; a founder-merged record (no trailer)
  deleted counts 0; two distinct undone are tripped; one is not; two older than 30 days are not;
  a shallow clone is an error. Plus: a spec removed with its record counts 1; a spec edited
  later without its record counts 0.
- [x] **1.9 `verifySquash` and `classifyUpdateResponse`** (FR-9, FR-11; AC-6, AC-8).
  *Files:* `scripts/lib/delegated-approval-lane.ts`, `delegated-approval-lane.test.ts`.
  *Prerequisites:* 1.1. *Test:* wrong first parent and a third path both fail `verifySquash`;
  `UPDATE_REFUSED_ALLOWLIST` is empty, so every 403/422 classifies `unrecognised` (red); a
  synthetic allowlist entry (test-only argument) classifies `refused-permission`; 401, 5xx and a
  rate-limit 403 are red; a conflict body is `conflict`.
- [x] **1.10 FR-15 class fixtures as one table** (FR-15).
  *Files:* `delegated-approval-lane.test.ts`. *Prerequisites:* 1.2 to 1.6. *Test:* the 16
  eligible shape is `eligible`; #3357, #3362, #3085, #3087, #3089, #3091, #3088 and #3090 each
  refuse with the reason DR-119's Context table gives. Every guard id in `LANE_GUARDS` is hit by
  at least one fixture (a coverage assertion, so a new guard with no fixture fails).

Open section 1 as one pull request. It is dormant: grep shows no caller of the new module.

## 2 - The seam (second build pull request; makes the lane live)

- [x] **2.1 `authorType` and author dispatch** (FR-3, FR-7; AC-3, AC-4).
  *Files:* `scripts/alta-self-merge.ts`, `delegated-approval-lane-queue.test.ts`.
  *Prerequisites:* section 1 merged. *Test:* `readPrFacts` reads `user.type` when it is a string
  and leaves it `undefined` otherwise; a `Bot`/`minspec-sdd[bot]` pull request reaches the lane;
  a founder pull request and the existing fixture (bot login, no type) reach the old judge with
  identical inputs. `alta-self-merge.test.ts` passes unmodified.
- [x] **2.2 Run-level context and the fifth `main` parameter** (FR-2, FR-13; AC-4, AC-10).
  *Files:* as 2.1. *Prerequisites:* 2.1. *Test:* `main(..., { lane: false })` makes exactly
  today's calls (call-log equality with a run of the same fixture before the change); with the
  lane on: DR-119 `deprecated` merges nothing and exits 0 naming why; unreadable exits 1; tripped
  (share 14%, or two undone) exits 1 and still merges an eligible founder pull request; a founder
  outcome is identical with the lane on, off and tripped.
- [x] **2.3 Queue: list, one fetch, object screen, in flight, update** (FR-8, FR-14; D1; AC-5,
  AC-11). *Files:* as 2.1. *Prerequisites:* 2.2. *Test:* every AC-5 case; a non-approval bot pull
  request is dropped by the object screen with no API call; the fetch is one `git` invocation for
  all survivors; call counts: no candidate makes at most 4 calls beyond the lane-off run, one
  judged candidate at most 40 (AC-11), with today's 2-page list.
- [x] **2.4 Merge, verify, audit, and the merge race** (FR-10, FR-11, FR-12; R1; AC-7, AC-8).
  *Files:* as 2.1. *Prerequisites:* 2.3. *Test:* the merge call carries `sha=` the judged head
  and the trailer; a moved base after judging makes no merge call; a squash with the wrong parent
  or a third path is red and comments naming both shas; a failed audit comment is red; a non-2xx
  merge whose re-read shows this lane's trailer and head is `already-merged`, green, no comment;
  any other non-2xx merge is red.
- [x] **2.5 Update, refusal, close and pinned delete, and the update race** (FR-9; R1; AC-6, AC-7).
  *Files:* as 2.1. *Prerequisites:* 2.3. *Test:* `update-branch` carries `expected_head_sha`; an
  allowlisted refusal (test-injected list) comments, closes, deletes the branch only when the ref
  still points at the judged head, and takes the next candidate; a ref that moved deletes nothing
  and is red; 401, 5xx, rate-limit 403 and an unknown body close nothing and are red; a non-2xx
  whose re-read shows a new head containing the base is `updated-elsewhere`, green; a conflict is
  skipped by name. Then the AC-7 sweep: a parametrised test fails each lane read and write in turn
  and asserts a non-zero exit and no write after the failure point.
- [x] **2.6 Entry point, `--queue` and rehearsal** (FR-16; E1; AC-12).
  *Files:* `scripts/alta-self-merge.ts`, `delegated-approval-lane-entry.test.ts`.
  *Prerequisites:* 2.5. *Test:* run `scripts/alta-self-merge.ts` as a subprocess with a stub `gh`
  executable first on `PATH` that logs its arguments, in a fixture repository as cwd: the
  pull-request list call appears in the log (a dropped `{ lane: true }` fails this). `--queue`
  with no `--merge` against a stub that exits non-zero on any non-GET request: exit 0, `would-*`
  lines printed, zero writes. `main(['--repo', R])` still exits 2.
- [x] **2.7 Live rehearsal report** (FR-16; AC-12).
  *Files:* none committed. *Prerequisites:* 2.6. *Run:* `npx tsx scripts/alta-self-merge.ts
  --repo AIClarityAU/minspec --queue` with the App token, from a checkout at the build's base.
  Paste the outcome lines and the core-call count (rate-limit `remaining` before and after) into
  the build pull request's body, with every difference from the spec's measured table (33 pull
  requests, 2026-11-02) explained by name.
  *Evidence (run 2026-12-06T23:59:58Z to 2026-12-07T00:00:22Z, App token, branch base 23ffb70a,
  live base read 1bef0bd6; full report in the build pull request #4332 body):* a `gh` shim that
  refused any `-X` call logged **21 core calls, 0 writes**, exit 0; core rate limit `remaining`
  4955 before, 4934 after. Outcome lines: lane `on`, repeat-fix share 0.030; #4262 skipped at
  item 4 (diff has 4 entries, not the record and its spec); #4032 skipped at item 9 (content pull
  request #4024 reviewed by the builder App, not the trusted reviewer identity); #4285 (SPEC-475)
  `would-update`, run stopped at its first actionable candidate (FR-14). Against the 2026-11-02
  table: only #3085 and #3089 are still open, both dropped at the list screen (`hold:human`,
  #3089 also `ai-review:changes`), matching the table; every other table entry has closed. Every
  candidate was behind `main`, so no merge was rehearsed live; the merge path is covered by the
  2.4 fixtures.

Open section 2 as one pull request, after section 1 merges.

## 3 - After the lane is live

- [ ] **3.1 Confirm the first lane merge** (FR-11, FR-12). *Prerequisites:* section 2 merged.
  Find the first `main` commit with a `Delegated-Approval-Lane:` trailer; confirm its audit
  comment, its two paths, and that the next candidate was updated in the same run (run summary).
  Report on #3379; if none happened within 24 hours, read the run summaries and say why.
- [ ] **3.2 Close the loop on #3379 and #3528**. *Prerequisites:* 3.1. Comment the evidence on
  #3379 and close it; tell #3528 (`pr-drive` leaves `dlg-approve/*` to the lane) the lane is live.
- [ ] **3.3 Re-measure the read cost one week after 3.1** (FR-14). Core calls the lane spends per
  hour (rehearsal count times run rate, or the App's rate-limit samples). If the in-flight re-read
  is above 10% of the App's hourly 5000, file an issue for a per-head cache keyed on the head sha.

## Requirement coverage

| Requirement | Tasks |
|---|---|
| FR-1 | 1.1 |
| FR-2 | 1.4, 1.7, 2.2 |
| FR-3 | 1.4, 2.1 |
| FR-4 | 1.4 |
| FR-5 | 1.2 |
| FR-6 | 1.3, 1.5 |
| FR-7 | 2.1 |
| FR-8 | 2.3 |
| FR-9 | 1.9, 2.5 |
| FR-10 | 1.6, 1.7, 2.4 |
| FR-11 | 1.9, 2.4, 3.1 |
| FR-12 | 1.7, 1.8, 3.1 |
| FR-13 | 1.8, 2.2 |
| FR-14 | 2.3, 3.3 |
| FR-15 | 1.10 |
| FR-16 | 2.6, 2.7 |
| AC-1 | 1.1 to 1.7 |
| AC-2 | every task (shared rules); checked on both build pull requests |
| AC-3 | 2.1, shared rules |
| AC-4 | 2.1, 2.2 |
| AC-5 | 2.3 |
| AC-6 | 1.9, 2.5 |
| AC-7 | 2.4, 2.5 |
| AC-8 | 1.9, 2.4 |
| AC-9 | 1.8 |
| AC-10 | 1.7, 2.2 |
| AC-11 | 2.3 |
| AC-12 | 2.6, 2.7 |
| D1 (a) | 1.6, 2.3 |
| D2 (a) | 1.4 |
