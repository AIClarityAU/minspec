---
id: SPEC-047
title: Audience file-separation authoring discipline + validator
type: requirements
status: planning
tier: T3
product: minspec
created: 2026-07-21
epic: EPIC-009  # Team Readiness
depends_on: [DR-068]
relates_to: [SPEC-013, SPEC-045, SPEC-048, SPEC-038]  # SPEC-013 moved from depends_on by the RD-1 amendment (#3474): the map no longer lives on its registry
implements: [packages/minspec/src/lib/audience-map.ts, packages/minspec/tests/audience-separation.test.ts]
affects: [packages/minspec/src/lib/spec-validator.ts, packages/minspec/src/lib/spec-layout.ts, packages/minspec/src/lib/config.ts, packages/minspec/src/lib/scaffold.ts, packages/minspec/src/lib/auto-bootstrap.ts, packages/minspec/src/lib/slash-commands.ts, packages/minspec/src/lib/spec-manager.ts, scripts/validate-frontmatter.ts]  # modifies-not-owns: spec-validator/spec-layout/config carry the rule's wiring (SPEC-038 pattern), scaffold.ts + auto-bootstrap.ts are SPEC-043's #225 tasks.md machinery that FR-6 extends to design.md, slash-commands.ts is what "MinSpec: Specify" actually is. All new logic is isolated in the owned audience-map.ts.
phases:
  specify: done
  clarify: done
  plan: in-progress
  tasks: pending
  implement: pending
---

# SPEC-047: Audience file-separation authoring discipline + validator

## Summary

Keep each kind of reader's content in its own file — the product owner's "what and why" in
one file, the engineering "how" in another. That single habit is what lets each person be
sent exactly their file to review, so it needs a gentle rule (a warning, not a wall) that
nudges new specs to keep them apart.

## Context

DR-068 (decision 1) makes audience = whole files and drops sub-file projection. The whole
approval-routing story (SPEC-045) depends on each audience living in its own file, because
GitHub review, CODEOWNERS, and the approval sidecar are all per-file. This spec is the
authoring gate that keeps new specs conformant. The audience map is its own small table, not
an attribute on SPEC-013's section registry: that registry is unbuilt and keyed on headings,
so a whole file cannot be one of its entries (RD-1, amended 2026-12-07, #3474).

## Requirements

- **FR-1 (audience→file map, single source of truth).** Define the map as data: default
  `requirements.md` = PO; `design.md`, `tasks.md` = engineering; extensible per project/role.
  It is **authoritative**: the SPEC-045 `CODEOWNERS` globs are **generated from it** (with a
  validation that flags drift), so routing can never silently diverge from the map (RD-2).
  The map is a standalone table in `audience-map.ts`, keyed on file names, not an attribute
  on SPEC-013's section registry (RD-1).
- **FR-2 (mixed-file detection).** The validator warns when a file mixes audiences — e.g.
  engineering-typed content in `requirements.md` — using the DR-053 paragraph-type signal
  where present, else a heuristic heading set.
- **FR-3 (separation rule).** New specs author each audience in its own file; a single-file
  mixed-audience spec is non-conformant (warn).
- **FR-4 (small-spec exemption).** T1 (and optionally T2) specs may be single-file; the rule
  applies at T3/T4 where the split earns its keep. Reads `tier:` only.
- **FR-5 (warn-first ratchet, no backfill).** Ships as a warning; a project may promote to
  error once its corpus is conformant (the SPEC-038 grandfather pattern). Existing specs are
  not retro-fitted.
- **FR-6 (scaffold the split).** The `specify`/`plan` scaffolds emit the separated files by
  default for T3+, so conformance is the path of least resistance.

## Acceptance Criteria

- [ ] **AC-1 (FR-2).** A `requirements.md` containing a `## Contracts`/`INV` block warns.
- [ ] **AC-2 (FR-4).** A T1 single-file spec does not warn.
- [ ] **AC-3 (FR-5).** The rule is warning severity by default; a pre-rule spec is not newly
      blocked.
- [ ] **AC-4 (FR-6).** `MinSpec: Specify` scaffolds `requirements.md` + `design.md` +
      `tasks.md` for a T3+.

## Resolved Decisions (Clarify)

- **RD-1 (registry) — standalone map in `audience-map.ts`.** *Amended 2026-12-07 (#3474).*
  The audience→file map is its own table in `packages/minspec/src/lib/audience-map.ts`,
  keyed on file names. It was first resolved as an attribute on SPEC-013's section registry,
  but that registry is unbuilt (SPEC-013 `implements: none`; `SECTION_REGISTRY` and
  `core-end` appear in no code) and its entries are keyed on section headings, so a whole
  file cannot be one of them. Options not taken: build SPEC-013's registry first (unbuilt T4
  work, and files still would not fit a heading-keyed registry); ship only the scaffold
  slice (the warning rule of FR-2/FR-3 would never ship). Cost: if SPEC-013's registry is
  ever built, there are two tables to keep aligned (the SPEC-030 two-sources failure mode);
  the remedy then is to fold this map into that registry, which is a data move.
  **Recorded selection:** the standalone map. An agent picked it; no human chose it, and the
  plan this amends had marked no option as recommended. Approving this spec ratifies the pick;
  the approver may change it.
- **RD-2 (single source) — map is authoritative; CODEOWNERS generated from it.** The
  audience→file map is the one source of truth; SPEC-045's `CODEOWNERS` globs are generated
  and drift-validated from it, offline (Tier-0). Prevents routing silently diverging from
  the map.

## Out of scope

- The jargon/readability rule (SPEC-048); per-paragraph audience typing (dropped Phase C).

## Traceability

DR-068 (decision 1); SPEC-013 (section policy + divider; no longer the map's home, RD-1); SPEC-038 (warn→error ratchet);
SPEC-045 (CODEOWNERS routing); EPIC-009.
