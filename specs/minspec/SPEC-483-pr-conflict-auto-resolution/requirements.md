---
id: SPEC-483
type: requirements
status: specifying
tier: T4
product: minspec
epic: EPIC-007  # Agent Execute — the dev-time autonomous build/merge pipeline (this adds the conflict-resolution half of PR remediation)
aspects: [pr-remediation, merge-conflict, drain, shepherd, agent-dispatch, worktree-isolation, hitl, no-silent-gate, blast-radius]
relates_to: [DR-060, DR-067, DR-046, DR-076, DR-015, SPEC-044, SPEC-062, SPEC-024, SPEC-012]
affects: [scripts/remediate-pr.sh, scripts/lib/shepherd-pr.sh, scripts/drain-inbox.sh]  # all named in SPEC-044's `implements:`; this spec modifies, never owns them
---

# MinSpec — Auto-resolve merge conflicts on auto-built PR branches, review-gated, never auto-merged (Requirements)

> **SPECIFICATION ONLY.** Nothing is built by the dispatch that produced this document. A
> human reads it, answers **[Decisions needed (Clarify)](#decisions-needed-clarify)**, and
> approves it through the normal spec-approval gate before any code changes. **D1 is
> load-bearing:** this spec proposes reversing one clause of an *accepted* decision record
> (DR-060, the drain's remediation charter) and the same clause of an *approved* spec
> (SPEC-044 FR-4, creator-owned PR shepherding). Nothing below may be built unless D1 is
> answered A or B **and** both of those are amended first.

Materializes **[#525](https://github.com/AIClarityAU/minspec/issues/525)** — founder, verbatim:
*"can we make minspec detect and solve PR conflicts automatically?"* — raised after merge
conflicts on green PRs were resolved by hand three times in one session (#305, #188, #305
again) while `main` moved underneath them.

**Id note.** This spec was first drafted under spec number 188. That number is also claimed
by an unrelated open spec (the #543 external-PR review spec, on `agent/issue-543`, PR #2748), so it
was renumbered to `SPEC-483`, the id the dispatcher reserved for this dispatch as the max over
`main`, every open PR and every local claim, plus one. Checked 2026-12-03 against local
remote-tracking refs only (no network).

## One-Sentence Scope

Replace the PR remediation pipeline's terminal `skip-conflict` outcome with a tiered
resolver. Deterministic rules handle a declared set of mechanical conflicts, and an optional
credential-free LLM agent handles the rest. The resolver runs in an isolated worktree, merges
`main` forward (never rewrites history, never force-pushes), checks its own result
fail-closed, and pushes a *proposal* that re-enters the unchanged review and merge gates. It
escalates visibly to a human whenever any step cannot be made certain.

## Context: what the code does today

Every claim below was read from `origin/main` at `8482b0c9c` (2026-12-03) in this worktree,
per Evidence Discipline (DR-003). Line numbers are as of that commit and will drift.

### Detection already ships; resolution is deliberately refused

- **Detection.** `classify_pr` step 3 returns the terminal token `skip-conflict` when
  `mergeable == CONFLICTING` or `mergeStateStatus == DIRTY`
  (`scripts/remediate-pr.sh:204-207`). That check sits after the scope gate (step 1) and
  the live-owner gate (step 2, `skip-live-owned`). It sits **before** the delegated-approval
  arm (step 3b), so a conflicting `dlg-approve/*` PR also gets `skip-conflict` today.
- **The conflict action.** The sweep's `skip-conflict` arm labels the PR
  `needs-human-review` + `human-escalated` through `escalate_to_human_label` and exits
  (`scripts/remediate-pr.sh:1039-1050`). The label write inside that helper is swallowed:
  `gh pr edit … 2>/dev/null || true` (`:832`).
- **The creator-shepherd** maps `skip-conflict` to `stop-conflict`
  (`scripts/lib/shepherd-pr.sh`, `shepherd_decide`, the `skip-conflict)` arm), and
  `rebase-only` to `do-rebase`.
- **The mechanical update already hits conflicts and gives up.** The `rebase-only` action
  runs `git merge origin/main --no-edit` in a detached, pinned worktree. It merges rather
  than rebases "so we never rewrite the PR branch's published history" (`:1292`). On
  conflict it aborts and posts a marked comment, "hit conflicts. Left for a human to
  resolve" (`:1302-1306`). **It does not apply `needs-human-review` there**: a PR that the
  classifier saw as `BEHIND` but that conflicts at merge time (a race with a `main` push)
  gets a comment and no label.
- **Worktree dependencies.** Agent actions get `node_modules` from
  `provision_worktree_modules` (`npm ci --offline`, #3238); `rebase-only` is exempt
  (`:1272-1280`). Any action that must run the project's checks (FR-6.4 below) needs that
  provisioning too.
- **The refusal is a recorded decision, not an omission**, in three places:
  - DR-060 (`status: accepted`): "Never auto-resolves conflicts. LLM conflict resolution can
    silently mismerge" (`docs/decisions/DR-060.md:50`), and "auto-resolve conflicts" is a
    **rejected alternative** (`:144-145`).
  - **SPEC-044 FR-4** (`status: implementing`, hash-locked once approved): "Merge
    **conflicts are surfaced to a human, never LLM-resolved**", and its Out-of-scope list
    repeats it (`specs/minspec/SPEC-044-coordinated-self-completing-sessions/requirements.md:72`,
    `:109`). SPEC-044's proposed (not accepted) Amendment A repeats it again (`:228`).
  - SPEC-062 keeps it out of scope
    (`specs/minspec/SPEC-062-autonomous-pr-drain/requirements.md:60`, `:115`).
- **Surfacing to the human already has a home.** A conflict is an enumerated held item that
  SPEC-062 FR-5 routes to the SPEC-012 next-task signpost. #523 (`ai-review:blocked`
  surfacing in the editor) is the sibling the issue names. Neither needs a new surface.

### What is new, and what is not

The "detect" half of #525 has already shipped. The genuinely new capability is **resolve**,
and it goes *against* one accepted decision and one approved spec. The issue's evidence for
reversing them is three successful manual (agent-performed) resolutions in one session. That
shows resolution is *usually* tractable. It does not show that an unattended resolution is
*safe*. This spec's gates (FR-4, FR-6, FR-8) exist to close that gap instead of assuming it
is already closed.

### Corrections to the issue's own design sketch

These are corrected here so the human does not approve a premise that the code contradicts:

1. **"Non-overlapping hunks → `git rebase`."** Git already auto-merges non-overlapping hunks.
   A PR only reaches `CONFLICTING` when hunks overlap or touch adjacent lines, so there is no
   "non-overlapping conflict" class to resolve mechanically. The mechanical class is
   therefore defined by *file kind* (FR-3), not by hunk geometry.
2. **"`.minspec/generated-hashes.json`"** does not exist. `.minspec/` on `main` holds
   `approvals/ config.json constitution.md delegations.json hooks/ labels.md
   project-prefixes.md`. `docs/decisions/INDEX.md`'s summary blocks are regenerated by the
   editor extension (`packages/minspec/src/lib/adr-manager.ts`), not by any headless script.
   A "regenerate" rule needs a headless regenerator to exist, and FR-3 admits only those that
   do.
3. **Approval JSONs** are listed by the issue as mechanical. They are the opposite: an agent
   resolving an approval sidecar, a delegation record, or an approved artifact would mint or
   move a human approval it cannot hold. FR-4 makes them never-resolvable.
4. **"Rebase + `--force-with-lease`."** The existing pipeline deliberately merges forward and
   never force-pushes (`remediate-pr.sh:1292`). See Rejected alternatives.

## Scope

### In scope
- A pure, testable **conflict classifier** over the conflicted path set (FR-2, FR-3, FR-4).
- A **mechanical tier**: deterministic per-file-kind rules, no LLM (FR-3).
- A **semantic tier**: a credential-free LLM agent in an isolated worktree (FR-5), subject
  to D1.
- **Post-resolution verification**, fail-closed (FR-6); **publication** as a fast-forward
  merge commit (FR-7); **disclosure** to reviewer and human (FR-8); **budgets** (FR-9); and
  **escalation** (FR-10).
- The new classifier token and its wiring into `remediate-pr.sh` / `shepherd-pr.sh` (FR-1),
  including the `rebase-only` merge-time-conflict race (FR-11).

### Out of scope
- **Merging.** Unchanged: remediation never merges (DR-060 §2). Whether a resolved PR is
  *eligible* for SPEC-062 FR-2 unattended auto-merge is D4, decided by label, not by new
  merge code.
- **Who may update a branch, and in what order.** That is SPEC-044 (FR-4 shepherd; proposed
  Amendment A FR-4b central driver) and #3069's merge-turn deferral. This spec attaches to
  whichever actor holds branch-update capability (FR-1); it does not re-decide that.
- **Human-authored PRs.** The existing automation-branch scope guard
  (`AUTOMATION_BRANCH_RE='^(agent|fix|feat)[/-]'`, `remediate-pr.sh:124`) is unchanged.
- **Delegated-approval PRs** (`dlg-approve/*`, #3036). Their spec and sidecar are bound by
  hash, so they are never resolved (FR-4).
- **Any editor/UI surfacing.** That is the SPEC-012 signpost via SPEC-062 FR-5, plus #523.
- **Shipping this to adopters.** See D6. This is dev-time infrastructure of this monorepo.
- **New GitHub workflows.** No `.github/` change is required by any FR.

## Functional Requirements

- **FR-1 (new classifier outcome, same consumers).** `classify_pr` MUST return a new token,
  `resolve-conflict`, in place of `skip-conflict` for a conflicting PR that meets all of:
  it is on an **automation** branch (not `dlg-approve/*`); it is not live-owned by another
  session; it carries no `needs-human-review` label from a prior resolution escalation
  (FR-10); and it is within budget (FR-9). Every other precondition `classify_pr` enforces
  today MUST be preserved, in its current order. That covers the scope gate, `skip-live-owned`,
  and conflict-before-delegated. `skip-conflict` MUST remain the token for every case this
  spec does not resolve, so the existing surface still fires. The 6-argument `--classify`
  contract the shepherd relies on MUST keep working. Any new input (budget, prior-escalation)
  is an optional trailing argument whose default yields `skip-conflict`, so a caller that has
  not opted in never triggers resolution.
  `shepherd_decide` MUST map `resolve-conflict` to a new `do-resolve` action **only while it
  still maps `rebase-only` to `do-rebase`**. Conflict resolution is a branch update, so only
  the actor SPEC-044 grants branch updates may run it. Today that is the shepherd, plus the
  drain as orphan-fallback; under Amendment A it is the central driver only. If Amendment A
  removes `do-rebase` from the shepherd, `do-resolve` leaves with it, and the same output-set
  test checks both.
- **FR-2 (trial merge in an isolated worktree).** Resolution MUST start from a fresh
  detached worktree at `origin/<branch>`, created and pinned the way the existing actions do
  (`launcher_git worktree add --detach`, `agent_worktree_pin`; `remediate-pr.sh:1251-1261`).
  It MUST never use the primary checkout, and never a worktree where that branch is checked
  out elsewhere (DR-046). The worktree MUST be provisioned with `provision_worktree_modules`
  before FR-6.4. A provisioning failure escalates (FR-10) and is never skipped. The resolver
  runs `git merge origin/main --no-commit` and reads the conflicted path set from git's index
  (`git diff --name-only --diff-filter=U`), not by parsing human-readable output.
- **FR-3 (mechanical tier: deterministic, no LLM).** A conflicted path is *mechanical* only
  if it matches a rule in a single, explicit, code-reviewed **rule table**. Each entry names
  (a) a path matcher, (b) a deterministic resolution, and (c) a post-check that proves the
  result well-formed. The table's initial membership is **D2**. Candidate rules:
  - **`package-lock.json` (any workspace), when the PR changes no `package.json`.** Take the
    base side verbatim. No `npm install`, no registry call. If the PR *does* change a
    `package.json`, the lockfile is not mechanical; it escalates or goes to the semantic tier.
  - **`docs/decisions/INDEX.md`, where both sides only add whole entries.** Union them
    (`git merge-file --union`), then post-check for no duplicate `## [DR-NNN` heading and a
    passing `npm run validate`.
  A path matching no rule is not mechanical. The table is the only place a mechanical rule
  may live: no ad-hoc special case at a call site.
- **FR-4 (never-resolvable: PR-level and path-level).** None of the following may be passed
  to either tier. Each MUST escalate (FR-10):
  - **PRs:** any `dlg-approve/*` branch (hash-bound sidecar, #3036). The existing
    `content_push_allowed` refusal stays as a second witness.
  - **Paths:** `.minspec/approvals/**`; `.minspec/delegations.json`; any spec or DR artifact
    that has an approval sidecar or a lifecycle status at or past approval (resolving it
    changes the content hash and would silently stale or move a human approval that an agent
    cannot hold); `.minspec/constitution.md`; `.github/workflows/**` (the pipeline's GitHub
    identity lacks, and must not be granted, the `workflows` permission, so the push would
    be refused anyway); and any further paths fixed by **D3**.
  If any conflicted path is never-resolvable, the **whole PR** escalates. There is no
  partial resolution.
- **FR-5 (semantic tier: credential-free agent; only if D1 = B).** Remaining conflicted
  paths MAY be handed to an agent dispatched with exactly the security model of today's
  `agent-remediate-*` actions:
  - its environment is built from the `lib/agent-context.sh` allow-list, with no token;
  - it has no `gh`, push or network tools, and makes local edits and commits only;
  - the `lib/agent-egress.sh` pre-publish guard runs over its output.

  Its context MUST be: the conflicted hunks (`ours`/`theirs`/`base`), the PR title and body,
  the linked issue, and the subjects of the `main` commits that touched each conflicted path
  since the merge base. Every piece is fenced as **untrusted data**. Any PR comment it is
  given passes through `dispatch_pr_trusted_comments`, the same author gate the review
  remediation uses. The agent MUST either produce resolved content for the conflicted paths
  or emit `ESCALATE: <reason>`. An escalation is a terminal success of the resolver (FR-10),
  never a retry.
- **FR-6 (post-resolution verification: fail closed, all must pass, before any push).**
  1. **No conflict markers remain:** `git diff --check` against the merge result reports
     none, and the index has no unmerged entries.
  2. **Scope:** the resolution may change only conflicted paths. Every path whose content in
     the resolution commit differs from git's own auto-merged result MUST be in the
     conflicted set. Any other edit fails the gate.
  3. **Base intent preserved (cheap mismerge witness):** for each conflicted path, every
     line the base side *added* since the merge base MUST either appear in the result or be
     listed in the FR-8 disclosure as deliberately dropped, with a reason. A silent drop
     fails the gate. This is the independent second witness to the agent's own claim; the
     reviewer is the third.
  4. **Project checks, run the way CI runs them:** `npm run validate`, `npm run lint`,
     `npm run typecheck`, and `npx vitest run` all exit 0 in the resolution worktree. CI runs
     vitest directly, not via `npm test`.
  5. **Egress guard** over the new commits, as today.
  Any failure, error or timeout of any step means: discard the worktree, push nothing,
  escalate (FR-10). No step may be written with a swallowed error (`|| true`); that is
  constitution invariant 2.
- **FR-7 (publish as a fast-forward merge commit).** The result MUST be committed as one
  merge commit of `origin/main` into the branch, under the pipeline bot identity the
  existing `rebase-only` merge uses. It is pushed as a fast-forward to `origin/<branch>`.
  `--force`, `--force-with-lease`, and any rebase of the PR's published history are
  forbidden. If the remote branch moved after the worktree was created, the push fails as
  non-fast-forward. The resolver then discards its result and ends, and the next sweep
  re-classifies from the new tip. It never retries in place.
- **FR-8 (disclosure).** After a successful push the PR MUST carry two things:
  - a label naming the tier: `conflict-resolved:mechanical` or `conflict-resolved:agent`;
  - one marked comment (through `post_marked_comment`) listing each conflicted path, the
    tier and rule (or "agent") that resolved it, the merge commit SHA, the `main` commits it
    was reconciled against, and any FR-6.3 deliberate drops with their reasons.

  `ai-review:*` labels MUST NOT be touched (#600). The push itself re-triggers review. The
  PR's own diff against `main` already shows a mismerge that reverts base work as a deletion
  the reviewer can see. The label and comment writes MUST be checked (`POST_MARKED_RC` for
  the comment), not swallowed. A failed disclosure write escalates.
- **FR-9 (budgets: never a loop).** At most **one** resolution attempt per
  (PR head SHA, `origin/main` SHA) pair, recorded by a marked comment as the existing
  `ATTEMPT_MARKER` attempts are (`remediate-pr.sh:496`). Resolution attempts MUST count
  against the existing `MINSPEC_REMEDIATE_MAX_ATTEMPTS` budget (`:115`, default 2). Agent
  crashes count against `MINSPEC_REMEDIATE_MAX_CRASHES` (`:118`). There is no separate,
  unbounded budget. Hitting a cap follows the existing capped path (label plus a one-shot
  notice).
- **FR-10 (escalation: visible, terminal, specific).** Every non-success MUST do three
  things. The non-successes are: an FR-4 PR or path; an unmatched path while the semantic
  tier is disabled; an agent `ESCALATE:`; a provisioning failure; any FR-6 failure; a
  non-fast-forward push; a refused push (for example, the base moved a workflow file); and a
  budget cap. The three required actions are:
  - label the PR `needs-human-review` + `human-escalated`, **with the write checked**.
    Today `escalate_to_human_label` swallows its `gh pr edit` (`remediate-pr.sh:832`), so the
    resolver's escalation path MUST NOT rely on that swallowed write. Either the helper gains
    a checked mode, or the resolver checks the write itself. The choice belongs to the plan.
  - post one marked comment naming the specific reason and the conflicted paths;
  - leave the branch byte-identical to its pre-attempt tip.

  The PR then becomes a held item, exactly as `skip-conflict` does today (SPEC-062 FR-5 →
  SPEC-012).
- **FR-11 (the `rebase-only` merge-time race).** When `rebase-only` hits conflicts (the
  classifier read `BEHIND`, then `main` moved), it MUST NOT end with an unlabelled comment
  as it does today (`remediate-pr.sh:1302-1306`). It hands the PR to the resolver path under
  the same FR-1 preconditions. If those preconditions do not hold, it escalates per FR-10,
  labelled and checked.

## Invariants (must hold)

- **INV-1 (never merges).** No code path added by this spec calls `gh pr merge`, enables
  auto-merge, or writes a merge-gating status. A resolution is a proposal that re-enters
  `ai-review` and `ready-to-merge` unchanged. Testable by grep over the new code and by a
  dry-run trace.
- **INV-2 (never rewrites history).** No force push and no rebase of a published branch;
  every push is a fast-forward (FR-7).
- **INV-3 (never moves a checkout it does not own).** No `checkout`, `switch`, `merge`,
  `rebase` or `reset` in the primary checkout, or in any worktree other than the fresh one
  FR-2 creates. The branch is never checked out in two places (DR-046,
  worktree-per-session).
- **INV-4 (no silent gate: constitution invariant 2).** Every gate in FR-2, FR-4, FR-6,
  FR-7, FR-8, FR-10 fails closed and visibly. A missing tool, an errored check or a timeout
  is a failure, never a pass. The agent's own success claim is never the only witness: FR-6.3
  and the reviewer are independent of it.
- **INV-5 (no borrowed identity).** The resolver never creates, edits, moves or re-hashes an
  approval or delegation, and never resolves an approved artifact or a delegated-approval
  branch (FR-4).
- **INV-6 (credential-free agent).** The semantic-tier agent never receives the parent's
  token or a network or push tool. The parent performs every credentialed operation
  (DR-060 §3, unchanged).
- **INV-7 (blast radius: constitution invariant 3).** Everything here is dev-time scripting
  in this monorepo. Nothing is added to what MinSpec ships or scaffolds into an adopter's
  repository. The Tier-0 extension makes no new network call and runs no LLM (constitution
  invariant 1; DR-057).

## Acceptance Criteria

- **AC-1 (FR-1).** `remediate-pr.sh --classify` returns `resolve-conflict` for an
  automation branch that is `CONFLICTING`, not live-owned, and in budget. It returns
  `skip-conflict` in each of these cases: a resolution-escalation `needs-human-review`
  label; over budget; a `dlg-approve/*` branch; and the legacy 6-argument call.
  `skip-not-automation` and `skip-live-owned` come back exactly as before for their inputs.
  `shepherd_decide`'s output-set test shows `do-resolve` present if and only if `do-rebase`
  is present.
- **AC-2 (FR-3).** In a fixture repo where both sides edit `package-lock.json` and the PR
  touches no `package.json`, the lockfile resolves to the base side byte-for-byte with no
  network access available. With a PR-side `package.json` change, the same fixture does
  **not** resolve mechanically.
- **AC-3 (FR-4).** A fixture conflict in each never-resolvable class, including a
  `dlg-approve/*` PR and a `.minspec/delegations.json` conflict, escalates with the branch
  tip unchanged. The agent is never started, asserted by a stub that fails the test if
  invoked.
- **AC-4 (FR-6).** Each of the following, independently, causes no push and an escalation:
  a leftover marker; an edit to a non-conflicted path; a silently dropped base-added line;
  a failing `npx vitest run`. A **mutation** of each check (disabled or inverted) makes its
  fixture go green-but-wrong, proving the check is load-bearing and not vacuous.
- **AC-5 (FR-7, INV-2).** A remote branch advanced between worktree creation and push
  yields no push and no force push. No `--force` string appears in the new code.
- **AC-6 (FR-9).** Re-running the sweep at the same (head, base) pair does not start a
  second attempt. Budget exhaustion takes the existing capped path.
- **AC-7 (FR-10, INV-4).** A stubbed `gh pr edit` failure on the escalation label exits
  non-zero and is visible in the sweep log. Contrast today's swallowed write at `:832`.
- **AC-8 (INV-1).** No `gh pr merge` or auto-merge enablement is reachable from the
  `resolve-conflict` action (grep plus dry-run trace).
- **AC-9 (FR-11).** A fixture where `rebase-only` hits a conflict ends either in the
  resolver path or in a labelled, checked escalation, never in an unlabelled comment.
- **AC-10 (FR-2).** A stubbed `provision_worktree_modules` failure on the resolver path
  escalates and pushes nothing.

## Decisions needed (Clarify)

- **D1: Reverse "never auto-resolve conflicts"? (blocking)**
  - **A: Mechanical tier only.** Deterministic rules, no LLM. *Cost:* covers only the file
    kinds in D2; the logic conflicts that cost the #305/#188 session still go to a human.
  - **B: Mechanical tier plus the semantic (LLM) tier, with D4 = hold. (rec)** This is what
    #525 asks for and what was done by hand three times. *Cost:* an LLM mismerge that passes
    the tests, the FR-6.3 witness and review could still land. That is exactly the risk
    DR-060 named. The D4 hold means a human looks at every agent resolution before it can
    merge, so the residual risk is a human approving a plausible mismerge.
  - **C: Keep the refusal and close #525 against today's detection.** *Cost:* the manual
    resolutions continue at the rate `main` moves.
  - A or B requires, **before implementation**:
    1. a **new DR amending DR-060 §2** (`Triggered by: #525`), numbered from the DR-id
       collision gate at authoring time;
    2. an **amendment to SPEC-044 FR-4 and its Out-of-scope line**. SPEC-044 is approved
       and hash-locked, so this edit voids its approval and needs the founder's
       re-approval. Doing it is an approval act, not an agent act.
    3. a matching edit to SPEC-062's Out-of-scope line.

    This spec mints none of them, because the decision is not yet made.
- **D2: Initial mechanical rule table.** **(rec)** The two FR-3 candidates only: lockfile
  take-base when no manifest changed, and `INDEX.md` union with post-check. *Cost:* the
  `INDEX.md` union can leave entries out of numeric order and leave a `dr-summary` hash
  block stale until the extension next regenerates it. I believe `npm run validate` does not
  catch a stale summary hash, but this is unverified. *Alternative:* lockfile only. Its cost
  is that `INDEX.md` conflicts, which are frequent when DRs land concurrently, go to the
  agent or a human.
- **D3: Machinery paths (`scripts/`, hooks, `.githooks/`, non-workflow `.github/`).**
  **(rec)** Make them resolvable by both tiers, since a machinery PR already needs the
  founder's `--admin` keystroke to merge and so always gets a human read. *Cost:* the agent
  edits gate code, and a mismerge there weakens a gate if the human read misses it.
  *Alternative:* add machinery to FR-4 never-resolvable. Its cost is that most PRs in this
  repo touch `scripts/`, so much of #525's value disappears.
- **D4: Is a resolved PR eligible for unattended auto-merge (SPEC-062 FR-2)?**
  **(rec)** Mechanical-resolved: yes, under the normal gate. Agent-resolved: no; the
  resolver also applies `needs-human-review`, which SPEC-062 FR-2 already treats as a hold.
  *Cost:* one human read per agent resolution. *Alternative:* both eligible. Its cost is
  that an agent mismerge can reach `main` with no human ever looking at it.
- **D5: When to resolve: eagerly on each sweep, or just-in-time when the branch-update actor
  picks the PR?** **(rec)** Follow the branch-update actor (FR-1), and apply #3069's
  merge-turn deferral to conflicts the same way it applies to `BEHIND`: a conflicting PR
  whose pass is witnessed (`ready-to-merge` on head, #4078) is resolved at its merge turn,
  not on every sweep. *Cost:* until SPEC-044 Amendment A is accepted, a conflicting PR that
  is *not yet* passed is still resolved eagerly, spending CI and agent time on PRs that
  `main` may re-conflict before they merge. *Alternative:* resolve only witnessed-pass PRs.
  Its cost is that a conflicted PR waiting on review is never resolved, and review of a
  conflicted PR is itself partly wasted.
- **D6: Dev-time only, or a shipped capability?** **(rec)** Dev-time only, in this
  monorepo. Per DR-015, any shipped agent dispatch belongs in the separate Execute extension
  (SealBox), not in MinSpec, and the founder's "make minspec" is read as "the MinSpec
  pipeline". *Cost:* adopters get nothing from this spec; a shipped version would be a
  separate issue on the SealBox repository.

## Rejected alternatives (recorded per DR-086 §4, autonomy = act)

- **Rebase + `--force-with-lease`** (the issue's sketch). Rejected: it rewrites published
  history, orphans review-comment anchors, and is the concurrent-checkout hazard the issue
  itself warns about. The existing pipeline already chose merge-forward
  (`remediate-pr.sh:1292`). A merge commit also isolates the resolution as one reviewable
  commit.
- **Let the agent decide which tier applies.** Rejected: the classifier is a gate, and
  putting it in the model is "trust the model" (constitution). FR-3 and FR-4 are a code
  table.
- **A separate resolution budget.** Rejected: two budgets for one PR can sum to a loop.
  FR-9 shares the existing one.
- **A GitHub Action that resolves on every `main` push.** Rejected for this spec: it adds a
  machinery workflow, runs an LLM with a repository token in reach, and is the eager N²/2
  pattern SPEC-044 Amendment A measured. Detection on push may come later via SPEC-062 FR-1.
- **Resolve conflicting `dlg-approve/*` PRs mechanically.** Rejected: any content change
  breaks the sidecar hash binding (#3036), so a resolution invalidates the very approval the
  PR exists to carry.

## Follow-ups (tracked)

- **DR amending DR-060 §2, plus the SPEC-044 FR-4 and SPEC-062 amendments.** These are
  written once D1 is answered, if A or B. They are not filed by this dispatch, which may not
  run `gh`. ➡️ The approver files them, or asks the next build session to, before
  implementation starts.
- **Swallowed `needs-human-review` write in `escalate_to_human_label`**
  (`remediate-pr.sh:832`, `gh pr edit … || true`). Every escalation in the sweep shares this
  write, not just conflicts. FR-10 requires the resolver path to check it; the other callers
  are an existing invariant-2 concern outside this scope. ➡️ Needs an issue filed (`inbox`);
  this dispatch cannot file one.

## Traceability

- Issue: #525. Related: #181 (branch update when behind, no conflict; its spec is not on
  `main` as of this read), #523 (surfacing), #305 and #188 (the manual resolutions), #3036
  (delegated-approval branches), #3069 and #4078 (merge-turn deferral, witnessed pass),
  #3238 (worktree dependency provisioning).
- Decisions: DR-060 (amended if D1 = A or B), DR-067 (who drives a PR), DR-046 (worktree
  isolation), DR-076 (HITL for irreversible acts), DR-015 (dispatch ships in Execute),
  DR-086 (record rejected alternatives).
- Specs: SPEC-044 (branch-update ownership; FR-4 amended if D1 = A or B; Amendment A),
  SPEC-062 (drain, hold queue, auto-merge eligibility), SPEC-024 (auto-merge decision),
  SPEC-012 (signpost).
