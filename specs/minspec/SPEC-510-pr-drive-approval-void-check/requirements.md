---
id: SPEC-510
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-003  # SDD Core Methodology - same epic as the other pr-drive spec (SPEC-322)
aspects: [merge, pr-drive, chief-of-staff, approvals, host-patch, fail-closed]
relates_to: [SPEC-022, SPEC-322, DR-034, DR-112, DR-115, "#4236", "#4209", "#2017", "#3934"]
implements: none
implements_reason: >-
  Specify phase only. `cos.py` lives outside this repo; the deliverable is a host patch.
  Which files this repo owns is decided at Plan.
phases:
  specify: done
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# SPEC-510: pr-drive leaves alone a pull request whose merge would void an approval

> **SPECIFICATION ONLY.** Written for
> [#4236](https://github.com/AIClarityAU/minspec/issues/4236). Nothing here is built. No new DR:
> the change is a reversible edit to a dev-time host script and rests on DR-034 (hash-locked
> approvals) and DR-112 (runner merges).

## One-Sentence Scope

Before `cos.py pr-drive` updates a pull request or calls it runner-mergeable, it computes whether
merging would void an approval that is valid on `main`, and if so (or if it cannot tell) it does
neither.

## In plain terms

An approval is a recorded hash of a document's text. If a merge changes that text, the sign-off no
longer applies. pr-drive does not check this, so it keeps spending its one update per run on a pull
request that must not land as it stands.

## Evidence

Checked by this spec, in a worktree of `main` at `43d90b4d` and the live host `cos.py`:

- `prdrive_runner_mergeable` (host script `cos.py`, line 4009 on 2026-12-04) tests repo, labels, draft, base,
  a blocked path list and added `status: accepted|approved` lines. It computes no hash. Its path
  list blocks edits to `.minspec/approvals/`, not edits to an approved document.
- The armed and machinery update candidates never call that function at all (`cmd_prdrive`,
  the `kind == "behind"` branch).
- `cos.py approvals` states that it does not examine this direction (`cmd_approvals`, #2017).
- `docs/decisions/DR-115.md` on `main` hashes to `58142706…`, equal to its sidecar. At commit
  `4f395b639` (on `origin/agent/issue-4141`, which adds an "Amended by" note naming a decision not yet on `main`) it hashes
  to `bffce818…`. Merging that commit would void the approval.
- That commit's message says the staling is deliberate, because Accept ADR requires the note.
  So some such pull requests are wanted, but landing one costs a re-acceptance. That is #4209.
- Of the sidecars on `main` whose document exists, 275 match and 4 are already stale
  (`DR-112`, `DR-119`, `specs/minspec/design.md`, `specs/minspec/tasks.md`).

From the issue, **not re-verified here** (no `gh` on this dispatch): that the pull request is
#4162, that pr-drive listed it as runner-mergeable, and that it had been updated 5 times in 48h.

## Root cause

The runner's merge rule "never merge a pull request whose diff voids a live sidecar" exists as a
standing note (per #4236) and, separately, as code in `prdrive_runner_mergeable`. The code copy
lacks this case, and no test compares the two. The gap is wider than that one function, because
armed and machinery candidates bypass it.

## Definitions

- **Approved document**: a path `P` for which `origin/main` has `.minspec/approvals/P.json`.
- **Live approval**: the sidecar's `specHash` equals `specHash` of `P` on `origin/main`.
- **Voids**: a live approval whose document, after merging the pull request, is absent or hashes
  to something other than the approved hash (subject to FR-5).

## Functional requirements

- **FR-1 Verdict.** For each candidate pull request, produce exactly one of `clean`,
  `voids-approval` (with every affected document) or `unreadable`. "Candidate" means every path
  by which pr-drive may update a branch: armed, machinery, human-behind and DR-112
  runner-mergeable.
- **FR-2 Which documents.** Examine every path the pull request adds, changes, deletes or renames
  (both names) relative to its merge base, that is an approved document on `origin/main`. The
  path list must be complete; a capped or partial list is `unreadable`.
- **FR-3 One hash definition.** Hash with `scripts/hooks/canonical.py`, the Python twin of
  `packages/shared/src/canonical.ts`, taken from `origin/main`. Never write a third
  canonicalizer, and never execute a copy taken from the pull-request head. Lifecycle-only
  (`status`, `phases`) and relative-link-only edits are therefore `clean`.
- **FR-4 Already stale.** A document whose approval is not live on `main` does not make a pull
  request `voids-approval`.
- **FR-5 Re-approval carried.** A pull request that changes a document and carries a sidecar
  matching the new text, which `classify_approval` rates `ADVANCES`, does not void it. This
  grants no merge right: the existing block on `.minspec/approvals/` paths still applies.
- **FR-6 Action on `voids-approval`.** Do not update the branch, do not list it as
  runner-mergeable, and print one line with the pull-request number and each document id (the
  frontmatter `id`, else the path). It must not take the update slot, count as an update in
  flight, or occupy the founder's presentation slot. The next candidate is driven in the same
  run.
- **FR-7 Fail closed.** If `origin/main` cannot be refreshed, or the head, merge base, sidecar,
  document or hash module cannot be read, or the sidecar has no usable `specHash`, or the check
  runs out of the run's time budget, the verdict is `unreadable`: treat it as FR-6 and print the
  reason. A positively read absence of any sidecar for the touched paths is `clean`, not
  `unreadable`. If the run drove nothing and any verdict was `unreadable`, exit non-zero.
- **FR-8 Right repository.** Read sidecars and documents from a clone of the repository being
  driven. No such clone is `unreadable`, never another repository's clone. A repository with no
  `.minspec/` on `main` is `clean`.
- **FR-9 Read only.** The check moves no branch, `HEAD`, index or working tree; fetching objects
  is allowed. It never disarms, labels, comments, merges or edits a sidecar. If a
  `voids-approval` pull request has auto-merge armed, the printed line says so as a warning.
- **FR-10 Delivery.** A host patch under `scripts/host-patches/4236-…/` with a README, an apply
  script and a test, in the shape of the #3934 patch: the control test fails before the patch,
  apply uses `--fuzz=0`, the original is backed up, and rollback is stated. It must apply whether
  or not the staged #3934 patch has been applied, or state the required order.

## Acceptance criteria

All tests drive the real `cmd_prdrive` and real hashing over a throwaway git repository; only
GitHub calls are faked.

- **AC-1** A behind, green pull request that adds a body note to an approved DR is not updated,
  is not listed as runner-mergeable, has its id printed, and the next candidate is updated (FR-1,
  FR-6). The test fails on the unpatched script.
- **AC-2** AC-1 holds for each candidate path: armed, machinery, human-behind, runner-mergeable.
- **AC-3** Controls that stay `clean`: a `status`/`phases`-only edit, a relative-link-only edit,
  an unapproved document, an already-stale approval, a carried `ADVANCES` re-approval (FR-3 to
  FR-5).
- **AC-4** Deleting and renaming an approved document are each `voids-approval` (FR-2).
- **AC-5** Each failure named in FR-7 and FR-8 yields `unreadable`, injected one at a time, with
  the affected pull request sorted first so a fail-open would show.
- **AC-6** `main` re-approving a document after the branch was cut does not make a pull request
  that leaves that document alone `voids-approval`.
- **AC-7** A `voids-approval` pull request that is the marked in-flight update, or is current and
  with the founder, does not hold either slot (FR-6).
- **AC-8** After a run, refs, `HEAD` and `git status` of the clone are unchanged (FR-9).
- **AC-9** Run against the #4236 case, the output names `DR-115` (FR-6).

## Invariants this must not break

- Constitution invariant 1 (offline core): this is dev-time runner code; nothing shipped gains a
  network call.
- Invariant 2 (no silent gate): FR-6 and FR-7; no swallowed error reads as `clean`.
- Invariant 3 (blast radius): FR-8; repositories without `.minspec/` behave as before.
- pr-drive's existing rules: at most one update per run, `hold:*` and `human-escalated` handling,
  and the DR-112 blocked path list. This spec only removes candidates; it makes none eligible.

## Out of scope

- Changing Rule 16 so an "Amended by" note no longer voids an approval (#4209).
- Other merge paths: GitHub auto-merge on an already-current head, the drain's merge, a manual
  merge. This spec is not a merge gate.
- `cos.py approvals` itself (#2017). The verdict function should be written so #2017 can reuse it.

## Decisions needed (Clarify)

1. **Which "after" text is hashed.** The issue says the pull-request head. On a behind branch that
   edits a document `main` has since changed and re-approved, the head text can differ from what a
   merge would produce.
   - (a) **(rec)** The merged result (`git merge-tree --write-tree`); a conflict is `unreadable`.
     Cost: needs a recent git on the host (version not checked) and conflicting pull requests
     report `unreadable` rather than naming the document.
   - (b) The head text, as the issue words it. Simpler; can wrongly hold, or wrongly pass, a pull
     request whose document moved on `main`.
2. **Carried re-approval (FR-5).** The issue's wording would flag these too.
   - (a) **(rec)** Exempt them, as FR-5 says, so approval pull requests keep landing. Cost: the
     runner trusts the sidecar in the pull request for the update decision; forged records remain
     the job of the existing gates.
   - (b) Flag them. Strict, but a legitimate edit-plus-re-approval pull request is never updated.
3. **The optional general update cap** ("stop after N updates in 48h that did not land, report
   once").
   - (a) **(rec)** Leave it out and track it separately. The staged #3934 patch (not in the live
     script today) caps one class. Cost: other never-landing pull requests keep taking the slot.
   - (b) Include it: cap every candidate at 3 attempts in 48h with no recorded founder approval.
     Cost: a pull request that only loses races to a fast-moving `main` stops being driven until
     attempts age out.
4. **Other places `cos.py` calls a pull request ready** (`ready`, `adminable`), which can hand the
   founder a merge that voids an approval.
   - (a) **(rec)** Limit this change to pr-drive; file a follow-up that reuses the verdict. Cost:
     until then those commands can still offer #4162-like pull requests.
   - (b) Include them now. Closes the hole in one patch; larger patch against a script that
     changes often.
