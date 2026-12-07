---
id: SPEC-494
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-002  # Signpost Integrity - an open issue whose work has merged is a false "still to do"
aspects: [issue-lifecycle, merge, outflow, gate, dry-run, fail-closed, no-silent-gate, ci]
relates_to: ["#847", "#783", "#1322", "#1628", "#2228", "#3348", "#1305", "#1595", "SPEC-312", "SPEC-421", "SPEC-484", "DR-003", "DR-086"]
implements: none
implements_reason: >-
  Specify phase only. Which files this spec owns is decided at Plan, after the Clarify
  answers. Expected surface: one pure judge under `scripts/lib/`, one runner under
  `scripts/`, one workflow under `.github/workflows/`, and tests.
phases:
  specify: in-progress
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# SPEC-494: When a pull request merges, the issues it declared finished get closed, and a pull request must declare which those are

> **This is a SPECIFICATION ONLY.** Written for issue
> [#847](https://github.com/AIClarityAU/minspec/issues/847) (Action 2 of #783, the
> inflow-versus-outflow issue). Nothing is built until a human reads it, answers
> [Decisions needed (Clarify)](#decisions-needed-clarify), and approves it.
> No new DR: every choice here can be undone in under a day (a reopen, or deleting a workflow).

## In plain terms

Issues stay open after their work has merged. #847 asks for a machine step that closes them
at merge time. It also asks that this step treat a commit subject like `fix(#12):` as proof
that issue 12 is finished. **This spec recommends against that last part** (DQ-1): the subject
says which issue the work belongs to, not that the issue is finished. Instead, each pull
request states, per issue, "this closes it" or "this only refers to it", a check refuses a
pull request that states neither, and the merge step closes only what was declared.

## What already exists (read on this base, `5573b44c`, offline)

The issue's "no issue-close automation exists" was true when written (2026-07-16). It is not
true now. Two partial mechanisms exist:

- **The dispatcher writes `Closes #N` itself** on build pull requests and `Refs #N` on
  spec-only ones (`scripts/dispatch-issue.sh`, the `#1322` trailer block and
  `specify_pr_body`). It then reads GitHub's `closingIssuesReferences` back, and withholds
  auto-merge if the link is missing (`#2228` block).
- **The drain has a reconciler**, `reconcile_done_issues` (`scripts/drain-inbox.sh`). It
  closes an open `agent-done` issue when `agent/issue-N` has a merged pull request, skips
  spec-only diffs, and never re-closes a reopened issue (`#1628`).

What neither covers:

| Case | Why it stays open |
|---|---|
| Pull request not made by the dispatcher (interactive session, hand-made) | Nothing writes or requires a closing keyword. |
| Issue without the `agent-done` label | The reconciler selects on that label only. |
| Branch not named `agent/issue-N` | The reconciler joins on the branch name only. |
| Drain not running | The reconciler runs only inside a drain cycle. |
| Superseded or duplicate issue | No mechanism reads such a statement. |

No file under `.github/workflows/` closes an issue when a pull request merges.

## Measured evidence about the subject convention

On `git log --first-parent` at this base:

- 579 subjects start `feat(#N)` or `fix(#N)`, naming 515 distinct issues.
- **42 of those issues have more than one such commit on `main`.** For each, closing on the
  first merge could have closed an issue with work still to come. Not checked: how many of
  the 42 were really unfinished at the first merge.
- Spec pull requests and part-deliveries also name their issue. `#3348` records the cost of
  closing on a spec merge: 120 issues closed with their build never started.
- Not measured: how many issues are open today with merged work (no network on this
  dispatch). The "32 down to 4" figures in #847 are from 2026-07-16. FR-9 measures it.

## Terms

- **Closing declaration:** `Closes`, `Fixes` or `Resolves` followed by `#N`, in the pull
  request body. Same grammar as `CLOSING_KEYWORD_ERE` in `scripts/dispatch-issue.sh`.
- **Reference declaration:** `Refs #N` in the body. Means "related, stays open".
- **Subject issue:** the `N` in a pull request title or commit subject of the form
  `type(#N...):`, for any type.
- **Not-planned declaration:** a body line `Supersedes #N: <reason>` or
  `Closes duplicate #N of #M` (exact shapes settled by DQ-3).

## Functional requirements

Written for the recommended answers. DQ-1 option (b) replaces FR-1 and FR-3.

### Declaring (before merge)

- **FR-1 Every subject issue is declared.** A check on pull requests to `main` fails when a
  subject issue has neither a closing nor a reference declaration, or has both. The message
  names the issue and gives both lines ready to paste. A pull request with no subject issue
  passes. A pull request body that cannot be read fails the check.
- **FR-2 Spec-only pull requests may not close their subject issue.** "Spec-only" is the
  dispatcher's existing definition (`--specify-scope-stray`), asked, not copied.

- **FR-2a GitHub's own closing is covered before merge.** GitHub can close a linked issue
  itself at merge, from the body or a commit message, and FR-6 and FR-8 cannot stop that
  afterwards. So the pre-merge check also fails when a closing keyword in the body **or in a
  commit message** would exceed the FR-8 limit, names a `hold:*` issue, or names an issue the
  body declares as `Refs`.

### Closing (after merge)

- **FR-3 Close only what was declared.** After a pull request merges into `main`, each open
  issue with a closing declaration is closed as completed. A subject issue, branch name,
  bare `#N` or `Refs #N` never closes anything.
- **FR-4 One comment per closure**, naming the pull request, the merge commit SHA, the exact
  declaration line that caused it, and that reopening is respected. An issue GitHub already
  closed natively is left alone: no second comment, and not an error.
- **FR-5 Not-planned states.** A not-planned declaration closes the issue as not planned (or
  duplicate) with the stated reason quoted. A declaration with no reason, or a duplicate
  naming no surviving issue, closes nothing and is reported.
- **FR-6 Never close** when: the pull request did not merge, or merged into a branch other
  than `main`; the target is a pull request, is in another repository, or is already closed;
  the issue was reopened after this pull request merged, or after an earlier automated close
  that cited it (`#1628` rule); the pull request author is not trusted (the author filter
  SPEC-484 uses); the issue carries a `hold:*` label. Each refusal is reported with its reason.
- **FR-7 Declarations only.** Text inside code spans, code fences, quoted (`>`) lines and
  HTML comments is not a declaration. Both FR-1 and FR-3 use this one parser.
- **FR-8 Mass-close limit.** One pull request may close at most a fixed number of issues
  (DQ-4). Above it, nothing is closed and the run fails visibly, listing what it would close.
- **FR-9 Dry run.** A dry-run mode prints, per issue, close or skip with the reason, and
  writes nothing. It can run over past merged pull requests. Its first run over open issues
  is a measurement; closing that backlog is a separate, human-started run.
- **FR-10 Labels.** A closed issue loses the pipeline lane labels (`agent-ready`,
  `agent-ready-specify`, `agent-running`, `agent-done`, `awaiting-spec-signoff`). A failed
  label edit is reported (`#1305`: a stale `agent-ready` gets an issue rebuilt).

### Not failing silently

- **FR-11 Second witness.** A merge event alone is not enough. A catch-up pass on an
  independent trigger (DQ-2) judges recently merged pull requests with the same judge and
  closes what the event run missed. Reason: I believe, **unverified**, that GitHub starts no
  workflow for a merge performed with `GITHUB_TOKEN`, and `docs-lane.yml` arms auto-merge
  with that token (`gh pr merge --auto`). Plan confirms this first.
- **FR-12 Visible failure** (constitution invariant 2). Any failed read, close, comment or
  label edit makes the run fail and names the issue and pull request. No `|| true`. An
  unreadable list, timeline or body means "do not close", never "nothing to close".
- **FR-13 Safe to repeat.** Running the judge twice on one pull request changes nothing the
  second time, including after a partial failure.
- **FR-14 One judge.** The closing decision is a pure function (inputs in, close or skip
  with reason out), with no model call. The event run, catch-up pass and dry run share it.
- **FR-15 Existing reconciler.** At Plan, `reconcile_done_issues` either calls the same
  judge or is narrowed to its other job (stripping a false `agent-done`). It must not keep
  a looser closing rule: today it closes on branch name plus merge alone, which FR-3 forbids
  (DQ-5).

## Acceptance criteria

Fixtures only, no live GitHub. AC-1 is the regression test, written first.

- **AC-1** Merged pull request titled `fix(#12): part one` with `Refs #12`: issue 12 stays
  open (FR-3).
- **AC-2** Same title, body `Closes #12`: closed once, with the FR-4 comment.
- **AC-3** Subject issue with no declaration, with both, and with a body that cannot be
  read: the check fails each time (FR-1).
- **AC-4** Spec-only diff with `Closes #12`: the check fails (FR-2).
- **AC-5** `Closes #12` only inside a code fence, quote or HTML comment: nothing closes (FR-7).
- **AC-6** One fixture per FR-6 condition: no close call, reason reported.
- **AC-7** Closing declarations above the limit: zero close calls, run fails (FR-8).
- **AC-8** Dry run over a mixed fixture: correct report, zero write calls (FR-9).
- **AC-9** Superseded with reason closes as not planned; without reason closes nothing (FR-5).
- **AC-10** The close succeeds and the label edit fails: run fails and names it; a second run
  finishes the labels without a second comment (FR-10, FR-12, FR-13).
- **AC-11** A merged pull request that produced no event run is closed by the catch-up
  pass (FR-11).
- **AC-12** Timeline read errors: no close, run fails (FR-12).
- **AC-13** Body says `Refs #12`, a commit message says `fix #12`: the pre-merge check
  fails (FR-2a). Same for closing keywords over the limit or naming a held issue.

## Invariants this must not break

- **Offline core** (constitution invariant 1): this is dev-time repository tooling. Nothing
  in the extension gains a network call.
- **No silent gate** (invariant 2): FR-11 and FR-12.
- **Blast radius** (invariant 3): this repository only. Nothing is added to what MinSpec
  scaffolds into adopters.
- A spec merge never closes its build issue (`#3348`).
- A human reopen is never overridden (`#1628`).
- The step never checks out or runs pull request code with a write token; title and body are
  untrusted input, passed as data and never interpolated into a shell command.
- Workflow files are founder-pushed (DR-097, DR-103): implementation hands that push over.

## Decisions needed (Clarify)

**DQ-1. What is enough evidence to close an issue?**
- (a) **Only an explicit declaration, and a check that forces every subject issue to be
  declared (FR-1, FR-3)** **(rec)**. Cost: departs from #847 as worded; every pull request
  that names an issue needs one extra line, and open pull requests will fail until edited.
  A wrong `Refs` still leaves an issue open.
- (b) Close on closing keywords **and** on `feat(#N)` / `fix(#N)` subjects, as #847 asks,
  with `Refs #N` as the opt-out. Cost: forgetting the opt-out closes unfinished work, and a
  closed issue is not looked at again. The 42 multi-commit issues are the exposure.
- (c) Closing keywords only, no check. Cost: smallest build, but leaves the cause in place:
  a pull request can still merge having said nothing.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**DQ-2. Where does it run, and does the check block merges?**
- (a) **A workflow on merge, catch-up on a daily schedule in the same repository, and the
  FR-1 check made required** **(rec)**. Cost: you must push the workflow files and add the
  check to `main`'s ruleset by hand; a broken check blocks every pull request; both
  witnesses depend on GitHub Actions.
- (b) Same, check advisory. Cost: it reports and does not stop anything, so it will drift.
- (c) Catch-up in the drain instead of on a schedule. Cost: no catch-up while the drain is
  stopped; gains a trigger independent of Actions.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**DQ-3. How are superseded and duplicate issues declared?**
- (a) **Body lines in the superseding pull request, as in Terms (FR-5)** **(rec)**. Cost: a
  duplicate with no pull request behind it is not covered and stays a manual close.
- (b) A label plus a reason comment on the issue, swept by the catch-up pass. Cost: a second
  parser and trigger, and anyone who can label can cause a close.
- (c) Leave them out of this spec and file an issue. Cost: part of #847 stays unmet.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**DQ-4. Mass-close limit per pull request?**
- (a) **5** **(rec)**. Cost: a large legitimate clean-up pull request fails and must be
  closed by hand. The number is a judgement, not measured.
- (b) 1. Cost: bundled fixes hit it.
- (c) No limit. Cost: #847 asks for protection against a mis-parse mass-closing.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

**DQ-5. What happens to the drain reconciler's branch-name closing?**
- (a) **Remove its close arm once the catch-up pass ships; keep its stripping of a false
  `agent-done`** **(rec)**. Cost: an old merged pull request with no declaration is no longer
  closed automatically; it shows in the FR-9 report instead.
- (b) Keep it as a fallback. Cost: it closes on weaker evidence than FR-3, so two rules
  disagree.

**Recorded selection:** (a) - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.

## Out of scope

- A dispatch that ends with no commit, so has no pull request: SPEC-421.
- Refusing to dispatch an already-fixed issue: SPEC-484.
- Auditing bot merges: SPEC-312.
- Closing by model judgement (finding duplicates, deciding scope is covered).
- The rest of #783 (inflow, triage).
