---
id: SPEC-480
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-006  # Trust, Consent & Supply Chain
relates_to: [SPEC-060, SPEC-135, SPEC-417, SPEC-406, DR-074, "#357", "#1439", "#1504", "#1527", "#2203"]
implements: [packages/minspec/src/lib/local-build-skew.ts, packages/minspec/tests/local-build-skew.test.ts]
affects: [packages/minspec/src/extension.ts]
phases:
  specify: done
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# SPEC-480: Say so when this checkout holds a MinSpec build that the editor is not running

Issue: [#357](https://github.com/AIClarityAU/minspec/issues/357). **Specification only - no
code is authorised by this document.**

## In plain terms

You rebuild MinSpec but do not reinstall it, and the editor keeps running the old code with
the same version number. Part of this is now covered: a warning when the installed build is
behind the checkout's commits (shipped), and automatic build and install of main
(specified in SPEC-135, not built). Neither notices a **local** build, from uncommitted or
unmerged work, that never got installed. This adds one status-bar item for that case, in
MinSpec's own checkout only. Cost: one more signal to maintain, for a case only someone
developing MinSpec can hit. Riskiest assumption: that this case still happens often enough
to be worth building. Decision D1 asks you exactly that.

## Context (read from the tree at `8482b0c9`)

### What #357 asked for, and where each part stands

| #357 proposal | State |
|---|---|
| Bump `version` on every packaged change, with a gate | SPEC-060 FR-4 (version-bump gate), not built, tracked as #1504. SPEC-406 covers shipped template content. Not repeated here. |
| Warn when the dev build is newer than the installed one | **Partly covered.** The commit-ancestry warning is shipped (SPEC-060 FR-3). The local-build case is not; it is this spec. |
| A "Reinstall Dev Build" command | Not specified anywhere I searched. SPEC-135 automates install for main instead. See D3. |

### The gap

- `detectBuildSkew` (`packages/minspec/src/lib/build-provenance.ts`) compares the running
  build's commit stamp with the checkout's `HEAD`. It returns `current` as soon as the two
  are equal. It never reads the checkout's built bundle.
- A build from uncommitted work is stamped `<HEAD>-dirty`
  (`scripts/build-extension.sh`). Two different dirty builds on one commit carry the same
  stamp, and a clean install at `HEAD` reads `current` while a newer dirty build sits in
  `packages/minspec/out`.
- The advisory shows only the `stale` verdict, so a build from a commit that is not an
  ancestor of `HEAD` is silent too (`surfaceBuildSkewAdvisory`,
  `packages/minspec/src/extension.ts:847`).
- SPEC-135 FR-6 builds only from clean commits on the default branch, and its FR-17
  compares a window with what its updater installed. A hand-built local bundle is outside
  both.
- The advisory's dogfood test is `.minspec/constitution.md` exists
  (`extension.ts:854`), which is true of every initialised project. SPEC-060 DQ-4 records
  this. The new check must not reuse it.

**Root cause (#357):** a build and an install are separate acts, and nothing compares the
bundle one produced with the bundle the other left running. The version string and, for
local work, the commit stamp can both be identical across the two.

### Measured: bytes are a usable identity

On 2026-12-03, two runs of `scripts/build-extension.sh` on one unchanged tree gave
bit-identical bundles (sha256 `68890e19…`). Adding `--sourcemap` (what `watch` does)
appended one trailing `//# sourceMappingURL=` line. **Not measured:** whether the same
commit built in a different directory, or with a different `node_modules`, gives the same
bytes (AC-7).

Function names do not survive minification, so searching the bundle for a symbol is not a
staleness check (noted on #357). Hashing the whole file does not depend on names.

## One-sentence scope

In MinSpec's own source checkout, show in the status bar when the checkout's built bundle
differs from the bundle this window is running.

## Terms

- **Running bundle** - the content of the extension's entry file, as read when this window
  activated.
- **Installed bundle** - the content of that same file on disk now.
- **Checkout bundle** - `packages/minspec/out/extension.js` in the open workspace folder.

## Functional requirements

- **FR-1 (where it applies).** The check MUST run only for a workspace folder that has
  `.minspec/` at its root **and** whose `packages/minspec/package.json` names publisher
  `aiclarity` and name `minspec`. Elsewhere it reads nothing further, watches nothing and
  shows nothing.
- **FR-2 (identity is content).** Bundles MUST be compared by a hash of their content,
  after removing a trailing `sourceMappingURL` line. Version string, modification time and
  symbol names MUST NOT decide the result.
- **FR-3 (capture at activation).** The running bundle's hash MUST be taken once, at
  activation, so that a later reinstall over the same folder cannot change what the window
  believes it is running.
- **FR-4 (results).** The check MUST yield exactly one of:

  | Result | Condition | Shown |
  |---|---|---|
  | `same` | checkout equals running | nothing |
  | `reload` | checkout differs from running and equals installed | "installed, reload to use it" |
  | `not-installed` | checkout differs from both | "this checkout's build is not installed" |
  | `older-checkout` | the checkout bundle's stamp is a commit that is a strict ancestor of the running stamp's commit | nothing |
  | `no-build` | there is no checkout bundle | nothing |
  | `unknown` | a bundle exists but cannot be read or hashed | "cannot compare builds", with the reason |

  `older-checkout` is tested before `reload` and `not-installed`. It stops the item from
  inviting a downgrade when the installed build is ahead of an old local bundle. If either
  stamp or the ancestry cannot be established, this row does not apply.
- **FR-5 (wording).** The item MUST say the two builds **differ**, naming both stamps where
  readable. It MUST NOT claim which is newer: two dirty builds on one commit cannot be
  ordered. The tooltip MUST give the steps to package, install and reload, each reachable
  from the keyboard.
- **FR-6 (surface).** One status-bar item. No toast, no modal, no automatic build, install
  or reload.
- **FR-7 (live).** The result MUST be re-evaluated when the checkout bundle is created,
  changed or deleted, not only at activation. A rebuild during a session is the case #357
  hit.
- **FR-8 (development host).** When the running extension is loaded from the checkout
  itself, the check MUST NOT report `not-installed`.
- **FR-9 (cheap and safe).** The work MUST NOT delay activation, use the network, spawn
  anything but local `git` for FR-4's ancestry test, or write any file. A failure in the
  check MUST NOT fail activation.

## Acceptance criteria

- **AC-1 (FR-2, FR-4).** Same version, same stamp, different content: `not-installed`.
  This is the #357 case and the test that must fail without the feature.
- **AC-2 (FR-2).** Content equal except for the trailing `sourceMappingURL` line, or equal
  with different modification times: `same`.
- **AC-3 (FR-3, FR-4).** After the installed file is replaced with the checkout's content
  while the window keeps its activation hash: `reload`.
- **AC-4 (FR-4).** Checkout stamp a strict ancestor of the running stamp: `older-checkout`,
  nothing shown. No checkout bundle: `no-build`. Unreadable bundle: `unknown`, shown, never
  `same`.
- **AC-5 (FR-1).** A project with `.minspec/constitution.md` that is not MinSpec's source,
  holding a file at the same relative path: nothing shown, no watcher registered.
- **AC-6 (FR-7).** Rewriting the checkout bundle in a running session changes the item
  without a reload; restoring the running content clears it.
- **AC-7 (FR-2, measurement before merge).** Build one clean commit in two different
  directories and compare. If the hashes differ, stop and amend this spec: FR-2 would then
  report a difference where only the build location differs.
- **AC-8 (FR-8, FR-9).** Loaded from the checkout: no `not-installed`. No network import in
  the new module; `git status --porcelain` is unchanged by activation.

## Invariants the change must not break

- **INV-1 (offline, constitution 1).** No network call.
- **INV-2 (no silent failure, constitution 2).** A comparison that cannot be made reads
  `unknown`, never `same`. This is advice, not a gate, and blocks nothing.
- **INV-3 (blast radius, constitution 3 / DR-074).** FR-1's scope is the whole reach.
- **INV-4 (cheap activation).** Side-effect free, does not block the editor.
- **INV-5 (other specs' behaviour).** SPEC-060's stamp, `detectBuildSkew` and its warning,
  and SPEC-135's witness and status item, are unchanged.

## Out of scope

- Source edited but not yet built. There is no bundle to compare, and that is the normal
  state while editing.
- The version-bump gate (SPEC-060 FR-4, #1504).
- Building, packaging or installing anything (SPEC-135 for main).
- Fixing the loose dogfood test in the existing warning (SPEC-060 DQ-4).
- Builds in worktrees other than the opened folder.

## Risks

- **R1.** Builds may not be byte-identical across locations. AC-7 measures it before merge.
- **R2.** Once SPEC-135 is built, both items could show at once. They answer different
  questions; Plan should place them so that they read as such.
- **R3.** A `tsc` run that overwrites `out/extension.js` would read as a different build.
  That is true of the file, but the install it suggests would rebuild it first.

## Tier note

T3 as dispatched. By mechanical count the change is about three files, which alone would
be T2; the predicted tier is an upward-only floor and is not lowered here.

## Decisions needed (Clarify)

None of these has been selected. The requirements above are written to the recommended
options.

- **D1 - Build this, or close #357 as covered?**
  - **A (rec): build it.** Catches the one case nothing shipped or specified catches.
    *Cost:* a new module, test, watcher and status item that only MinSpec's developer sees;
    if builds mostly reach the editor through main after SPEC-135, it will rarely fire.
  - B: close #357, relying on SPEC-060 and SPEC-135. No new code or upkeep, and agrees with
    tenet 2 if you no longer hand-build. A local build left uninstalled stays silent. This
    spec would then be dropped, not approved.
- **D2 - Also require a version bump for every local package?**
  - **A (rec): no.** Content hashing works whatever the version says. *Cost:* two builds
    can still both call themselves one version, and the editor's own list cannot tell them
    apart.
  - B: yes. Visible in the editor's list, but adds churn and conflicts on `package.json`,
    and does not by itself say that an install was skipped.
- **D3 - Add a `MinSpec: Reinstall Dev Build` command?**
  - **A (rec): no.** *Cost:* reinstalling stays a manual step after the item appears.
  - B: yes, as a separate spec. One action instead of several, but the extension would run
    build and install processes, which needs the editor's command line on the same machine
    as the extension and a consent and supply-chain design that SPEC-135 deliberately keeps
    in a host service.
