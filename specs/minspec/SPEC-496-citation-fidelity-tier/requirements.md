---
id: SPEC-496
type: requirements
status: specifying
tier: T3
product: minspec
epic: EPIC-002  # Signpost Integrity - a citation that no longer holds is a false signpost
aspects: [validator, citations, warning-noise, evidence-discipline, tier-0]
relates_to: ["#1643", "#1252", "#161", "#1451", "#3752", "#1640", SPEC-201]
affects: [packages/minspec/src/lib/reference-checker.ts, packages/minspec/tests/reference-checker.test.ts, scripts/validate-frontmatter.ts]
implements: none
implements_reason: >-
  Specify phase only. The follow-up work edits the existing reference checker, which this
  spec does not claim as newly owned; SPEC-201 declares the new citation module.
phases:
  specify: done
  clarify: pending
  plan: pending
  tasks: pending
  implement: pending
---

# SPEC-496: Citation-fidelity tier for the reference checker

Tracks [#1643](https://github.com/AIClarityAU/minspec/issues/1643).

> **SPECIFICATION ONLY, and the tier is already shipped.** A first version of what the issue
> asks for merged before this spec was written (commit `2cf59e9e3`, PR #3493). This spec
> records what that code does, what it costs on the real corpus, and what should change.
> Nothing is changed by the dispatch that wrote it.

## One-Sentence Scope

Make the shipped citation-fidelity pass report only claims it can decide, say what it did not
check, and not duplicate the symbol checking that SPEC-201 (citation-rot validator) specifies.

## Context

All observations are at `origin/main` `5573b44c` (2026-12-04). Line numbers rot; re-measure.

### What the issue said, and what is true now

The issue inferred that only file existence was checked, and asked for that to be confirmed.
It was true of `checkReferences` and still is
(`packages/minspec/src/lib/reference-checker.ts:175`). A second pass now exists beside it:

| Issue request | State | Evidence |
|---|---|---|
| `path:NN` asserts the file has at least NN lines | shipped | `checkCitationFidelity`, `reference-checker.ts:313` |
| Backticked literal within one line of the citation appears in the cited file | shipped, identifiers only | `reference-checker.ts:252`, `:313` onwards |
| Frozen candidate set published in the module | shipped, with the gap noted below | `reference-checker.ts:228` onwards |
| Warning severity | shipped | `scripts/validate-frontmatter.ts`, Rule 9, calls it through `warn` |
| Triage of parent-register refs first | done | #3752, `scripts/reference-check-exemptions.json` |

The in-editor diagnostics do not run the fidelity pass: `diagnostics.ts:194` calls
`checkReferences` only.

### What it costs on the corpus

`npm run validate` exits 0 with 1057 non-fatal warnings. Of these, 496 are `ref-check`, and
404 of those are citation fidelity, across 123 files (32 of the 404 are in decision records):

| Fidelity finding | Count |
|---|---|
| Cited line is past the end of the file | 4 |
| Backticked identifier not found in the cited file | 400 |

The issue was concerned about adding noise to 140 warnings, 59 of them `ref-check`.

The four line-bound findings are in SPEC-248, SPEC-316, SPEC-463 and DR-100.

The 400 echo findings were **not** all classified, so no precision figure is claimed. Three
were read in context and are false positives:

- SPEC-482 requirements: "No webview shows `design.md`" sits beside a citation of
  `spec-panel.ts:20`. The sentence says the thing is absent.
- SPEC-053 requirements: "Verified against `main`" beside `spec-manager.ts:408`. `main` is a
  branch name.
- SPEC-377 requirements: a logging call named in the next list item is attributed to the
  previous item's citation of the repo config file.

The common cause is the pairing rule: **every** identifier-shaped backticked token within one
line is assumed to describe the cited file. Proximity does not establish that.

### Gaps in the bounded claim

- The module docstring says "every `path:NN`", but both citation patterns require a `/` in the
  path (`reference-checker.ts:102`, `:106`). A bare `approval.ts:235` is never checked, and the
  docstring does not say so.
- A cited file that exists but cannot be read is skipped with no output
  (`reference-checker.ts:331`).
- Only the last number of a range is tested, so line `0` and a reversed range pass.
- A clean run does not say how many citations were checked.

### Relationship to SPEC-201

SPEC-201 (`status: planning`, with an approval record under `.minspec/approvals/`; its hash was
not re-verified here) specifies a line-aware pass in a new module, `citation-rot.ts`, which
does not exist yet. It covers range sanity (its FR-2), symbol-in-range with a strict pairing
rule that stays silent when ambiguous (FR-3, FR-5), coverage counts (FR-9) and one shared
module (FR-11). It also skips fenced code (FR-8), while the shipped tier scans it. So the
shipped echo rule and SPEC-201 answer the same question in two different ways.

## Functional Requirements

Written for the recommended answers under *Decisions needed*. A different answer changes
FR-1 and must be folded in here before approval.

- **FR-1 - Retire the proximity echo rule.** `checkCitationFidelity` no longer reports
  backticked identifiers. Symbol checking belongs to SPEC-201 (FR-3 to FR-5). The now unused
  identifier pattern, minimum-length constant and boundary-guard helper are removed with it.
- **FR-2 - Keep the line bound.** A citation of an existing, readable file whose line, or range
  end, exceeds the file's line count is reported as a warning naming the citation and the
  actual count. Every occurrence is examined, with no per-path de-duplication; identical
  messages from one artifact are reported once.
- **FR-3 - Unreadable is visible.** When a cited path exists but its text cannot be obtained,
  one warning names the artifact and path and says the line was not checked. A missing file
  remains the existence pass's finding and is not reported twice. A directory citation counts
  as unreadable.
- **FR-4 - State the bound accurately.** The module docstring lists the recognised citation
  forms, including that a path with no `/` is not recognised; what is checked (the line bound,
  on the range's last number only); and what is not: content, symbols, line `0`, reversed
  ranges, bare filenames, and the in-editor diagnostics. It points to SPEC-201 for the rest.
- **FR-5 - Exemptions stay written and narrow.** The pass keeps scanning status blocks and
  fenced code. The only skips are those listed in the docstring.
- **FR-6 - One rule when SPEC-201 lands.** The change that builds SPEC-201's range check
  replaces this line bound, so the same defect is never reported twice.

## Invariants (must not break)

- `checkReferences`, its de-duplication and its findings are unchanged.
- Fidelity findings stay warnings; none changes the exit status of `npm run validate`.
- A check that cannot run says so (constitution invariant 2, no silent gate).
- Offline and read-only (constitution invariant 1); no effect outside a repo that opted in
  (invariant 3).
- No approved spec or decision record is edited to silence a finding as part of this change.

## Acceptance Criteria

- [ ] **No proximity findings** - a missing backticked identifier beside a valid citation
  produces no fidelity finding. (FR-1)
- [ ] **Line bound holds** - a citation past the end reports the actual count, for both
  `path:NN` and `path#LNN-LMM`; a second, rotted citation of a file already cited validly is
  still reported. (FR-2)
- [ ] **Unreadable is reported** - a registry whose `fileExists` is true and `readFile` returns
  nothing yields exactly one "not checked" warning; a missing file yields none from this pass.
  (FR-3)
- [ ] **Bound is accurate** - the docstring names every skip in FR-4. (FR-4, FR-5)
- [ ] **Fenced code still scanned** - a past-the-end citation inside a fence is reported. (FR-5)
- [ ] **Measured effect** - the implementing PR pastes fidelity warning counts from
  `npm run validate` before and after, with the commit measured. (FR-1)
- [ ] **Exit status unchanged** - `npm run validate` passes with findings present. (Invariants)

## Decisions needed (Clarify)

**D-1 - What happens to the shipped echo rule?** It produces 400 of the 404 fidelity warnings.

- **A (rec) - retire it; SPEC-201 owns symbol checking.** Cost: until SPEC-201 is built,
  nothing checks cited content, only line numbers, so some real rot now flagged among the 400
  goes unreported. It also withdraws half of what the issue asked for.
- B - keep it, narrowed to a token directly adjacent to the citation, silent when ambiguous.
  Cost: this reimplements SPEC-201 FR-5 in a second place, to be removed or merged later.
- C - leave it as shipped. Cost: 400 warnings of unmeasured precision, in a run that readers
  are then likely to skip.

**D-2 - Should the four line-bound findings be fixed with this change?**

- **A (rec) - no; fix them separately.** Cost: four warnings stay until someone does. Editing
  an approved artifact here would stale its approval and widen the review.
- B - fix them in the implementing PR. Cost: re-approval work tied to a checker change.

## Out of Scope

- Symbol-in-range, symbol-exists, range sanity, the severity dial and bare-prose pairing
  (SPEC-201).
- Matching quotes, dates or numbers against sources (the issue's prior art).
- Recognising bare filenames as citations.
- Running the fidelity pass in the editor.
- The existence-pass warnings.

## Traceability

- Issue #1643; shipped first version in PR #3493; exemption triage #3752.
- Related: SPEC-201 (#1252), Slice-1 checker #161, path-prefix fix #1451, research note PR #1640.
- No decision record: every choice here is reversible within a day.

## Follow-ups

- The four past-the-end citations (D-2 A) are **not filed or listed anywhere yet**. This
  dispatch may only write specs and decision records. File or backlog them when D-2 is answered.
