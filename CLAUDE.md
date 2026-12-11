# minspec-monorepo — Project Instructions

## Overview

minspec-monorepo, managed with MinSpec SDD methodology.

## Core tenets

Ranked; every rule in this file must trace to one (`.minspec/constitution.md`; its decision record, the core-tenets record DR-106, was accepted by the founder on 2026-11-28).

1. **Make the founder's job smaller** - minimise human involvement. A human gate names the error only it catches, and is retired once rubber-stamped.
2. **Minimise tokens, counting rework** - spend on ceremony only where it is cheaper than the expected fix.

Tenet 1 wins a conflict unless it costs more than 2% of the weekly budget per decision; then tenet 2 wins and the decision record says so.

## Invariants

These rules must never be violated. All changes must preserve them.

> Summarized from `.minspec/constitution.md` — each line is the invariant's lead sentence. See the constitution for the full text, rationale, and SPEC/DR references; edit invariants there, not here.

1. Core functionality works offline — no network calls without explicit user consent
2. No silent gate — a required or merge-gating check fails visibly, never best-effort: no load-bearing gate signal is written with a swallowed error (`|| true`), a missing or errored witness fails the gate closed and visibly (never silently passes or stops evaluating), and no required check hinges on a single producer that one permission/config gap can disable (provide an independent second witness).
3. MinSpec's blast radius is the project it is installed in — nothing MinSpec ships (extension write, harness file, hook, CI workflow, convention, or prose rule) may change behaviour in a repo, org, or machine-wide config that did not opt in, and the opt-in marker is `.minspec/` at the repo root.

## SDD Methodology

Tasks are classified by **mechanical scope** (blast radius — files, lines, boundaries
touched), not by how hard they are to reason about. The predicted tier is an upward-only
floor: it never lowers ceremony on its own, and you can always raise it.

| Tier | Ceremony | Phases Required |
|------|----------|-----------------|
| T1 | One-sentence spec | specify |
| T2 | Spec + plan | specify, plan |
| T3 | Full spec cycle | specify, plan, tasks, implement |
| T4 | Complete ceremony | all phases |

## Naming waves, phases, and batches

Never refer to a group of work by a bare number.

- **Name what you coin.** A wave, batch, or group you invent gets a descriptive name ("the mechanical-bugfix wave"), never "Wave 1".
- **Gloss what is predefined.** When an identifier is fixed and numeric (`Phase 2`, `Slice 3`, `T3`), append a short reminder of what it covers the first time it appears in any response, doc, issue, PR, or commit — e.g. "Phase 2 (Public-ready — polish)".

A bare number makes the reader stop and look it up; a two-word gloss costs nothing.

## Human action items — mark them, then repeat them

Anything waiting on the human — a decision, a credential, a manual step, a merge — is invisible unless it is marked. One marker, two places.

- **Inline, the moment it arises.** Prefix the line with ➡️ mid-turn, where the need appears; never hold it back for the end.
- **Again at the end of every turn.** Close the response with a `**Your turn**` block repeating every still-pending item, one ➡️ line each. Nothing pending → omit the block; an empty one teaches the reader to skip it.
- **The heading carries no ➡️.** Only action items do, so the number of arrows equals the number of things waiting on the human — countable at a glance, with no off-by-one from the title.
- **Reserve ➡️ for this.** Never decorate ordinary prose with it, so scanning for ➡️ never returns a false hit.
- **Cite a pull request by number, not by URL.** Write `#1231 short title`. A bare
  `https://` link always opens a browser, which throws the reader out of the editor
  they are working in; a number is resolved in place by the editor's own pull-request
  integration. Say the state you already observed alongside it, so the reader can
  decide without opening anything at all.
- **Give each item a reply key.** One or two characters, restated on the line every turn so the human never scrolls back to find one: `m` merge · `c` close · `d` diff/details · `r` re-review · `s` skip.
- **A key names what the agent does on receipt.** Agent-performed actions keep the existing form (`m` merge, `r` re-review, `d` diff). When only the human can act (closing a tab or session, a purchase, a command in their own terminal, an `--admin` merge keystroke, a click in an editor UI), state the step plainly and make the key a done-signal that names what the agent does when it arrives, e.g. `tell me x once you have closed it - I will drop it from the queue and stop re-asking`. A done-signal must state the consequence; without it the reader cannot tell why they are typing a letter.
- **Every choice carries a recommendation and its cost.** When an item asks the human to *decide*, name the option you recommend and, in the same breath, the primary downside or risk of the option you are recommending. A menu with no recommendation hands the analysis back to the human; a recommendation with no stated cost is advocacy, not advice. Mark it `(rec)` on the option and follow with one clause naming what it costs. This applies wherever a decision is put to a human — the `**Your turn**` block **and** the body of any issue, PR, or DR that asks them to choose.

The same block lists every pull request this session opened that is still unmerged — its number, the gate state already observed this turn, and its keys:

```
**Your turn**
➡️ #1231 dispatch env scrub — ai-review:pass · needs-review — `m` merge · `c` close · `d` diff
➡️ Name the new hook — `a` agent-context **(rec)**, matches the existing `agent-` prefix but reads oddly for session-scoped state · `b` session-context
```

Report the state you already observed; re-reading it from the git host is ordinary tool use, never a requirement, and MinSpec itself makes no network call.

## Merge asks in THIS repo - a single funnel (minspec-monorepo only)

A session here never offers `m` merge on its own pull request: report the observed state and stop (keys: `c` close, `d` diff, `r` re-review). Your job is unchanged - drive your PR to greenlit, then stop.
Full rule, rationale and the stopgap caveat (#2056): `docs/claude-md-details.md#merge-funnel`; funnel spec: SPEC-044 FR-4b.

## Workflow files are founder-push only

An agent cannot push any change under `.github/workflows/` (no `workflows` permission, by design). Commit the fix on a branch and hand the push to the founder as one step. Detail: `docs/claude-md-details.md#workflows-permission-boundary`; DR-097, DR-103.

## Commands and locations

MinSpec is a **VS Code extension, not a CLI.** Every command runs from the Command Palette
(`Ctrl/Cmd+Shift+P`, type "MinSpec:") — never write, suggest, or attempt a `minspec` shell
command. The palette lists its own entries. Specs live in `specs/`, decisions in
`docs/decisions/`, the constitution at `.minspec/constitution.md`, everything else is configured
in `.minspec/config.json`.

## Project Overview

Monorepo for two VS Code extensions + extension pack:

| Package | ID | Domain | Status |
|---|---|---|---|
| `packages/minspec` | `aiclarity.minspec` | minspec.dev | SDD Implement phase |
| ↪ split out → **`AIClarityAU/scroogellm`** (private) | `aiclarity.scroogellm` | scroogellm.com | Own repo per DR-027; shelved as a product — see SDD Phases below |
| `packages/shared` | `@aiclarity/shared` | — | Tier-0 shared: contract types (no vscode/network). Classifier engine still lives in `packages/minspec/src/lib/classifier.ts` — DR-014's move to here is `status: proposed`, not executed (tracked: #54) |
| `packages/extension-pack` | `aiclarity.minspec-pro` | — | References both |

## Scrooge Model-Fit Advisory

On a genuine model/task mismatch in a short session, end the response with one italic line advising how to start the NEXT session (never a mid-session switch, #2734); otherwise stay silent.
Format, direction-neutrality and limits: `docs/claude-md-details.md#scrooge-model-fit-advisory`.

## Session Scope Protocol

Declare at session start:
```
Session scope: [one sentence]
Project: minspec / scroogellm / shared / infra
Type: bug / feat / explore / plan
```

### Triage Rules

0. **Root cause before fix.** Never rush into fixing an issue. Always identify root cause first — even for off-topic issues that get parked. Park ≠ skip the diagnosis.
1. **Topic drift → GitHub issue, do not act.** File on the relevant repo with `inbox` label, report URL, continue original scope.
2. **Scope-expansion triggers.** When the in-scope request contains any of these verbs, confirm before implementing — they almost always hide new scope:
   - "integrate with X" (≠ "detect X")
   - "also support X" / "include X too"
   - "expand to X" / "extend to X"
   - "and X" tacked on as a follow-up to an already-defined scope
   - "make it work with X" where X is a system not previously named
   Default action: confirm with user OR park as separate issue. Do NOT silently expand.
3. **Detection ≠ integration.** Reading a signal (filesystem existence, extension presence) is small. Acting on it (custom commands, exports, bidirectional sync) is a new feature surface. Treat them as separate work items.

## SDD Phases (current state)

MinSpec is at **Implement** phase. Work from `specs/minspec/tasks.md`.

ScroogeLLM was split into its own **private** repo (`AIClarityAU/scroogellm`, `~/code/scroogellm`) per DR-027, and is now **shelved as a product** (scrooge DR-021, accepted 2026-08-01) — only the measurement instruments (tee-proxy, shadow classifier, safe-cut, scrooge-delegate) stay live; no Specify-phase product work, no billing/GTM. Do any scrooge work in that repo, not here. Note: scroogellm keeps its OWN local DR register (independent of this repo's); DR-007/010 were imported there with their original numbers.

**Solo mode (DR-075/DR-076, accepted 2026-08-01):** MinSpec is a solo-first personal tool; open-source as a gift (no publish deadline); team mode parked behind a future `mode: solo | team` profile. Ceremony: keep model-defending gates (hashes, validators, RCDD hook, ai-review gating merge, T0-first); HITL only for T3/T4 spec reading + irreversible acts. Implementation: #1169.

## Traceability Convention

Issues = what needs doing. DRs = why we chose this approach. Commits = what changed. Don't
consolidate — link, bidirectionally: issue→DR (rationale) and DR→issue/spec (materialization).

- **Commits** reference issue: `feat(#N): description` or `fix(#N): description`
- **DRs** reference triggering issue: `Triggered by: #N` in body
- **Issues** reference DR if one exists: link in issue body
- **Sub-issues** reference parent DR: `See DR-NNN for design rationale`
- **DRs materialize their follow-ups (DR-023):** every DR carries a `## Follow-ups (tracked)`
  section; each actionable item it surfaces links a `SPEC-NNN` or a GitHub issue `#`. Forward
  rule — when writing a DR, materialize every follow-up not covered by a spec: **file an issue
  only if it would change a decision within 30 days**; otherwise add one dated line to
  `docs/backlog.md` and cite it as `backlog: <line text>` (DR-023 amendment 2026-10-17,
  proposed; queue item ctg change 4). Prose-only consequences are a leak. `None` is a valid,
  explicit answer.

### Cross-project & paragraph references — carry the code (DR-053)

Per-repo-local ids stay **unprefixed** (DR-027 separate registers): inside a repo, a bare `SP1`
/ `DR53` / `EP10` / `#500` always means *this* repo's. A reference that **spans projects** — a minspec DR
citing a scrooge spec, say — carries the target project's code from
`.minspec/project-prefixes.md`, so the ref is unambiguous out of context.

**DR-053 v2 (accepted 2026-07-14) — paragraph-addressable, slash-joined, no-pad.** Every
referenceable item (approvable *and* its typed paragraphs/rows) has an id of up to three
segments that **elide** left-to-right when context implies them:

- `PROJECT / APPROVABLE / PARAGRAPH` — `MIN/SP19/FR3` (cross-project),
  `SP19/FR3` (intra-project), `FR3` (intra-document), `MIN/SP19` (the approvable itself).
- **PROJECT** = 3 uppercase letters (`MIN`/`SCR`/`SEA`/`MMO`). **APPROVABLE** =
  `SP`/`DR`/`EP`/`PR`/`IS` + number, no leading zeros. **PARAGRAPH** = a type code
  (`FR OQ R AC INV AL CR CQ FU M G RD DV`) + number (see DR-053 §3 for the table).
- Store the **fullest unambiguous form for the scope**; elision is display-only.

> **Transition.** DR-053 v2 is accepted but not yet shipped: the corpus is unmigrated and `project-prefix` still emits the v1 dash grammar until #679 and #681 land; write refs in whichever form is clearest and don't mass-rewrite. Detail: `docs/claude-md-details.md#dr-053-transition`.

An **unknown** code is advisory — the assistant suggests one (`suggestPrefixDeterministic` is
the offline Tier-0 default) and offers to add a row; **never** a hard failure. The deterministic
reader/resolver is `@aiclarity/shared`'s `project-prefix` module (`parsePrefixTable` /
`resolveRef` / `formatCrossRef`).

## Evidence Discipline — status claims (RCDD / DR-003)

Before writing **"implemented / done / built / works / shipped"** about a feature into any
artifact (spec, DR, README, comment), verify the **authoritative** signals, not proxies:

- ✅ the feature's **code** — grep/read the actual implementation; cite `file:line`.
- ✅ the owning spec's **`status`** field — `done`/`implementing`, not `specifying`.
- ❌ **NOT** evidence: a file or spec *exists*, a commit *subject* mentions it, an
  issue is *closed*. **Artifact-existence ≠ feature-existence.**

If unverified, write the honest state ("specified, not built" / "planned, #NN"). In a
*never-wrong* product a false "implemented" is the worst defect — it makes the signpost lie.
(Earned 2026-06-01, when SPEC-002 called SPEC-014's review webview "implemented" while it
was `specifying`, zero code; deterministic backstop tracked as an issue, sibling to #47.)

**Sibling rule — root cause ≠ bad-state restatement (RCDD, DR-003 addendum).** A *description
of a bad state* ≠ its *root cause*. "Frontmatter field is missing" is a symptom; the cause is the mechanism that produced it **plus**
the gate that should have rejected it. A pure data/config fix is a tell that the gate is missing
— fix the gate too (see DR-003 Phase 4 asymmetry check). Earned 2026-06-01 on SPEC-004's missing `epic:`,
first "fixed" by a data edit alone when the real defect was `validateSpec` flagging dangling
refs but not missing ones.

**Mechanism claims need the same bar (widened 2026-07-29, #1051).** The above covers one claim
family — *"is this feature built?"* — not *"how does the system behave?"* A statement about
behavior — "editing `status:` stales the approval", "the validator requires Z", "only #N tracks
this", "this is N specs", "a hash cannot change without a content change" — is not licensed by a
plausible inference from a true adjacent premise, even when every one of those examples was.
Cite the code (`file:line`) or the computed value. `npm run facts` (#1050) answers the common
ones in seconds; artifact prose is not a citation, because prose can be wrong (#1049). The
generalisation of *artifact-existence ≠ feature-existence* is **plausible-inference ≠
observation**. Every example above was a real failure refuted in seconds: editing `status:` does
**not** stale the approval (canonicalization strips it); "only #N" was refuted by one open PR,
#960; "6 specs" by one grep, #898; the hash claim was the ai-review false block, #1029.

When a claim is inferred rather than checked, say so in the same sentence ("I believe X,
unverified") so a reader knows which claims to spot-check — an unmarked declarative reads as
verified. This rule is itself prose, so it is model-trusted and will drift (constitution's
*"enforce, don't trust the model"*); #1049 removes the false premise this class reads from and
#1050 makes checking cheap enough that guessing has no upside.

## Agent Dispatch (Tier-Gated HITL)

The `scripts/` dispatch below is the **dev-time** path for building this monorepo. Productized,
agent dispatch does NOT ship inside MinSpec (Tier 0 / air-gapped) — it ships as a separate third
"Execute" extension (`aiclarity.agent-execute`, Tier 1). DR-015 packaging, DR-004 tier model,
DR-008 dispatch security.

Triage agent auto-dispatches T1-T2 issues (`agent-ready`). T3-T4 get `needs-review` — human approves spec/plan before agent starts. Per SDD FR-2: Clarify phase required for T3-T4.

**Who closes Clarify on a T3 spec** (DR-123, accepted: the founder decision from runner queue
item clarsel, 2026-11-17, in a committed record because a queue item alone cannot carry
consent). An agent's recorded pick of the option
the spec marks recommended closes that question. The pick is written in the "answered, not
ratified" form from #3399 (Clarify settled on 23 specs): a `Recorded selection:` line that
names the (rec) option and says an agent copied it and no human chose it. When every question
carries one, `phases.clarify: done` is a true claim, and approving the spec ratifies the picks.
Reviewers do not block `clarify: done` because the picks are agent-recorded or because the text
says the approver may change them. They still block it when a question has no recorded
selection, names no recommended option, or the spec's own text keeps it open on purpose
(SPEC-225 for the founder, SPEC-255 until a new DR). Which phase field records a closed
Clarify is SPEC-320's open question (#3414); SPEC-320 Decisions item 2 already records that its
validator will refuse the `specify: in-progress` pair (see below). This rule settles only who closes it. This decision covers T3 only; it is not a delegation (#3411).

**Interim tolerance for the `specify: in-progress, clarify: done` pair.** SPEC-320 (Clarify-done
freeze) records that its validator rule will refuse this pair once built. Until that rule ships,
reviewers do not block a spec pull request for carrying the pair. No spec on main carries it
today (checked on main 13e7bb28: none of the 28 specs at `specify: in-progress` has `clarify: done`); spec pull requests drafted before the rule ships may. The current cases are #3800
(SPEC-311, accept amendment in accepted DR) and #3801 (SPEC-305, symmetric prose-link linter).
The tolerance ends when
SPEC-320's validator rule merges, not when SPEC-320 is approved. Nothing here approves a spec
or changes what approval sets.

Roles: `scripts/roles/` — triage, dev, architect, security, reviewer.
Dispatch: `scripts/dispatch-issue.sh <N>` — reads `role:X` label, loads role prompt.
Triage: `scripts/triage-inbox.sh [N]` — processes inbox issues.

## Deploy and test

VS Code extensions **do not auto-deploy** — packaging and publishing are manual, so the standing
"deploy after every commit" rule does not apply here. Scripts are in `package.json` (`npm test`
/ `lint` / `build` / `validate`; `npm run package` in `packages/minspec` emits the .vsix).
**Always rebuild the .vsix yourself** rather than handing the command over — a stale install
silently disables shipped gates.

## Pre-Commit Checks

Founder decision minoff1211 (2026-12-11): only the free safety guards run at commit time,
on maintained tools where one exists. They are listed in `.pre-commit-config.yaml`;
`core.hooksPath=.githooks` (set by `npm install` → `prepare`) runs them through the
pre-commit framework when it is installed, and directly when it is not.

1. **Secret scan** - the official gitleaks hook on the staged changes. Skip once (rare):
   `SKIP=gitleaks git commit ...` (`SECRET_GATE_OFF=1` still works). The CI witness is
   `.github/workflows/secret-scan.yml`.
2. **No commit on `main`** - pre-commit-hooks `no-commit-to-branch`. Skip once (rare):
   `SKIP=no-commit-to-branch git commit ...` (`MINSPEC_ALLOW_MAIN=1` still works).
3. **RCDD root-cause gate (DR-003)** - `.githooks/commit-msg` rejects any
   `fix:`/`fix(scope):`/`fix!:` commit whose body lacks a `Root cause:` line. Intentional
   bypass: `RCDD_GATE_OFF=1 git commit ...`

4. **Scratch / rescue push guard (#3100)** - `.githooks/pre-push` refuses pushing
   `.scratch*/` session files or creating a `rescue/*` ref on this public origin. Kept as a
   safety guard; bypass: `MINSPEC_ALLOW_SCRATCH_PUSH=1 git push ...`

The rest of the pre-push hook and the spec, decision-record, approval-race, lockfile,
symlink and generated-template commit gates were removed by the same decision; CI still runs its own
checks, and the independent AI review (`.github/workflows/ai-review.yml`) is unchanged.

## Decision Register

All architectural decisions → `docs/decisions/DR-NNN.md`. See `docs/decisions/INDEX.md`.

**This project keeps its OWN local register, sequential from `DR-001`.** It does NOT share the
global parent register at `~/code/mmo-platform/docs/decisions.md` (currently ~DR-360). That
parent "next sequential number, all projects" rule does **not** apply here — it is overridden by
this project-local register.

- **Next number: do not compute it from the files on disk.** `max(existing DR-NNN in
  docs/decisions/) + 1` counts only decisions that have already merged, so two records
  authored while the other is in flight both pick the same id and collide (#1226 –
  DR-077 claimed twice by two open PRs; #754 – concurrent creation collides). The
  MinSpec ext (**MinSpec: Create Architecture Decision Record**) writes the standard
  template and picks that same highest-on-disk-plus-one: it is Tier 0 and makes no
  network call (invariant 1), so its number is a starting draft, not the answer.
- **Take the number from the collision gate.** `scripts/check-dr-id-collision.ts`
  reports `Next free id` as the max across the base branch **and every open pull
  request**, plus one (`scripts/lib/dr-id-collision.ts:369`), and prints the renumber
  steps when the id it finds is already taken. It runs on every pull request, with no
  `paths:` filter. It is **advisory, not gating** – `dr-id-collision` is not in `main`'s
  required-check set, so it reports a collision without stopping the merge. Read its
  output.
- **For reviewers: an id ABOVE the highest `DR-NNN` on disk is EXPECTED** whenever
  another decision is in flight, and is never on its own a defect. Open pull requests
  are invisible from a base checkout, which is all a network-less review sees, so a gap
  is evidence about what has merged, not about whether the id is right. The fatal case
  is a DUPLICATE id, which *is* checkable from the diff.
- A DR carrying a parent-register number (e.g. `DR-012`, from
  `~/code/mmo-platform/docs/decisions.md`) is a convention error – renumber it to the id
  the collision gate reports and update all references.

## Repo Mapping (Parking Lot)

| Topic | GitHub repo |
|---|---|
| MinSpec extension / SDD tool | `AIClarityAU/minspec` |
| ScroogeLLM extension / proxy | `AIClarityAU/scroogellm` (private; split from monorepo per DR-027) |
| SealBox / agent-execute extension | `AIClarityAU/sealbox` (public; `~/code/sealbox`) |
| Shared infra / cross-project | `harvest316/mmo-platform` |
