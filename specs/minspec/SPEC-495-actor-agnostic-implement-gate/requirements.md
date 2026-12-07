---
id: SPEC-495
type: requirements
# 🔒 Once approved, hash-locked: approved bytes recorded in .minspec/approvals/. ANY edit voids approval (hash → stale) — re-run "MinSpec: Approve Spec". DR-012.
status: specifying
tier: T4
product: minspec
epic: EPIC-002  # Signpost Integrity — approval validity (same epic as SPEC-041, whose records this gate reads)
aspects: [approval, spec-gate, ci, enforcement, tier-0, offline, no-silent-gate, blast-radius, never-wrong]
depends_on: [DR-062, SPEC-314, SPEC-041, SPEC-038]  # DR-062 §3 is the decision; SPEC-314 supplies the shared predicate and the commit-time half; SPEC-041 the upstream-stale input; SPEC-038 the ownership convention
relates_to: [SPEC-022, SPEC-069, SPEC-143, SPEC-251, SPEC-290, DR-012, DR-031, DR-034, DR-047, DR-066, DR-081, DR-108, "#861", "#460", "#426", "#517", "#643", "#37", "#1543"]
# Ownership (SPEC-038) is deliberately NOT declared yet. Which files this spec creates
# depends on Clarify D1 (how the CI tier calls the shared predicate) and D3 (own workflow vs
# a job in an existing one). Declare implements:/affects: in Plan, once those are answered
# and BEFORE approval mints a hash — adding them afterwards voids it.
phases:
  specify: done
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# SPEC-495: CI refuses a pull request that touches code owned by an unapproved approvable

Triggered by: [#861](https://github.com/AIClarityAU/minspec/issues/861).
Design rationale: [DR-062](../../../docs/decisions/DR-062.md) §3 (`accepted`) — "no
implementing an unapproved approvable" moves to an actor-agnostic commit-time / CI gate.
No new decision record: DR-062 §3 already makes the choice, and a CI check is removable in
well under a day. The open *how* choices are under **Decisions needed (Clarify)**.

> **Renumbered from SPEC-197.** An earlier draft of this spec (pull request #2789) used
> SPEC-197, which pull requests #2787 and #2788 also claim. SPEC-495 is the id reserved
> for this dispatch. No other artifact referred to this spec as SPEC-197.

## In plain terms

Today the rule "do not write code for a spec nobody approved" is enforced in two places,
both on the developer's machine: the Claude Code edit hook (live), and — once SPEC-314
lands — the pre-commit hook. Both can be skipped: a human in an editor never meets the
edit hook, and `git commit --no-verify` skips the pre-commit hook. Nothing on the server
side checks it at all, and neither check knows about decision records (DRs) or epics.

This spec adds the server-side check. On every pull request, CI looks at the files the
pull request changes. If any of them is code owned by a spec (later also a DR or epic)
that is in implementation without a current approval, the check fails and says which file,
which approvable, and why. Pull requests that touch no such file are unaffected.

## Scope after SPEC-314 (what this spec is, and is not)

SPEC-314 (`specs/minspec/SPEC-314-precommit-owned-set-gate/requirements.md`, `status:
planning` on main) was written after the first draft of this spec. It takes the
commit-time, specs-only slice of DR-062 §3, and its Context table and OQ-3 (a) say the
rest "stays with #861". This spec therefore covers exactly that remainder:

| DR-062 §3 part | Where |
|---|---|
| Edit-time check, specs (agent tool calls) | live today — `scripts/hooks/spec-gate.py` |
| Commit-time check, specs | SPEC-314 |
| **CI / pull-request check — the independent second witness** | **this spec, Slice 1** |
| **`upstream-stale` as a blocking verdict** | **this spec, Slice 2** (spec-gate gains it; SPEC-314 and this check inherit it) |
| **DRs and epics as approvables** | **this spec, Slice 3** |
| Code no approvable declares (greenfield) | not closed by anyone; #460 / SPEC-038 narrows it |

The first draft of this spec also proposed its own pre-commit stage and a new TypeScript
verdict engine. Both are dropped: SPEC-314 owns the pre-commit stage, and SPEC-314 OQ-3
(a) records the cost "the CI half must later reuse this spec's predicate rather than build
a third". FR-3 below holds this spec to that.

## Context (verified 2026-12-04 against `origin/main` at `5573b44c`)

This branch's own base is older (`5f792386`); every fact below was read from `origin/main`.

- **The edit-time gate.** `scripts/hooks/spec-gate.py` is a Claude Code `PreToolUse` hook.
  It blocks an Edit/Write only when the file is in the owned set of a T3/T4 (full-ceremony)
  spec whose phases put it in implementation and whose approval verdict is not `approved`
  (module docstring, lines 1-75). The pieces this spec must reuse, not copy:
  `phase_intent_status` (:223), `_SRC_EXT_RE` (:315), `_blocker_reason` (:322),
  `declared_impl_files` (:328), `owned_file_set` (:399), `select_verdict` (:416),
  `owned_match` (:462), and the tier test `tier not in ("T3", "T4")` (:549).
- **What the gate decides.** Owned set = structured `implements:`/`affects:` paths with no
  existence filter (so creating a declared file is gated) plus backtick paths in the spec's
  `tasks.md` only if the file exists; every token must contain `/`, end in a source
  extension, and not be absolute, parent-escaping or under an infra prefix. Approval
  verdict = canonical hash of the doc vs its committed sidecar under
  `.minspec/approvals/<path>.json` (DR-034); a `migrated: true` record passes with a
  warning. A spec's own docs and `.minspec/` are never owned (deadlock exclusion).
- **The commit-time half is specified, not built.** SPEC-314 declares
  `implements: [scripts/hooks/spec-commit-gate.py, …]`; that file is not on main. Its FR-3
  requires spec-gate.py's functions to be refactored so they "can run over a given root
  and approval-record source" — the same refactor this spec needs for a CI checkout
  (FR-3 here).
- **DRs already have approval records; epics do not.** Main carries 20 sidecars under
  `.minspec/approvals/docs/decisions/` (for example `DR-113.md.json`, written by the
  delegated-approval path, `basis: "delegation:DLG-001"`). No sidecar exists for any file
  under `docs/epics/`. No DR and no epic declares `implements:` or `affects:` (`git grep`
  over `docs/decisions` and `docs/epics` finds none). So for DRs the record exists but
  there is no owned set to gate; for epics neither exists.
- **`upstream-stale` is specified, not built.** SPEC-041 is `status: implementing`, but
  `upstreamDeps` and `upstream-stale` have no hits under `packages/*/src` or `scripts/`.
- **Record authenticity is a separate, TypeScript predicate.** `scripts/approval-integrity.ts`
  judges each record with an allowlist plus `checkApprover`
  (`packages/minspec/src/lib/approval.ts:420`), and accepts a `minspec-sdd[bot]` record only
  when a live delegation covers it, judged against witnesses read from the merge base
  (`approval-integrity.ts:219-234`, `:327-350`; the shared predicate is
  `checkApprovalActor` in `scripts/lib/approval-actor.ts`). It is not wired into any
  workflow on main (`git grep approval-integrity` over `.github/` finds nothing); SPEC-069
  (`status: planning`) is the spec that wires it.
- **No CI job reads spec ownership today.** Main's workflows are `ci.yml`,
  `minspec-validate.yml`, `ai-review.yml`, `ready-to-merge.yml` and others; none invokes
  `spec-gate.py` (`git grep spec-gate` over `.github/` finds nothing). `ci.yml` already
  triggers on `push`, `pull_request` and `merge_group`, and its `paths` job checks out with
  `fetch-depth: 0` to diff base against head.
- **The spec gate is not shipped to adopters.** It lives in `scripts/hooks/`, not in the
  extension, and productizing it is #37. SPEC-314 FR-16 keeps its block out of the adopter
  template for the same reason (constitution invariant 3).

**Core gap (one sentence):** the rule "no implementation code for an unapproved
approvable" is enforced only on the developer's machine, by checks any actor can skip, and
only for specs — so nothing stops such code from merging, and DRs and epics are not
covered at all.

## Terms

- **Approvable**: a spec doc, a DR, or an epic — anything with a hash-locked approval
  record under `.minspec/approvals/`.
- **Eligible approvable**: one the shared predicate puts in the blocking range (for specs
  today: T3/T4 and phase intent `implementing`/`done`; for DRs and epics: Clarify D6).
- **Owned set**: as spec-gate.py computes it (above).
- **Head view / base view**: the repository content at the pull request's head commit (or
  merge-group commit) and at the merge base with the target branch.
- **Changed path**: every path in `git diff --name-only --no-renames <merge-base> <head>`
  — additions, modifications, deletions, and both sides of a rename.

## Functional Requirements

### A. Trigger and scope

- **FR-1 (diff-scoped).** The check evaluates only changed paths. A path the pull request
  does not change is never evaluated, so an unapproved approvable never blocks unrelated
  work (#426, DR-047 §3).
- **FR-2 (events).** The check runs on `pull_request` and `merge_group`. On `push` to the
  default branch it either evaluates the pushed range (`before..after`) or prints that it
  did not evaluate and why. It never reports success it did not earn.

### B. The decision — one predicate

- **FR-3 (no third copy).** Eligibility, owned sets, verdicts and verdict selection come
  from spec-gate.py's own functions, run over a given tree and approval-record source (the
  refactor SPEC-314 FR-3 calls for). Not a shell copy, not a TypeScript port. A test pins
  it: changing spec-gate.py's tier list, phase rule or extension filter changes this
  check's verdict the same way, with no edit to this check's code. How CI calls it is
  Clarify D1.
- **FR-4 (verdict from the head view).** Each eligible approvable's verdict is computed from
  the head view: its documents' canonical hash vs its sidecar as it stands at head. So a
  pull request that approves a spec *and* touches its code passes (subject to FR-8); one
  that edits an approved spec (voiding the approval) *and* touches its code fails with
  `stale`. `approved` passes; `unapproved` and `stale` fail; `migrated: true` passes with
  a visible warning naming the approvable.
- **FR-5 (ownership across the pull request).** An approvable's owned set is the union of
  its owned set in the base view and in the head view — the rule SPEC-314 FR-5 applies to
  a commit. A pull request cannot drop a path from an unapproved spec's `implements:` and
  change that path in the same pull request. The `tasks.md` existence filter is judged in
  the view the token came from.
- **FR-6 (overlapping owners).** A changed path owned by more than one eligible approvable
  fails if any owner's verdict fails. Within one spec's own documents, spec-gate.py's
  existing strongest-doc selection (`select_verdict`) is kept unchanged.
- **FR-7 (never blocked).** An approvable's own documents, everything under `.minspec/`,
  and approval records are never in any owned set, so changing them never fails this
  check (INV-6).

### C. Record authenticity

- **FR-8 (a sidecar in the diff must be genuine).** A sidecar that the pull request itself
  adds or changes counts as an approval only if it passes the same authenticity predicate
  `approval-integrity.ts` applies (`checkApprovalActor`: permitted human approver, or a
  `minspec-sdd[bot]` record covered by a live delegation judged against merge-base
  witnesses). A sidecar unchanged since the base view is trusted as already merged;
  judging it again is SPEC-069's job on the pull request that introduced it. Without
  FR-8, an agent could add a self-written sidecar and the code it unlocks in one pull
  request and pass. The cross-language call is part of Clarify D1.
- **FR-9 (honest residual).** The output states that a sidecar's approver field is a
  claim checked against an allowlist, not a cryptographic proof. If the approval witness
  tracked in #517 — a mark an agent cannot produce — lands, this check verifies it too.
  (The first draft attributed that witness to a spec number that exists neither on main
  nor on any local remote ref, so the reference is to the issue only.)

### D. Output and failure modes

- **FR-10 (actionable refusal).** A failure lists every refused path, and for each the
  owning approvable's id and verdict, using spec-gate.py's `_blocker_reason` wording
  (`not approved` / `approval stale - spec edited since approval`, and
  `upstream-stale — <ref> changed` once Slice 2 ships). It names the remedy: approve the
  approvable with **MinSpec: Approve Spec for Implementation** (or **MinSpec: Accept Decision**
  for a DR, **MinSpec: Accept Epic** for an epic), or move the code change to a separate pull request. It reports every match in
  one run. It does not advertise any bypass (DR-031 D2).
- **FR-11 (fails closed, visibly).** If the check cannot compute a verdict — merge base
  not present in the checkout, an unparseable sidecar, an undecodable approvable document,
  the predicate exiting without a result — it fails with a message that says the check
  **did not run**, distinct from a refusal on content, and shows the error
  (constitution invariant 2).
- **FR-12 (result witness).** The predicate's run ends with one result line the job
  checks for (for example `implement-gate: verdict=pass|refuse checked=N`, where `N` is
  the number of changed paths evaluated). A missing line is a failure under FR-11, never a
  pass. A run that reports `checked=0` while the pull request changed at least one path
  that passes spec-gate.py's token filter is a failure.
- **FR-13 (enforcement level).** The level is read from `.minspec/config.json` as
  `off | warn | block`. `warn` prints the full report and passes; `block` fails. `off`
  prints that it is off. FR-11 failures fail in every level except `off`. Default and
  promotion are Clarify D3 / D5.

### E. DRs, epics, upstream-stale (later slices)

- **FR-14 (`upstream-stale`).** Once SPEC-041's `upstreamDeps` field and `upstream-stale`
  verdict exist, spec-gate.py treats `upstream-stale` as a failing verdict like `stale`,
  and this check inherits it through FR-3 (so do the edit-time gate and SPEC-314). A
  record without `upstreamDeps` behaves as today. Until the field exists the output says
  `upstream-stale: not evaluated (SPEC-041 field absent)`; it is not implemented against a
  guessed record shape.
- **FR-15 (DRs).** Once DRs can declare `implements:`/`affects:` — validated by the same
  path rules as SPEC-038 (`packages/minspec/src/lib/ownership-path-rules.ts`) — a DR
  participates on the terms Clarify D6 sets, with its verdict read from its existing sidecar
  under `.minspec/approvals/docs/decisions/`. The predicate change lands in spec-gate.py
  (FR-3), so the edit-time gate covers DRs at the same moment.
- **FR-16 (epics).** As FR-15, once SPEC-041 FR-2 gives epics hash-locked records. Until
  then the output says `epics: not evaluated (no approval records)`.

### F. Relationship to the other gates

- **FR-17 (the gates agree).** One fixture set is run through the edit-time gate,
  SPEC-314's commit gate (once built) and this check, and the three return the same
  verdict for the same tree and changed path. A change to one that breaks agreement fails
  the suite.
- **FR-18 (this repository first).** The check runs in this repository's CI. Whether, and
  when, adopters get it is Clarify D5; nothing in this spec changes an adopter's CI
  before that is decided.

## Invariants

- **INV-1 (offline, deterministic — constitution invariant 1).** The verdict is a pure
  function of the checked-out trees and committed records. No network call, no LLM, no
  `git fetch` inside the predicate; the workflow's checkout supplies the history.
- **INV-2 (no silent gate — constitution invariant 2).** No swallowed error writes the
  verdict. A missing or errored input fails visibly (FR-11, FR-12). This check is the
  independent second witness to the local hooks: it does not depend on `core.hooksPath`,
  on Python being installed on a developer machine, or on the session harness.
- **INV-3 (blast radius — constitution invariant 3).** The check acts only in a repository
  with `.minspec/` at its root, and ships only to this repository until D5 is decided.
- **INV-4 (reads, never writes, a sign-off).** The check writes no approval record and
  never clears or re-snapshots a verdict (DR-062 §4; SPEC-041 INV-1).
- **INV-5 (pairwise, never repo-wide — DR-047 §3).** Every refusal names a changed path in
  a named approvable's owned set. No pull request fails merely because some approvable is
  unapproved.
- **INV-6 (no approval deadlock).** Approvable documents, `.minspec/` and approval records
  are always mergeable, so approving is never blocked by the gate it unlocks.
- **INV-7 (edit-time gate unchanged).** Any refactor FR-3 needs leaves spec-gate.py's
  Edit/Write/MultiEdit decisions identical; every existing `test_spec_gate.py` case passes
  unmodified.

## Vertical slices (thinnest-first)

1. **Slice 1 — CI check for specs (FR-1–13, 17, 18).** Parity with the edit-time gate, on
   pull requests, `warn` level in this repository first. Needs only spec-gate.py's
   refactor (shared with SPEC-314). Closes "a human, script or `--no-verify` commit can
   merge unapproved spec code".
2. **Slice 2 — `upstream-stale` (FR-14).** Blocked by SPEC-041's record field.
3. **Slice 3 — DRs, then epics (FR-15, FR-16).** DRs are blocked only by an ownership
   declaration and its validator (D6); epics also by SPEC-041 FR-2's records. Closes the
   "specs-only" hole.

## Decisions needed (Clarify)

- **D1 — How the CI check calls the shared predicate.**
  - **(a) (rec)** A Python entry point (sibling of SPEC-314's `spec-commit-gate.py`, or that
    same script with a `--range <base>..<head>` mode) runs spec-gate.py's functions over
    the head and base views; for FR-8 it shells out once to a small TypeScript entry point
    that runs `checkApprovalActor` over the sidecars changed in the diff. *Cost:* two
    languages in one check, joined by a process boundary that needs its own result-line
    witness (FR-12) so a TypeScript crash cannot read as "authentic".
  - (b) Python for ownership and verdict; FR-8 left to SPEC-069's approval-integrity job,
    made a required check, with this check failing whenever that job is not green on the
    same head. *Cost:* this check's soundness depends on a second job's wiring and
    required-status, which SPEC-069 has not shipped — two producers that must both be
    configured right.
  - (c) Port the predicate to TypeScript and have spec-gate.py and SPEC-314 call it.
    *Cost:* rewrites a working gate, adds a Node start-up to every agent edit, and
    contradicts SPEC-314 FR-3 and OQ-3 (a) as recorded.
- **D2 — Eligibility: does a spec not yet in implementation own anything?**
  - **(a) (rec)** Parity with spec-gate.py: only phase intent `implementing`/`done`
    participates. *Cost:* code for a spec still in Specify or Clarify is not gated by any
    of the three checks; the hole is narrowed, not closed.
  - (b) Any unapproved T3/T4 spec with a structured declaration participates. *Cost:*
    `implements:`/`affects:` often names shared existing files, so an unapproved draft
    freezes unrelated fixes — the #426 class — and the three gates diverge unless
    spec-gate.py changes too, which SPEC-314 and INV-7 forbid.
- **D3 — CI home and promotion.**
  - **(a) (rec)** Its own named check, in a new workflow or a new job in `ci.yml`, at
    `warn` first; promoted to `block` and then to a required check after a run of pull
    requests with zero false refusals. *Cost:* until promoted it is a signal, not a gate,
    and adding a required check is a ruleset change only the founder can make.
  - (b) A step inside the required *MinSpec SDD validation* job (`minspec-validate.yml`).
    *Cost:* required on day one with no false-positive trial, and that workflow is also
    the adopter-shipped one, which collides with D5.
- **D4 — Bypass for an urgent change to code an unapproved approvable owns.**
  - **(a) (rec)** No in-check override: approve the approvable, split the pull request, or
    use the existing human `--admin` merge as break-glass. *Cost:* `--admin` skips every
    check at once, not just this one.
  - (b) A human-applied pull-request label naming the reason. *Cost:* any actor with a
    write token — including an agent — can apply a label, so it is forgeable until
    the #517 witness exists.
- **D5 — Adopters.**
  - **(a) (rec)** This repository only until the spec gate itself ships to adopters (#37);
    then it ships with it, at `warn` by default. *Cost:* adopters get no server-side
    check until #37, and the DR-062 §3 property holds only here meanwhile.
  - (b) Ship the CI check in the scaffolded workflow now, `off` until the adopter opts in.
    *Cost:* the check runs a Python predicate adopters do not otherwise have in their repo,
    so the scaffold must ship spec-gate.py too — that is #37's scope, not this spec's.
- **D6 — What "being implemented" means for a DR (and later an epic).** DRs move
  `proposed → accepted`; neither DRs nor epics carry `phases:`.
  - **(a) (rec)** A DR participates once it declares `implements:`/`affects:`; a changed
    owned path fails unless the DR has a current (non-stale, authentic) acceptance record.
    *Cost:* declaring ownership on a `proposed` DR freezes those files at once, so authors
    may simply not declare — and the gate then sees nothing.
  - (b) Only `accepted` DRs participate, and only for staleness. *Cost:* code written for a
    still-`proposed` DR is never gated, which is exactly the gap DR-062 §3 names.
  - In either case, adding `implements:`/`affects:` to DRs is a corpus convention and a
    validator change (`validateOwnership`); Plan scopes whether that lands here or in a
    sub-issue.

## Acceptance Criteria

Fixture: a temporary git repo with `.minspec/`, one T3 spec whose phases say
`implement: in-progress` and which declares `implements: [src/owned.ts]`, and an unrelated
`src/free.ts`. A base commit, then a head commit per case. Level `block` unless stated.

- **AC-1 (FR-1, FR-4).** No sidecar; head changes `src/owned.ts`: the check fails and the
  output names `src/owned.ts`, the spec id and `not approved`.
- **AC-2 (FR-1, INV-5).** Head changes only `src/free.ts`: passes, with `checked=1`.
- **AC-3 (FR-4, FR-8).** Head adds a sidecar that passes `checkApprovalActor` and changes
  `src/owned.ts`: passes. Head edits the approved spec's body and changes `src/owned.ts`:
  fails with the `stale` wording.
- **AC-4 (FR-8).** Head adds a sidecar whose approver fails `checkApprovalActor` (an agent
  identity, no delegation) and changes `src/owned.ts`: fails, naming the sidecar as not
  authentic.
- **AC-5 (FR-1).** Head deletes `src/owned.ts`: fails. Head renames it to `src/other.ts`:
  fails.
- **AC-6 (FR-5).** Head removes `src/owned.ts` from `implements:` and changes it: fails.
- **AC-7 (FR-6).** A path owned by one approved and one unapproved eligible spec: fails.
- **AC-8 (FR-7, INV-6).** Head changes only the unapproved spec's `requirements.md` and a
  file under `.minspec/`: passes.
- **AC-9 (FR-11, FR-12).** With a corrupt sidecar, with a checkout that lacks the merge
  base, and with the predicate replaced by one that exits 0 printing no result line, the
  check fails with the "did not run" wording in each case.
- **AC-10 (FR-3, FR-17).** One shared fixture set gives identical verdicts from
  `spec-gate.py` (edit envelope), SPEC-314's commit gate (once it exists) and this check.
  Changing the fixture spec's tier from T2 to T3 flips this check's verdict with no edit
  to this check's code.
- **AC-11 (INV-1).** No network or LLM module is reachable from the check's entry points,
  and two runs on the same input produce byte-identical output.
- **AC-12 (INV-3, FR-13).** In a repo without `.minspec/` the check does nothing and says
  so; at level `off` it says it is off; at `warn` the AC-1 input prints the full report
  and passes.
- **AC-13 (FR-14, FR-16).** Until the SPEC-041 field and epic records exist, the output
  carries the two "not evaluated" lines. Once they exist, an `upstream-stale` spec and a
  stale accepted DR with a declared owned set each fail.
- **AC-14 (mutation check).** Turning the refusal into a pass fails AC-1; dropping the
  base-view half of FR-5 fails AC-6; treating a missing result line as a pass fails AC-9;
  skipping FR-8 fails AC-4. Shows the tests are not vacuous.

## Risks

| # | Risk | Mitigation |
|---|------|-----------|
| R1 | **The gates drift** — an agent is allowed what CI refuses, or the reverse. | FR-3 one predicate; FR-17 / AC-10 shared fixtures across all three. |
| R2 | **False refusals drive routine `--admin`**, the "bypass on every use is no gate" shape DR-081 recorded. | D3 `warn`-first trial with a zero-false-refusal bar before promotion; FR-10 says exactly what to do. |
| R3 | **A forged sidecar opens the gate.** | FR-8 authenticity check for in-diff sidecars; SPEC-069 for sidecars merged earlier; #517 for cryptographic proof. Stated as a residual (FR-9). |
| R4 | **A shallow checkout has no merge base** and a naive fallback evaluates nothing. | FR-11 / AC-9 fail closed; FR-12 `checked=0` guard; the workflow checks out with enough history, as `ci.yml`'s `paths` job already does (`fetch-depth: 0`). |
| R5 | **SPEC-314 changes shape or stalls,** leaving no refactored predicate to call. | Slice 1 may do the spec-gate.py refactor itself if SPEC-314 has not; whichever lands second reuses it. Plan checks SPEC-314's state first. |
| R6 | **Phaseless specs own nothing** (#1543), so their declarations arm no gate here either. | Inherited, disclosed; #1543 is the fix. |

## Alternatives considered

- **Keep this spec's own pre-commit stage** (the first draft). Rejected: SPEC-314 covers it,
  and two pre-commit blocks for one rule is the duplicated-predicate shape FR-3 exists to
  prevent.
- **A new TypeScript verdict engine** (the first draft's D1 recommendation). Rejected: it
  would be a third copy of the predicate, against SPEC-314 OQ-3 (a).
- **Judge the working tree or the base view only.** Rejected: a pull request is judged on
  what it merges (head view, FR-4), and ownership must include the base view so a pull
  request cannot un-declare and change a file at once (FR-5).
- **Fold into SPEC-069's approval-integrity job.** Rejected: that job judges approval-record
  pull requests; this one judges code pull requests. They share the authenticity predicate
  (FR-8), not a job.

## Out of scope

- The commit-time check — SPEC-314.
- Closing the greenfield hole for code no approvable declares — #460 / SPEC-038.
- Symbol-level drift between approved requirements and code (DR-062 leg B, #643).
- Defining SPEC-041's record shape, `upstreamDeps`, or epic records — consumed, not defined.
- Changing the branch ruleset — a founder action after D3's trial.
- Shipping the spec gate to adopters — #37.

## Follow-ups (tracked)

- Commit-time half: SPEC-314.
- `upstream-stale` input and epic records: SPEC-041.
- Approval-record authenticity at the approval pull request: SPEC-069.
- Cryptographic approval witness: #517.
- Phaseless specs own nothing: #1543.
- Adopter shipping of the spec gate: #37.
- None new.

## Traceability

- **Decision:** [DR-062](../../../docs/decisions/DR-062.md) §3. Related:
  [DR-012](../../../docs/decisions/DR-012.md) (HITL spec gate),
  [DR-031](../../../docs/decisions/DR-031.md) (sound gate, human-only bypass),
  [DR-034](../../../docs/decisions/DR-034.md) (committed sidecars),
  [DR-047](../../../docs/decisions/DR-047.md) (pairwise doc-before-code),
  [DR-066](../../../docs/decisions/DR-066.md) (no silent gate),
  [DR-081](../../../docs/decisions/DR-081.md) (approval-integrity, advisory first),
  [DR-108](../../../docs/decisions/DR-108.md) (delegated approval).
- **Depends on:** SPEC-314 (shared predicate, commit-time half),
  [SPEC-041](../SPEC-041-cross-artifact-staleness/requirements.md) (`upstream-stale`, epic
  records), [SPEC-038](../SPEC-038-spec-code-ownership/requirements.md) (ownership).
- **Issue:** [#861](https://github.com/AIClarityAU/minspec/issues/861).
