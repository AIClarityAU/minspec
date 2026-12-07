---
id: SPEC-499
type: requirements
status: planning
tier: T3
product: minspec
epic: EPIC-006  # Trust, Consent & Supply Chain - a moveable action tag is a supply-chain hole in this repo's own CI
aspects: [supply-chain, github-actions, sha-pin, ci, no-silent-gate, enumeration-drift, workflows-permission-boundary]
relates_to: [DR-005, DR-097, DR-103, "#1892", "#1886", "#1144", "#1793"]
# The Plan phase settles exactly where the gate lives (DQ-4 changes it). Declared now only
# for the files every answer touches.
implements: [.github/workflows/ci.yml, .github/workflows/supply-chain-daily.yml, .github/workflows/dr-id-collision.yml, .github/workflows/deploy-sites.yml, packages/minspec/tests/managed-region-templates.test.ts]
phases:
  specify: done
  clarify: done
  plan: in-progress
  tasks: pending
  implement: pending
---

# SPEC-499: Every action reference in every workflow file is pinned to a commit SHA, and a gate keeps it that way

> **SPEC ONLY.** The dispatch that wrote this spec built nothing. A human reads it, answers
> **Decisions needed (Clarify)**, and approves it through the normal spec-approval gate
> before any code or workflow file changes. No DR is minted: every choice here can be
> undone in under a day (the DR-359 filter). Removing a test or re-tagging a ref is a
> one-commit revert.

Materializes **[#1892](https://github.com/AIClarityAU/minspec/issues/1892)**: *"25
tag-pinned action refs remain in non-managed workflows, and no gate covers them (the #1144
SHA-pin test sees only managed templates)."* Follow-up from PR #1793 (minspec-validate SHA
pin). Overlaps **#1886** (ready-to-merge.yml tag pins). See DQ-1.

## Problem

There are two defects. The second is the root cause.

1. **State.** Several `uses:` references in `.github/workflows/` name a moveable tag
   (`@v4`, `@v5`, `@v7`) instead of a 40-character commit SHA. Whoever controls the tag
   can change the code those jobs run without any change in this repo.
2. **Mechanism (missing gate).** The only SHA-pin check is the #1144 test,
   `packages/minspec/tests/managed-region-templates.test.ts:546`. It enumerates
   `MANAGED_REGION_TEMPLATES.filter(t => t.outputPath.endsWith('.yml'))` (line 562), so it
   only sees workflow templates MinSpec ships to adopters. It never reads the repo's own
   `.github/workflows/*.yml`. If someone adds `uses: foo/bar@v1` to `ci.yml` tomorrow, CI
   stays green. Pinning the files by hand without widening the gate repeats what RCDD calls
   a data-only fix (DR-003 addendum).

### Measured state

Measured on `main` @ `5573b44c` (2026-12-04) with `grep -n "uses:" .github/workflows/*.yml`,
keeping refs that do not match `@[0-9a-f]{40}`. The issue's counts were taken on PR #1793's
head and have since drifted. These counts supersede them:

| Workflow | Tag-pinned refs | Lines |
|---|---|---|
| `ci.yml` | 18 | 40, 72, 74, 144, 158, 160, 262, 272, 274, 290, 292, 347, 349, 354, 377, 389, 391, 406 |
| `supply-chain-daily.yml` | 4 | 39, 43, 48, 145 |
| `dr-id-collision.yml` | 2 | 53, 55 |
| `deploy-sites.yml` | 1 | 38 |
| `ready-to-merge.yml` | 3 | 184, 270, 278 (#1886 scope; see DQ-1) |
| **Total** | **28** | |

The other nine workflow files have zero tag-pinned refs. Either they SHA-pin every ref or
they have no `uses:` lines.

**Distinct tag refs and whether the repo already has a vetted SHA for them:**

| Ref | Vetted SHA already in repo? |
|---|---|
| `actions/checkout@v5` | yes: `93cb6efe18208431cddfb8368fd83d5badbf9bfd # v5.0.1` (4 uses, e.g. `ai-review.yml`, `secret-scan.yml`, `minspec-validate.yml`) |
| `actions/setup-node@v4` | yes: `49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0` (4 uses) |
| `actions/setup-go@v5` | no |
| `actions/upload-artifact@v4` | no |
| `actions/github-script@v7` | no (only `ready-to-merge.yml`) |
| `JamesIves/github-pages-deploy-action@v4` | no |

### Why the third-party ref matters most

`ci.yml:262` runs `JamesIves/github-pages-deploy-action@v4`, the only action from outside
the `actions/*` org. It runs on `push` to `main` (`if:` at line 261) to publish badges to the
`badges` branch. `ci.yml` sets `permissions: contents: write` at **workflow** level (lines
16-17). So whoever controls that tag can run code on `main` with a token that can write to
the repo's contents.

**A correction to the issue.** The issue says `dr-id-collision.yml` hosts a required check.
CLAUDE.md ("Decision Register") says `dr-id-collision` is advisory and not in `main`'s
required-check set. I have not checked this against the live ruleset (no network on this
dispatch). Neither reading changes the requirements: the gate covers every workflow file,
required or not.

## Functional requirements

- **FR-1 - Pin every remote ref.** Every `uses:` value in `.github/workflows/*.yml` that
  names a remote action or reusable workflow (anything not starting with `./` or `../`)
  ends in `@` plus 40 lowercase hex characters. This applies to every file in the
  measured-state table, subject to DQ-1 for `ready-to-merge.yml`.
- **FR-2 - Reuse vetted SHAs where they exist.** `actions/checkout@v5` and
  `actions/setup-node@v4` are re-pinned to the SHAs already in the repo (table above). This
  adds no new unvetted hash.
- **FR-3 - Resolve new SHAs from upstream, at the right commit.** The four refs that have
  no in-repo SHA (`setup-go`, `upload-artifact`, `github-script`, `JamesIves/...`) are
  resolved by the implementer, with network access, to the commit the upstream **release
  tag** points at in the action's own repository. Do not use a branch head, and do not use
  a SHA copied from a fork. GitHub resolves `owner/repo@<sha>` across the whole fork
  network, so a commit that exists only in a fork still runs (the "imposter commit"
  problem). The PR records, for each new SHA, the tag and repo it was resolved from.
  This is dev-time work on this repo. MinSpec the product makes no network call, so
  invariant 1 is untouched.
- **FR-4 - Version comment.** Each pinned ref carries a trailing `# vX.Y.Z` comment naming
  the release the SHA was taken from, matching the existing in-repo form. Whether the gate
  enforces the comment is DQ-2.
- **FR-5 - Repo-wide gate.** An automated check fails when any remote `uses:` ref in this
  repo's workflow files does not match FR-1. It gets its file list by **listing**
  `.github/workflows/` (every `*.yml` and `*.yaml`), never from a hand-kept list or from
  `MANAGED_REGION_TEMPLATES`. A new workflow file is covered with no edit to the gate. If
  `.github/actions/**/action.y*ml` composite actions ever exist, the gate scans their
  `uses:` lines too.
- **FR-6 - The gate fails closed and loudly (invariant 2).**
  - **Matcher control.** A fixture holding both step forms (`- uses: x` and
    `uses: x` in block form), a local `./` ref and a `run:` line containing the text
    `uses:` must yield exactly the expected refs. This is the same pattern as the #1144
    control at `managed-region-templates.test.ts:597`.
  - **Non-vacuity control.** The gate asserts it read at least one workflow file and
    matched at least one remote `uses:` ref. If either count is zero, the gate fails. It
    must not pass because it looked at nothing.
  - **Unrecognised forms fail.** A quoted ref (`uses: "a/b@v1"`) is judged after the
    quotes are stripped. A `docker://` ref must be pinned by `@sha256:<64 hex>` digest. A
    `uses:` value the matcher cannot classify is a failure, never a skip.
  - **Failure message.** It names the file, the line number and the offending ref, so the
    fix is mechanical.
- **FR-7 - No silent carve-outs.** Any file temporarily exempt from the gate is listed by
  name in a known-debt set and run as an expected failure (`it.fails`), as #1144 does with
  `KNOWN_DEBT` (`managed-region-templates.test.ts:584`). It is never filtered out. When
  this spec is done, the set is empty for `.github/workflows/`.
- **FR-8 - Keep the managed-template gate.** The #1144 test stays. It checks the
  **embedded** template copies that ship to adopters, which can drift from the repo's own
  files. When `ready-to-merge.yml` is re-pinned (DQ-1), its embedded copy is regenerated
  with `scripts/gen-ci-templates.mjs`, and `ready-to-merge-workflow` is removed from that
  test's `KNOWN_DEBT`. Otherwise `it.fails` flips to an unexpected pass and goes red, which
  is the intended tripwire.
- **FR-9 - Workflow-permission boundary.** Changes under `.github/workflows/` are
  founder-push only (DR-097, DR-103). The implementing agent commits on a branch and hands
  the push to the founder as one step. The gate and the pins land so `main` is never red
  (DQ-3).

## Acceptance criteria

- **AC-1.** On the implementing branch, a scan of `.github/workflows/` (and
  `.github/actions/`, if present) finds zero remote `uses:` refs that are not SHA-pinned.
  The PR body quotes the command and its output, including a count, so an empty result
  cannot be confused with an error.
- **AC-2.** Each of the 28 refs in the measured-state table (or 25 if DQ-1 leaves
  `ready-to-merge.yml` to #1886) is pinned. `checkout` and `setup-node` use exactly the two
  SHAs named in FR-2.
- **AC-3.** For each newly introduced SHA, the PR names its upstream repo and tag (FR-3).
- **AC-4 (red-then-green).** Adding `uses: actions/checkout@v5` to any workflow file makes
  the gate fail and names that file and line. Adding a brand-new workflow file holding a
  tag ref also fails, with no edit to the gate (FR-5 enumeration). The PR records both
  mutations and their outputs.
- **AC-5 (non-vacuity).** Pointing the gate at an empty directory, or making the matcher
  match nothing, fails the gate (FR-6).
- **AC-6.** The #1144 managed-template test still passes, with `KNOWN_DEBT` updated as FR-8
  requires.
- **AC-7.** `npm run validate`, `npm run lint` and the CI test job pass on the merged
  result.

## Invariants this change must not break

- **Invariant 1 (offline).** The gate is a pure read of files on disk. It makes no network
  call and does not try to resolve tags to SHAs. Tag lookups happen only at authoring
  time, by a person or agent with network access (FR-3).
- **Invariant 2 (no silent gate).** FR-6 and FR-7. The gate never passes having checked
  nothing, never skips a form it does not understand, and never hides an exemption.
- **Invariant 3 (blast radius).** The gate inspects **this repo's own** workflow files. It
  is a dev-time test and nothing about it ships in the extension or is scaffolded into an
  adopter's repo. Whether adopters should get a similar check is a separate feature,
  outside this spec.

## Out of scope

- **Dependabot / Renovate for the `github-actions` ecosystem.** No `.github/dependabot.yml`
  exists today. Automated bumps would cut the recurring cost DQ-2 describes, but they are a
  new outward-facing service and a separate decision. See DQ-5.
- **Narrowing `ci.yml`'s workflow-level `contents: write` to job level.** This is a real
  hardening gap (see "Why the third-party ref matters most"). It is a different property
  from pinning. See DQ-5.
- **Checking, offline, that a SHA matches its version comment.** This cannot be done
  without network access. FR-3 makes it an authoring-time duty instead.

## Decisions needed (Clarify)

- **DQ-1 - Fold #1886 (ready-to-merge.yml pins) into this spec?**
  - `a` **Fold it in (rec).** It is the same property and the same gate, and FR-8's
    `KNOWN_DEBT` edit has to happen in the same change anyway. Otherwise the repo-wide
    gate needs its own carve-out for `ready-to-merge.yml` until #1886 lands. Cost: this
    PR also has to regenerate the embedded `ci-review-templates.ts`, so it touches a
    machinery file that needs a human `--admin` merge.
  - `b` Leave it to #1886. The repo-wide gate then lists `ready-to-merge.yml` under
    FR-7's known-debt set until #1886 merges.
  **Recorded selection:** `a`, fold #1886 in - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **DQ-2 - Does the gate require the `# vX.Y.Z` comment?**
  - `a` **Require it (rec).** Without it, a bump PR's diff is two opaque hex strings and a
    reviewer cannot see which release was taken. Cost: every bump must carry the comment
    or CI goes red. This adds to the recurring cost the issue describes: every action
    upgrade needs a network lookup of the SHA by whoever does it.
  - `b` Pin only. The gate is less noisy, but bumps cannot be reviewed from the diff alone.
  **Recorded selection:** `a`, require the `# vX.Y.Z` comment - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **DQ-3 - How the pins and the gate land without turning `main` red.**
  - `a` **One PR, founder-pushed (rec).** The workflow edits make it founder-push only
    anyway, and adding the gate together with the pins means the gate never sees an
    unpinned state. Cost: one larger founder-push step, and the whole change waits on it.
  - `b` Two PRs. The agent lands the gate first with every affected file in `KNOWN_DEBT`
    (`it.fails`), then the founder pushes the pins and empties the set. The gate starts
    protecting new files sooner, but it takes two merges and an intermediate state that
    is mostly carve-outs.
  **Recorded selection:** `a`, one PR, founder-pushed - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **DQ-4 - Scope: pin everything, or only the third-party action?** (the issue's own
  alternative)
  - `a` **Pin every ref and gate every file (rec, matches the issue's rec).** This closes
    the mechanism, not only today's instances. Cost: the recurring upgrade tax in DQ-2,
    on every first-party `actions/*` bump as well.
  - `b` Pin only `JamesIves/github-pages-deploy-action`, and make the gate reject tag refs
    only for owners outside `actions/*`. This costs less to maintain, but the jobs on
    `ci.yml`'s workflow-level `contents: write` token still run moveable first-party tags.
  **Recorded selection:** `a`, pin every ref and gate every file - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
- **DQ-5 - File the two out-of-scope items as issues?** These are Dependabot for
  `github-actions`, and job-scoped `permissions` in `ci.yml`.
  - `a` **File both as separate issues (rec).** Each one would change a decision within 30
    days (DR-023 filing rule): Dependabot changes DQ-2's cost, and the permission scope
    changes how much the third-party pin matters. Cost: two more open issues to triage.
  - `b` Add one dated line each to `docs/backlog.md`. This adds less to the queue, but
    neither item gets a tracker.
  **Recorded selection:** `a`, file both as separate issues - the recommended option, copied by an agent, not chosen by a human (founder decision, queue item clarsel, 2026-11-17; DR-123). Approving this spec ratifies it.
