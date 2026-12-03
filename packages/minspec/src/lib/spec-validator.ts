/**
 * Spec Completeness Validator — DR-012
 *
 * Pure logic. No filesystem, no VS Code API. Given a parsed spec + config,
 * returns tier-aware completeness violations. Used by:
 *  - the approve gate (refuses approval when !complete)
 *  - the spec panel (surfaces violations)
 *
 * Philosophy: ceremony ∝ complexity. T1/T2 produce warnings at most;
 * T3/T4 produce errors that block approval.
 */

import type { ParsedSpec, SpecStatus } from './spec';
// From the LEAF, not from './spec' (#1446). This was the only VALUE import of
// './spec' here, and it was the runtime cycle that kept the SPEC-051 ownership
// guard out of advanceSpecToImplementing. Type-only imports above are erased at
// compile time and close nothing.
import { SPEC_STATUSES, SPEC_TYPES, stripInlineComment, epicRefValue } from './spec-vocabulary';
import type { Tier, MinspecConfig, Phase } from './config';
import { TIERS } from './config';

import {
  deriveStatus,
  phasesForApproval,
  type ExplicitTerminal,
  type PhaseState,
} from './lifecycle';
import type { ApprovalStatus } from './approval';
import { isValidOwnedPath, isEscapingPath } from './ownership-path-rules';

/** A cross-cutting concern a spec may touch, each requiring a specific artifact. */
export type Aspect = 'ux' | 'api' | 'data' | 'architecture';

export const ASPECTS: readonly Aspect[] = ['ux', 'api', 'data', 'architecture'] as const;

export type Severity = 'error' | 'warning';

export interface ValidationViolation {
  /** Stable rule id, e.g. 'section.plan.empty' or 'aspect.ux.no-mockup' */
  readonly rule: string;
  readonly severity: Severity;
  readonly message: string;
  readonly fixHint: string;
}

export interface ValidationResult {
  readonly specId: string;
  readonly tier: Tier;
  /** true when there are zero error-severity violations */
  readonly complete: boolean;
  readonly violations: ValidationViolation[];
  /** aspects inferred from body keywords */
  readonly detectedAspects: Aspect[];
  /** aspects declared explicitly in frontmatter `aspects:` */
  readonly declaredAspects: Aspect[];
  /** union actually enforced */
  readonly effectiveAspects: Aspect[];
}

// ─── Aspect detection ────────────────────────────────────────────────────────

/**
 * Strong keyword signals per aspect — each unambiguous enough that ONE is enough to
 * detect the aspect. Word-boundary matched, case-insensitive. The `api` and `data`
 * aspects ALSO carry an ambiguous keyword set (below) handled by a stricter rule;
 * their entries here are the strong sets only.
 */
const ASPECT_KEYWORDS: Record<Aspect, string[]> = {
  // See `UX_AMBIGUOUS_KEYWORDS` below — the ux aspect now has a stricter rule and a
  // strong/ambiguous split (#153.3, the ux sibling of #108/#153.4). This entry is the
  // STRONG, unambiguous set: words that are almost never anything but a UI surface.
  // The polysemous ones (`component`/`view`/`page`/`layout`/`form`/`icon`) moved to
  // the ambiguous set — they were spuriously flagging architecture/data design specs
  // ("network-only component", `backlog-view.ts`, a titlebar "icon") as having a UX
  // surface with no mockup.
  ux: ['ui', 'ux', 'screen', 'button', 'modal', 'dialog', 'wireframe', 'frontend',
    'css', 'menu'],
  // See `API_AMBIGUOUS_KEYWORDS` below — the api aspect has a stricter rule and
  // its keyword set is split into strong/weak; this entry is the strong set.
  api: ['endpoint', 'api', 'payload', 'graphql', 'webhook', 'rpc', 'restful', 'openapi'],
  // See `DATA_AMBIGUOUS_KEYWORDS` below — `table`/`query`/`index` are polysemous and
  // moved to the ambiguous set (#153.4); this entry is the strong, unambiguous set.
  data: ['schema', 'migration', 'database', 'column', 'entity', 'sql'],
  architecture: ['architecture', 'subsystem', 'service', 'integration',
    'cross-cutting', 'topology', 'pipeline', 'queue', 'broker'],
};

/**
 * Ambiguous ux keywords (#153.3, the ux sibling of #108/#153.4). `component`
 * (React/software component), `view` (SQL view, a `*-view.ts` filename, "a view over
 * data"), `page` (memory page, "page through"), `layout` (memory/file layout), `form`
 * (the verb "to form"), and `icon` are each individually polysemous, so ONE alone must
 * not flag the ux aspect — it tripped architecture/data design specs that merely
 * mentioned a software "component" or a `*-view.ts` module. A single ambiguous keyword
 * never fires; the aspect needs a strong ux keyword OR ≥2 distinct ambiguous ones.
 */
const UX_AMBIGUOUS_KEYWORDS = ['page', 'component', 'layout', 'view', 'form', 'icon'] as const;

/**
 * Ambiguous api keywords (#108). `request`, `response`, `route`, `http` are common
 * English words; bare `rest` (now dropped — `restful` / `rest api` carry the real
 * signal) collided with "the rest". A single ambiguous keyword is NOT enough to flag
 * the api aspect.
 *
 * `request` and `response` are the SOFTEST of these — both are everyday UX/interaction
 * prose ("the user's request", "in response to a click") — so even *together* they are
 * not a reliable API signal (#153.4: that pair tripped `aspect.api.no-schema` on UX
 * prose with no API). The corroboration rule therefore requires the soft pair to be
 * backed by a STRUCTURAL ambiguous keyword (`route`/`http`) or a strong keyword:
 * request+response alone no longer fires; request+route / response+http still do, as
 * does request+response+a-strong-word.
 */
const API_AMBIGUOUS_KEYWORDS = ['request', 'response', 'route', 'http'] as const;
/** The STRUCTURAL ambiguous api keywords — concrete enough to corroborate the soft pair. */
const API_STRUCTURAL_AMBIGUOUS = ['route', 'http'] as const;

/**
 * Ambiguous data keywords (#153.4, the data sibling of #108). `table` (markdown
 * table / HTML table), `query` ("query the user"), and `index` ("index.md",
 * "index into the list") are individually polysemous, so one alone must not flag the
 * data aspect: it needs a strong data keyword OR ≥2 ambiguous corroborating.
 */
const DATA_AMBIGUOUS_KEYWORDS = ['table', 'query', 'index'] as const;

/** Compile a case-insensitive word-boundary regex for a keyword. */
function wordBoundaryRe(kw: string): RegExp {
  return new RegExp(`\\b${kw.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&')}\\b`, 'i');
}

/**
 * Strip fenced code blocks and inline `code` spans from spec text (#153.3). UX
 * keyword detection scans PROSE: a UI surface is something the spec *describes*, not
 * an identifier it happens to name. `backlog-view.ts`, a `component` in a code
 * comment, or `class Form {}` inside a ```ts``` fence are code tokens, not a UX
 * surface — counting them spuriously flagged architecture/data design specs. Strong
 * artifact detection (`hasFence`, `hasMermaid`, …) still reads the RAW text; only the
 * ux *keyword* signal is taken from the code-stripped prose.
 */
function stripCodeSpans(s: string): string {
  return s
    .replace(/```[\s\S]*?```/g, ' ') // fenced code blocks
    .replace(/`[^`]*`/g, ' '); // inline code spans
}

/**
 * The ux aspect's detection rule (#153.3), separated from the generic any-keyword
 * rule because its keywords are individually ambiguous — the same shape as the api
 * (#108) and data (#153.4) rules. Scans the CODE-STRIPPED prose (a `*-view.ts`
 * filename in backticks is not a UX surface). Fires when there is at least one strong
 * ux keyword, OR ≥2 distinct ambiguous ones. One ambiguous keyword alone never fires.
 */
function detectsUx(strippedLower: string): boolean {
  if (ASPECT_KEYWORDS.ux.some((kw) => wordBoundaryRe(kw).test(strippedLower))) return true;
  const ambiguousHits = UX_AMBIGUOUS_KEYWORDS.filter((kw) => wordBoundaryRe(kw).test(strippedLower)).length;
  return ambiguousHits >= 2;
}

/**
 * The api aspect's detection rule, separated from the generic any-keyword rule
 * because its keywords are individually ambiguous (#108, #153.4). Fires when there is
 * at least one strong keyword, OR the phrase "rest api", OR ≥2 distinct ambiguous
 * keywords WHERE at least one is structural (`route`/`http`) — the soft `request` +
 * `response` pair alone is not enough. One ambiguous keyword alone never fires.
 */
function detectsApi(rawLower: string): boolean {
  if (ASPECT_KEYWORDS.api.some((kw) => wordBoundaryRe(kw).test(rawLower))) return true;
  if (/\brest\s+api\b/i.test(rawLower)) return true; // "REST API" as a phrase
  const ambiguousHits = API_AMBIGUOUS_KEYWORDS.filter((kw) => wordBoundaryRe(kw).test(rawLower)).length;
  if (ambiguousHits < 2) return false;
  // ≥2 ambiguous, but the soft request+response pair needs a structural anchor.
  return API_STRUCTURAL_AMBIGUOUS.some((kw) => wordBoundaryRe(kw).test(rawLower));
}

/**
 * The data aspect's detection rule (#153.4). Fires when there is at least one strong
 * data keyword, OR ≥2 distinct ambiguous (`table`/`query`/`index`) keywords. One
 * ambiguous keyword alone never fires.
 */
function detectsData(rawLower: string): boolean {
  if (ASPECT_KEYWORDS.data.some((kw) => wordBoundaryRe(kw).test(rawLower))) return true;
  const ambiguousHits = DATA_AMBIGUOUS_KEYWORDS.filter((kw) => wordBoundaryRe(kw).test(rawLower)).length;
  return ambiguousHits >= 2;
}

function detectAspects(rawLower: string): Aspect[] {
  // ux scans CODE-STRIPPED prose (#153.3) — a `*-view.ts` filename or a `component`
  // in a code fence is not a UX surface. The other aspects keep reading raw text:
  // their strong keywords (`endpoint`, `sql`, `mermaid`) legitimately live in code,
  // and their artifact rules are satisfied by exactly those fenced blocks.
  const strippedLower = stripCodeSpans(rawLower);
  const found: Aspect[] = [];
  for (const aspect of ASPECTS) {
    let hit: boolean;
    if (aspect === 'ux') hit = detectsUx(strippedLower);
    else if (aspect === 'api') hit = detectsApi(rawLower);
    else if (aspect === 'data') hit = detectsData(rawLower);
    else hit = ASPECT_KEYWORDS[aspect].some((kw) => wordBoundaryRe(kw).test(rawLower));
    if (hit) found.push(aspect);
  }
  return found;
}

/** Parse frontmatter `aspects:` — accepts "ux, api" or "[ux, api]" forms. */
function parseDeclaredAspects(raw: string): Aspect[] {
  const m = raw.match(/^aspects:[ \t]*(.+)$/m);
  if (!m) return [];
  const list = m[1]
    .replace(/[[\]]/g, '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return ASPECTS.filter((a) => list.includes(a));
}

// ─── Artifact presence detectors (on raw spec text) ──────────────────────────

const hasImage = (s: string) => /!\[[^\]]*\]\([^)]+\)/.test(s);
const hasFence = (s: string, langs: string[]) =>
  new RegExp('```(' + langs.join('|') + ')\\b', 'i').test(s);
const hasMermaid = (s: string, kind?: string) =>
  new RegExp('```mermaid' + (kind ? `[\\s\\S]*?\\b${kind}\\b` : ''), 'i').test(s);
const hasSection = (s: string, names: string[]) =>
  new RegExp('^##+\\s*(' + names.join('|') + ')\\b', 'im').test(s);
const MARKDOWN_TABLE_RE = /^\s*\|.+\|\s*\n\s*\|[\s:|-]+\|\s*$/m;
const hasMarkdownTable = (s: string) => MARKDOWN_TABLE_RE.test(s);
/**
 * A genuine box-drawing / flow glyph: unicode box-drawing + arrows. The bare `|`
 * is deliberately NOT here — a markdown table row starts with `|`, and counting it
 * as box-drawing made a plain table read as an ascii box (#153.1).
 */
const BOX_GLYPH_RE = /[┌┐└┘├┤┬┴┼─│▼▲►◄▶◀→←↓↑]/;
/** An ASCII `+---` / `---+` frame corner — the other legitimate box style. */
const PLUS_FRAME_RE = /\+[-=]{2,}|[-=]{2,}\+/;
/** A markdown table separator row, e.g. `|---|:--:|`. The unambiguous table marker. */
const TABLE_SEPARATOR_RE = /^\s*\|?[\s:|-]*-[\s:|-]*\|[\s:|-]*$/;
/** A pipe-delimited row (table data OR an ascii-box interior `| label |` line). */
const isPipeRow = (line: string): boolean => {
  const t = line.trim();
  return t.startsWith('|') && (t.match(/\|/g)?.length ?? 0) >= 2;
};

/**
 * Line indices belonging to a MARKDOWN TABLE: a contiguous run of pipe-rows that
 * contains a separator row (`|---|---|`). The separator is what distinguishes a
 * data table from the `| label |` interior of a `+---` ascii box, which has no
 * separator row. Used to exclude true table rows from the box-line count (#153.1).
 */
function markdownTableLineSet(lines: string[]): Set<number> {
  const out = new Set<number>();
  let run: number[] = [];
  let hasSeparator = false;
  const flush = () => {
    if (hasSeparator) for (const i of run) out.add(i);
    run = [];
    hasSeparator = false;
  };
  for (let i = 0; i < lines.length; i++) {
    if (isPipeRow(lines[i])) {
      run.push(i);
      if (TABLE_SEPARATOR_RE.test(lines[i])) hasSeparator = true;
    } else {
      flush();
    }
  }
  flush();
  return out;
}

/**
 * Crude ascii-box mockup / diagram: 3+ lines carrying a real box-drawing glyph, a
 * `+---` frame, or a pipe-delimited box-interior line — EXCLUDING rows that belong to
 * a markdown table (a `|`-table with a `|---|` separator row is data, not a wireframe
 * or component diagram, #153.1). A genuine ascii box (unicode box chars, `+--+`
 * framing, or a flow diagram with arrows) still counts: its interior `| label |` lines
 * are kept because the block has no table separator.
 */
const hasAsciiBox = (s: string) => {
  const lines = s.split('\n');
  const tableLines = markdownTableLineSet(lines);
  let count = 0;
  for (let i = 0; i < lines.length; i++) {
    if (tableLines.has(i)) continue;
    if (BOX_GLYPH_RE.test(lines[i]) || PLUS_FRAME_RE.test(lines[i]) || isPipeRow(lines[i])) count++;
  }
  return count >= 3;
};
/**
 * A fenced ``` code block containing box-drawing / flow characters — i.e. an
 * ASCII diagram, including *flow* diagrams (arrows, ▼) whose lines start with
 * text labels rather than box-framing chars (so `hasAsciiBox` misses them).
 */
const hasDiagramFence = (s: string) =>
  /```[\s\S]*?[┌┐└┘├┤┬┴┼─│▼▲►◄▶◀→←↓↑][\s\S]*?```/.test(s);

// ─── Aspect → required artifact rules ────────────────────────────────────────

interface AspectRule {
  readonly aspect: Aspect;
  readonly rule: string;
  readonly satisfied: (raw: string) => boolean;
  readonly message: string;
  readonly fixHint: string;
}

/**
 * Section headings that genuinely introduce a mockup / wireframe (#153.3). Broadened
 * beyond the original `ux|mockup|wireframe|design` to the REAL headings the live design
 * specs use for their UI mockups — e.g. SPEC-002's `## UI Components` carries an ASCII
 * sidebar tree mockup, which the narrow set missed (so the section-scoped clause never
 * matched a real spec). Matched as a heading prefix (word-boundary), case-insensitive,
 * so `## UI Components` and `## User Interface` both qualify.
 */
const MOCKUP_SECTION_NAMES = [
  'ux', 'ui', 'mockup', 'mock-up', 'wireframe', 'design',
  'interface', 'user interface',
];

const ASPECT_RULES: AspectRule[] = [
  {
    aspect: 'ux',
    rule: 'aspect.ux.no-mockup',
    // An image anywhere is a mockup on its own. Otherwise an ASCII box / mermaid
    // diagram counts ONLY when it sits under a mockup-ish section heading — a bare box
    // elsewhere (e.g. an architecture dataflow diagram) is not a UI wireframe. The
    // explicit parentheses fix the dead-clause bug (#153.3): without them `&&` bound
    // tighter than `||`, and a trailing `|| hasAsciiBox(s) || hasMermaid(s)` made ANY
    // box/mermaid satisfy the rule regardless of section — the section requirement
    // never enforced.
    satisfied: (s) =>
      hasImage(s) ||
      (hasSection(s, MOCKUP_SECTION_NAMES) && (hasAsciiBox(s) || hasMermaid(s))),
    message: 'Spec has a UX surface but no mockup.',
    fixHint: 'Add a "## UX" section with a wireframe — an image (![…](…)), an ASCII layout box, or a ```mermaid``` diagram — before implementation.',
  },
  {
    aspect: 'api',
    rule: 'aspect.api.no-schema',
    satisfied: (s) =>
      hasFence(s, ['json', 'jsonc', 'ts', 'typescript', 'yaml', 'proto', 'graphql']) ||
      /\bopenapi\b/i.test(s) ||
      (hasSection(s, ['api', 'contract', 'schema', 'payload']) && /interface\s+\w+|type\s+\w+\s*=/.test(s)),
    message: 'Spec touches an API but defines no payload/schema.',
    fixHint: 'Add request/response payload shapes — a ```json``` example or a ```ts``` interface/type — under an "## API" section.',
  },
  {
    aspect: 'data',
    rule: 'aspect.data.no-schema',
    satisfied: (s) =>
      hasFence(s, ['sql']) || hasMermaid(s, 'erDiagram') || hasMarkdownTable(s),
    message: 'Spec touches data/storage but defines no schema.',
    fixHint: 'Add the data shape — a ```sql``` DDL block, a ```mermaid erDiagram```, or a markdown table of columns.',
  },
  {
    aspect: 'architecture',
    rule: 'aspect.architecture.no-diagram',
    satisfied: (s) =>
      hasMermaid(s) || /\.(puml|drawio|svg)\b/i.test(s) || hasAsciiBox(s) || hasDiagramFence(s),
    message: 'Architectural spec has no diagram.',
    fixHint: 'Add a ```mermaid``` diagram, a linked .puml/.drawio, or an ASCII component diagram under "## Architecture".',
  },
];

/**
 * Shift-left guidance (AIClarityAU/minspec#104): the per-aspect artifact
 * requirements the approve gate enforces, exported so generation-time skill
 * prompts (`slash-commands.ts`) can surface the SAME requirements up front. It is
 * derived from `ASPECT_RULES` here — the gate's own source of truth — so the
 * generation guidance can never drift from what approval actually checks. Approve
 * stays a pure backstop: if the spec is authored with these in place, it finds
 * nothing to flag.
 */
export const ASPECT_GUIDANCE: readonly { aspect: Aspect; fixHint: string }[] =
  ASPECT_RULES.map((r) => ({ aspect: r.aspect, fixHint: r.fixHint }));

// ─── Tier severity policy ────────────────────────────────────────────────────

const TIER_RANK: Record<Tier, number> = { T1: 1, T2: 2, T3: 3, T4: 4 };

/** Aspect-artifact rules are errors at T3/T4, warnings at T2, ignored at T1. */
function aspectSeverity(tier: Tier): Severity | null {
  if (TIER_RANK[tier] >= 3) return 'error';
  if (TIER_RANK[tier] === 2) return 'warning';
  return null;
}

/** Acceptance criteria required (error) at T3/T4 only. */
function requiresAcceptanceCriteria(tier: Tier): boolean {
  return TIER_RANK[tier] >= 3;
}

/** A markdown checkbox list item: `- [ ]` / `- [x]`. */
const CHECKBOX_RE = /- \[[ xX]\]/;

function hasAcceptanceCriteria(spec: ParsedSpec): boolean {
  const raw = spec.raw;
  if (hasSection(raw, ['acceptance criteria', 'acceptance', 'success criteria'])) return true;
  // A checkbox list inside the requirements/specify content counts as acceptance
  // criteria. The parser maps a heading to `phaseSections` only when its text is a
  // literal Phase name (`specify`), so a `type: requirements` spec — whose checklist
  // lives under `## Requirements`, mapping to NO phase — never populated
  // `phaseSections.specify`; the fallback could not fire and a real checklist was
  // FALSELY flagged (#153.2). Scan both the Specify phase section AND the
  // `## Requirements` section (the requirements artifact's primary heading).
  const specify = spec.phaseSections.specify?.body ?? '';
  const requirements = spec.sections.get('Requirements') ?? '';
  return CHECKBOX_RE.test(specify) || CHECKBOX_RE.test(requirements);
}

// ─── Closed-enum frontmatter gate (#115) ─────────────────────────────────────

const FRONTMATTER_BLOCK_RE = /^---\n([\s\S]*?)\n---/;

/**
 * Read a top-level scalar frontmatter field's RAW value from a spec's source,
 * comment-stripped with the SAME semantics the parser uses (so a valid value
 * carrying an inline `# comment` is not mistaken for an unknown one).
 *
 * Returns:
 *  - `undefined` when the field is absent or has an empty value (a legitimate
 *    default — not a coercion of a present value, so nothing to flag).
 *  - the stripped string otherwise.
 *
 * Only the top-level frontmatter block is scanned: a `key:` token in the body or
 * a nested (indented) line must never be read as the frontmatter field. This is
 * the lossy raw read the gate needs — post-parse, an unknown value is already
 * coerced to the default and indistinguishable from a genuine one.
 */
function rawFrontmatterField(raw: string, key: string): string | undefined {
  const block = raw.match(FRONTMATTER_BLOCK_RE);
  if (!block) return undefined;
  // Top-level (column-0) key line only — skip indented (nested) and body lines.
  // `[ \t]*`, NOT `\s*` — load-bearing (#1961). JS `\s` matches newlines, so `:\s*`
  // consumed the line break plus the item indentation of a BLOCK-form key and returned
  // its FIRST LIST ITEM (`- packages/a.ts`) as if it were an inline value. `fmListField`
  // tests this result first, so it took the inline branch, tokenized `['-', 'a.ts']`,
  // and its correct block branch below became dead code — every path after the first
  // silently left `validateOwnership`'s view. Same defect, same idiom, as the gate's
  // `fm_value` twin; keep all three on horizontal-whitespace classes.
  const lineRe = new RegExp(`^${key}[ \t]*:[ \t]*(.*)$`, 'm');
  const m = block[1].match(lineRe);
  if (!m) return undefined;
  const stripped = stripInlineComment(m[1]);
  return stripped === '' ? undefined : stripped;
}

const SPEC_STATUS_SET = new Set<string>(SPEC_STATUSES);
const TIER_SET = new Set<string>(TIERS);
const SPEC_TYPE_SET = new Set<string>(SPEC_TYPES);

/** Split-layout phase-file kinds (one phase per sibling file) — see SPEC_TYPES. */
const SPLIT_LAYOUT_TYPES = SPEC_TYPE_SET;

// ─── Symmetric frontmatter primitive (#137) ──────────────────────────────────
//
// The recurring DR-003 Phase-4 asymmetry, fixed structurally rather than per
// field. Each frontmatter field belongs to a *class* with two directions that
// MUST both be asserted:
//
//   closed-set: present ⇒ valid (warn on an unrecognized member, #115)
//               required ⇒ present (warn when a genuinely-required field is absent)
//   reference:  present ⇒ resolvable (warn on a dangling ref)
//               required ⇒ present (warn when a required ref is missing — SPEC-004)
//
// Severity is ALWAYS `warning` — never an error. Foreign-but-valid vocabularies
// (Spec Kit's `draft`) and incremental authoring (a half-written spec) must not be
// blocked; we only surface that MinSpec does not recognize / cannot resolve a
// value, or that a value the schema expects is absent.
//
// The derived field schema (CLOSED_SET_FIELDS below) is evidence-based, NOT a
// hardcoded guess. Across the real specs/ corpus (21 files, 2026-06-04):
//   - id      21/21 present  → required (identity; parser silently defaults to '')
//   - status  21/21 present  → required (parser silently coerces absent → 'new')
//   - tier    primary specs (requirements artifacts: single-file OR type:requirements)
//             carry it; split-layout design/tasks files omit it. The parser silently
//             coerces an absent tier → 'T2', so a primary spec missing tier shows a
//             FALSE ceremony level with no signal (#103). → required-when-primary
//             (requiredWhen), NOT a flat `required` — secondary files stay silent.
//   - type    single-file specs legitimately omit it (absence IS the single-file
//             signal) → closed-set but NOT required
// product has no canonical value-list anywhere in code, so it is intentionally
// not closed-set-validated (inventing a list would risk false warnings on new
// products). depends_on has no resolver passed to validateSpec → not validated
// here. epic keeps its bespoke registry plumbing below (the reference instance).

interface ClosedSetField {
  /** Frontmatter key. */
  readonly key: string;
  /**
   * Recognized members (post inline-comment-strip). Omit for a presence-only
   * field whose values are not enumerable (e.g. `id`): any present value passes
   * the present ⇒ valid direction; only required ⇒ present is meaningful.
   */
  readonly valid?: ReadonlySet<string>;
  /** Members, ordered, for the fix hint. Omit for presence-only fields. */
  readonly validList?: readonly string[];
  /** The parser's silent fallback when the value is unrecognized/absent, if any. */
  readonly coercesTo?: string;
  /** When true, a missing field warns (required ⇒ present). */
  readonly required: boolean;
  /**
   * Type-conditional required-ness (#103). When present it OVERRIDES `required`:
   * the field is required only when this predicate, given the spec's `type`
   * frontmatter (lowercased; `''` for a single-file spec with no `type`), returns
   * true. Lets `tier` be required for *primary* specs (requirements artifacts)
   * while staying optional for split-layout `design`/`tasks` files that omit it.
   */
  readonly requiredWhen?: (specType: string) => boolean;
  /**
   * Status-conditional required-ness (#162). When present, the field is required
   * only when this predicate, given the artifact's RAW `status:` value, returns
   * true — e.g. `superseded-by` is required only when `status: superseded`. This
   * is the status-keyed sibling of `requiredWhen` (which keys on `type`).
   */
  readonly requiredWhenStatus?: (status: string) => boolean;
  /**
   * When true the field is a REFERENCE (#137 reference class): a present value is
   * additionally asserted to RESOLVE against a caller-supplied known-refs set. A
   * present-but-unresolvable value warns `frontmatter.<key>.unresolved`. The check
   * is skipped when the caller supplies no resolver (no false positive, mirroring
   * `knownEpicRefs`). Mutually used with the closed/presence classes above.
   */
  readonly reference?: boolean;
}

/**
 * A *primary* spec is the requirements artifact: a single-file spec (no `type`)
 * or the split-layout `requirements` file. Split-layout `design`/`tasks` files are
 * *secondary* and legitimately omit fields the requirements artifact carries (#103,
 * mirrors the `isSplitLayout` branch). `specType` is the lowercased `type`, `''`
 * when absent.
 */
const isPrimarySpec = (specType: string): boolean => specType === '' || specType === 'requirements';

const CLOSED_SET_FIELDS: readonly ClosedSetField[] = [
  // `id` — identity, presence-only (values not enumerable). Required: 21/21 real
  // specs carry it; the parser silently defaults a missing one to '' (a spec with
  // no id is an integrity hole the SPECS pane can't key on). The CI gate in
  // scripts/validate-frontmatter.ts also blocks it; this is the in-extension warning.
  { key: 'id', required: true },
  { key: 'status', valid: SPEC_STATUS_SET, validList: SPEC_STATUSES, coercesTo: 'new', required: true },
  // tier: required only for a PRIMARY spec (requirements artifact). A missing tier
  // is silently coerced to 'T2' by the parser → wrong completeness requirements and
  // a false ceremony level in the SPECS pane (#103). Secondary split design/tasks
  // files legitimately omit it, so `requiredWhen` gates on the spec's `type`.
  { key: 'tier', valid: TIER_SET, validList: TIERS, coercesTo: 'T2', required: false, requiredWhen: isPrimarySpec },
  { key: 'type', valid: SPEC_TYPE_SET, validList: SPEC_TYPES, required: false },
  // superseded-by (#162): the conditional-presence application of the #137
  // primitive to SPEC-017's terminal. Required ONLY when status is `superseded`,
  // and (when a resolver is supplied) the ref must resolve. As of SPEC-017 Slice 5,
  // `superseded` IS a member of the SpecStatus union (spec.ts `SPEC_STATUSES` /
  // lifecycle.ts `ExplicitTerminal`), so this gate now fires for specs too — not only
  // DRs / AdrStatus. It keys on the raw `status:` line, so it covers every artifact
  // type uniformly. A reference field, presence + resolution only (no value enum).
  {
    key: 'superseded-by',
    required: false,
    requiredWhenStatus: (status) => status === 'superseded',
    reference: true,
  },
];

/**
 * Symmetric gate for one closed-set frontmatter field. Asserts BOTH directions
 * (present ⇒ valid, required ⇒ present) by re-reading the RAW frontmatter line —
 * the parsed value is lossy after coercion, so the validator must inspect source.
 *
 * - present-but-unrecognized → `frontmatter.<key>.unknown` (was #115's coercion).
 *   Surfaces the silent coercion as a warning so the SPECS pane can't show a lie.
 *   Skipped for presence-only fields (no `valid` set).
 * - required-but-absent → `frontmatter.<key>.missing`. Closes the half of the
 *   #115/DR-003 asymmetry that was never built: nothing asserted a present value
 *   should *exist*. Only fires for `required` fields, so non-required closed-set
 *   fields (tier/type) stay silent when omitted.
 */
function checkClosedSetField(
  raw: string,
  field: ClosedSetField,
  specType: string,
  out: ValidationViolation[],
  knownRefs?: ReadonlySet<string>,
): void {
  const value = rawFrontmatterField(raw, field.key);
  // requiredWhen (type-conditional, #103) and requiredWhenStatus (status-conditional,
  // #162) override the static `required` flag. A field with either predicate uses
  // ONLY that predicate; otherwise the static flag.
  let required = field.required;
  if (field.requiredWhen) required = field.requiredWhen(specType);
  else if (field.requiredWhenStatus) {
    required = field.requiredWhenStatus(rawFrontmatterField(raw, 'status') ?? '');
  }
  if (value === undefined) {
    if (required) {
      const oneOf = field.validList ? `, one of: ${field.validList.join(', ')}` : '';
      out.push({
        rule: `frontmatter.${field.key}.missing`,
        severity: 'warning',
        message: `${field.key === 'superseded-by'
          ? `Artifact is "superseded" but has no ${field.key} reference.`
          : `Spec has no ${field.key} — a required field${field.coercesTo ? ` (shown as the default "${field.coercesTo}")` : ''}.`}`,
        fixHint: `${field.key === 'superseded-by'
          ? `A superseded artifact MUST name what replaced it. Add a "superseded-by:" line pointing at the successor (e.g. "superseded-by: SPEC-NNN" / "DR-NNN") — without it the supersession dangles and the trail to the live decision is lost.`
          : `Add a "${field.key}:" line${oneOf}.${field.coercesTo ? ` (An absent value is silently displayed as the default "${field.coercesTo}", so the SPECS pane would otherwise show a false ${field.key}.)` : ''}`}`,
      });
    }
    return; // not required, or already reported missing → nothing more to assert
  }
  // Reference class (#137): a present value must RESOLVE when a resolver is supplied.
  if (field.reference) {
    if (knownRefs && !knownRefs.has(value.toLowerCase())) {
      out.push({
        rule: `frontmatter.${field.key}.unresolved`,
        severity: 'warning',
        message: `${field.key} "${value}" does not match any known artifact.`,
        fixHint: `Fix the "${field.key}:" reference to an existing SPEC-NNN / DR-NNN id, or create the successor. A dangling supersession points nowhere.`,
      });
    }
    return; // reference fields carry no value enum to check
  }
  if (!field.valid || field.valid.has(value)) return; // presence-only, or recognized
  out.push({
    rule: `frontmatter.${field.key}.unknown`,
    severity: 'warning',
    message: `Spec ${field.key} "${value}" is not a recognized ${field.key}${field.coercesTo ? ` — it is shown as the default "${field.coercesTo}"` : ''}.`,
    fixHint: `Set "${field.key}:" to one of: ${(field.validList ?? []).join(', ')}.${field.coercesTo ? ` (An unrecognized value is silently displayed as the default, so the SPECS pane would otherwise show a false ${field.key}.)` : ''}`,
  });
}

// ─── Dangling park-reference lint (#40) ──────────────────────────────────────
//
// SPEC-005 said "Corrupt-file repair parked as a separate issue" with no link, and
// the issue never existed — parked work silently lost. This lints prose that CLAIMS
// something is parked/tracked/filed *as a (separate) issue* but carries no `#NNN` or
// issue URL nearby. Pure-local Tier 0 (DR-004): it does NOT verify the linked issue
// exists (that is a network/`gh` check, Tier 1, explicitly out of scope — issue #40).
//
// Precision matters more than recall here: the corpus is full of legitimate
// park-adjacent prose ("tracked as OQ-1", "tracked separately if the team wants",
// "Park as issue" UI labels, "parking-lot action") that must NOT flood. So the
// trigger requires an explicit park/track/file VERB + "as (a|an|separate|new|its own)
// … issue|ticket" CLAIM, not a bare mention of parking.

/** A claim that something is parked/tracked/filed AS a (separate) issue/ticket. */
const PARK_CLAIM_RE =
  /\b(?:park(?:ed)?|track(?:ed)?|fil(?:ed)?|mov(?:ed)?|split\s+out)\b[^.\n]{0,40}?\bas\b[^.\n]{0,30}?\b(?:separate|new|its\s+own|a|an)\b[^.\n]{0,15}?\b(?:issue|ticket)\b/i;

/** An issue link: a `#NNN` ref or a `…/issues/NNN` URL. */
const ISSUE_LINK_RE = /#\d+|\/issues\/\d+/i;

/**
 * Detect dangling park claims. For each line carrying a park claim, the issue link
 * may sit on the same line OR the immediately adjacent line (markdown links are
 * commonly wrapped onto the next line). A claim with no link in that window is
 * dangling. Returns true when at least one dangling claim exists.
 */
function hasDanglingParkRef(raw: string): boolean {
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!PARK_CLAIM_RE.test(lines[i])) continue;
    const window = `${lines[i - 1] ?? ''}\n${lines[i]}\n${lines[i + 1] ?? ''}`;
    if (!ISSUE_LINK_RE.test(window)) return true;
  }
  return false;
}

/**
 * The T3/T4 acceptance-criteria gate (#654), extracted to a standalone,
 * exported function so the commit/CI validator (`scripts/validate-frontmatter.ts`)
 * can enforce the EXACT SAME rule `validateSpec` enforces at approval time,
 * instead of the two drifting apart again (Goal G-6: one rule, every surface).
 * Previously this logic lived inline in `validateSpec` only — reachable from the
 * in-extension approve gate but invisible to the commit/CI path, so an AC-less
 * T3/T4 spec (SPEC-034 / #644) passed commit → CI → PR → merge unchecked.
 *
 * Returns the violation, or `undefined` when the spec is exempt (T1/T2), a
 * split-layout design/tasks file (acceptance criteria belongs to the sibling
 * requirements file), or already carries criteria.
 */
export function checkAcceptanceCriteria(spec: ParsedSpec): ValidationViolation | undefined {
  const tier = spec.frontmatter.tier;
  const specType = (spec.frontmatter.type ?? '').toLowerCase();
  const isSplitLayout = SPLIT_LAYOUT_TYPES.has(specType);
  const acceptancePhaseFile = !isSplitLayout || specType === 'requirements';
  if (!acceptancePhaseFile || !requiresAcceptanceCriteria(tier) || hasAcceptanceCriteria(spec)) {
    return undefined;
  }
  return {
    rule: 'acceptance.missing',
    severity: 'error',
    message: `${tier} spec has no acceptance criteria.`,
    fixHint: 'Add an "## Acceptance Criteria" section defining done: a checkbox list where each item is a plain-language outcome tracing to its FR/INV (e.g. "- [ ] **Honest degradation** — incoherent state surfaces \'state unclear\'. (FR-6)"). See the "MinSpec: Generate Example Spec" output for the canonical format. A checkbox list under the Specify section (single-file specs) or the Requirements section (requirements specs) also satisfies this.',
  };
}

// ─── Main ────────────────────────────────────────────────────────────────────

/** Optional resolvers/context for {@link validateSpec}. All fields omit-to-skip — a caller without a given resolver gets no false positive/negative from that check. */
export interface ValidateSpecOptions {
  /**
   * Lowercased set of valid epic refs (ids + slugs) from the registry. When
   * supplied, an `epic:` frontmatter ref that is not in the set yields a
   * WARNING (never an error — epics are optional, FR-9). Omit to skip the check
   * (callers without registry access get no false warnings).
   */
  readonly knownEpicRefs?: ReadonlySet<string>;
  /**
   * The spec's current approval verdict (SPEC-022 / INV-4). When supplied
   * (with `explicitTerminal`), the validator asserts the literal `status:` line
   * EQUALS `deriveStatus(phases, approvalState, explicitTerminal)` and warns on
   * drift — catching hand-edits and the #148 phases/status desync. Omit to skip
   * the mirror check entirely (callers without a verdict get no false warning —
   * the same no-false-positive pattern as `knownEpicRefs`).
   */
  readonly approvalState?: ApprovalStatus;
  /** The spec's explicit terminal (archived), if any — fed to `deriveStatus`. */
  readonly explicitTerminal?: ExplicitTerminal;
  /**
   * Lowercased set of known artifact refs (SPEC-NNN / DR-NNN ids) used to resolve
   * REFERENCE-class frontmatter fields — currently `superseded-by` (#162). When
   * supplied, a present-but-unresolvable `superseded-by` yields a WARNING; omit it
   * to skip the dangling-ref check (no false positive, mirroring `knownEpicRefs`).
   * The required-when-superseded PRESENCE check runs regardless of this resolver.
   */
  readonly knownArtifactRefs?: ReadonlySet<string>;
  /**
   * The spec directory's shard files (filename + id), for shard-id
   * consistency (#439). When supplied, a shard whose id diverges from the
   * directory's canonical (requirements.md/spec.md) id yields an ERROR
   * violation. Omit to skip the check entirely — the same no-false-positive
   * pattern as `knownEpicRefs`/`knownArtifactRefs` (a caller without directory
   * access gets no false violation).
   */
  readonly siblingShardFiles?: readonly ShardIdFile[];
  /**
   * The spec-set's requirements.md / design.md / tasks.md texts (SPEC-212, #972), read
   * by `readSpecSetStatusFiles` in spec-layout.ts. When supplied, a sibling whose
   * literal `status:` lags requirements.md's, or cannot be read, yields a WARNING. Omit
   * to skip the check entirely: the same no-false-positive pattern as
   * `siblingShardFiles` (a caller without directory access gets no false warning).
   */
  readonly specSetStatusFiles?: readonly SpecSetStatusFile[];
  /**
   * Repo-relative-path existence check, for `implement.claimed-without-evidence`
   * (#1751). When supplied, a spec's declared `implements:` paths are checked
   * against it once `phases.implement` claims active/finished work; omit it to
   * skip the check entirely (this file is filesystem-free by design — see the
   * header comment — so the fs lookup itself lives in the caller, same as
   * `siblingShardFiles`/`knownEpicRefs` push their fs work up a layer). No
   * false positive from a caller without filesystem access.
   */
  readonly pathExists?: (repoRelativePath: string) => boolean;
  /**
   * The spec's task tally (`readSpecTaskTally` in artifact-graph.ts, the same reader
   * the signpost's implement hole uses), for the implement close-out rules (#1595).
   * Omit it to skip them: the read is fs work and lives in the caller, the same
   * no-false-positive contract as `pathExists`.
   */
  readonly taskTally?: CloseoutTaskTally;
}

/** What the close-out rules need from a task tally (#1595). */
export interface CloseoutTaskTally {
  readonly total: number;
  readonly remaining: number;
  /** A fence open at EOF swallowed the rest of the list, so its count is not known. */
  readonly unterminatedFence?: boolean;
}

// ─── Spec→code ownership (SPEC-038 / #460) ───────────────────────────────────

/**
 * Raw tokens of a frontmatter list `key:` — the TS mirror of `spec-gate.py`
 * `fm_list`: accepts inline `key: a, b` / `key: [a, b]` and the block form
 * (`key:` alone, then `  - item` lines). Quotes/whitespace stripped. Empty when
 * the key is absent. Purely a tokenizer — path validity is `isValidOwnedPath`.
 */
export function fmListField(raw: string, key: string): string[] {
  const block = raw.match(FRONTMATTER_BLOCK_RE);
  if (!block) return [];
  // Strip an inline `# comment` (rawFrontmatterField) — a comment is prose, not a
  // declaration, so its tokens must never enter the owned/validity set. Deliberately
  // fail-safe vs the gate's `fm_value` (which keeps comment tokens): the gate may own
  // a comment-path the validator ignores, never the reverse — a false positive on a
  // valid spec is the worse failure here (#812).
  const inline = rawFrontmatterField(raw, key);
  if (inline !== undefined) {
    return inline
      .split(/[,\s[\]]+/)
      .filter((t) => t.length > 0)
      .map((t) => t.replace(/^["']+|["']+$/g, ''));
  }
  // Block-list form.
  const lines = block[1].split('\n');
  const keyLine = new RegExp(`^${key}[ \\t]*:[ \\t]*(?:#.*)?$`);
  const item = /^[ \t]+-[ \t]*(.+?)[ \t]*(?:#.*)?$/;
  const toks: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (keyLine.test(lines[i])) {
      for (const cont of lines.slice(i + 1)) {
        if (/^[ \t]*$/.test(cont)) continue;
        const m = cont.match(item);
        if (!m) break; // de-indented / next key → list ended
        toks.push(m[1].replace(/^["']+|["']+$/g, ''));
      }
      break;
    }
  }
  return toks;
}
/**
 * `>` prose lines in a frontmatter block, exempting genuine block scalars.
 *
 * A key line ending in `>`/`|` (optional chomping/indent indicator) opens a scalar region
 * that runs to the first non-blank line indented no further than that key; lines inside the
 * region are content, however they start. Every other line beginning with `>` — column 0 or
 * indented — is prose parked in the YAML block (#1955).
 */
function countFrontmatterProseLines(yaml: string): number {
  const OPENS_SCALAR = /^([ \t]*)[\w.-]+[ \t]*:[ \t]*[>|][-+]?\d*[ \t]*$/;
  let scalarIndent: number | null = null;
  let n = 0;
  for (const line of yaml.split('\n')) {
    if (scalarIndent !== null) {
      const indent = /^[ \t]*/.exec(line)![0].length;
      if (line.trim() === '' || indent > scalarIndent) continue; // still inside the scalar
      scalarIndent = null; // de-indented → region closed; fall through and judge this line
    }
    const opener = OPENS_SCALAR.exec(line);
    if (opener) {
      scalarIndent = opener[1].length;
      continue;
    }
    if (/^[ \t]*>/.test(line)) n++;
  }
  return n;
}

/**
 * #1955 review — prose parked INSIDE the frontmatter block.
 *
 * RCDD Phase 4 for a defect this change itself introduced. Moving a status annotation
 * "off the status line" is only a fix if it lands in the BODY. The first attempt here
 * inserted the blockquote after the first `^# ` line, which in three files was a YAML
 * *comment* inside the frontmatter, not the H1 — so the note moved from one frontmatter
 * position to another and stayed exactly as orphan-able, in a shape
 * `validateStatusAnnotation` cannot see. Three reviewers caught it; nothing else would.
 *
 * `parseFrontmatterYaml` (in `spec.ts`) silently discards any line that is not
 * `key: value`, so the text is invisible to every parsed-model consumer AND survives every
 * status write. Silent discard is why this needs a gate rather than care.
 *
 * NARROW, BUT NOT BY INDENTATION (widened by the #1955 re-review). A `>` at column 0 inside
 * a mapping is invalid YAML, so it is unambiguously prose. An indented `>` was originally
 * exempted as "a legitimate block scalar (`key: >`)" — which holds only while the preceding
 * key OPENS a scalar. Under a key that already carries a value it does not:
 * `status: implementing` followed by `  > **Status note.** …` is prose that
 * `validateStatusAnnotation` cannot see either (it scans for `#`), so it escaped BOTH rules
 * — shipped code returns `[]` from the whole of `validateSpec`, and `setSpecStatus` leaves
 * the blockquote verbatim under a status it no longer describes.
 *
 * So the scalar region is now TRACKED rather than inferred from indent alone: a key line
 * ending in `>`/`|` opens it, and lines indented past that key are content. Measured on this
 * corpus, 9 genuine block scalars (all `implements_reason: >-`) stay exempt and 0 new
 * findings appear, so the widening closes the escape hatch at no migration cost.
 *
 * Unmarked prose is also silently dropped by the parser, but cannot be told from a malformed
 * value, so it is left to the YAML parse rather than guessed at here.
 */
export function validateFrontmatterProse(
  spec: ParsedSpec,
  config: MinspecConfig,
): ValidationViolation[] {
  const block = spec.raw.match(FRONTMATTER_BLOCK_RE);
  if (!block) return [];
  const severity: Severity = config.statusLineAnnotation === 'error' ? 'error' : 'warning';
  const n = countFrontmatterProseLines(block[1]);
  if (n === 0) return [];
  return [
    {
      rule: 'frontmatter.prose-line',
      severity,
      message: `Frontmatter contains ${n} blockquote line(s) — prose parked inside the YAML block.`,
      fixHint:
        'Move the prose into the body, after the H1. A `>` line outside a block scalar is not a YAML value: `parseFrontmatterYaml` silently discards it, so it is invisible to every consumer and survives every status write — the orphan it was meant to escape (#1955 / #1912).',
    },
  ];
}

/**
 * #1912 — the `status:` frontmatter line carries a value and nothing else.
 *
 * WHY THIS MUST READ THE RAW TEXT. No parsed-model rule can see this:
 * `parseFrontmatterYaml` discards comments before the model exists, and
 * `checkStatusParity` strips `\s*#.*$` on purpose so an annotated-but-AGREEING
 * status never false-positives (in `status-parity.ts`). The annotation is only
 * visible in the raw block, which is why the rule lives here and scans it directly.
 *
 * Two shapes, both annotations the writer cannot keep honest:
 *  - `status.inline-comment` — an inline `#` on the status line. The three status
 *    writers (`setSpecStatus` in `spec.ts`, `setEpicStatus` in `epic-manager.ts`,
 *    `setAdrStatus` in `adr-manager.ts`) replace the whole line with `status: <value>`
 *    via the column-0-anchored `/^status[ \t]*:[ \t]*.*$/m`, so the comment
 *    is DESTROYED on the next status write — a silent loss.
 *  - `status.orphan-comment` — `#` lines directly after it. Those SURVIVE that rewrite
 *    and go on describing a value that no longer holds. SPEC-062 was the live case
 *    (#1879, commit `21f5c62f`): an inline `#` on the status line whose wrap lines were
 *    INDENTED beneath it, explaining why the status read `specifying`.
 *
 * ADJACENCY IS THE SIGNAL; INDENT IS NOT (widened by the #1955 re-review). Every frontmatter
 * comment survives the status write, indented or not, so indentation says nothing about
 * survival — it only hints at what the comment is ABOUT. The run after `status:` is therefore
 * read at ANY indent, with one asymmetry that is measured rather than assumed:
 *  - an indented `#` reads as a wrapped continuation of the status line, and is always flagged;
 *  - a column-0 `#` block is free-standing and, in this corpus, annotates the key that FOLLOWS
 *    it — both instances (SPEC-044 `design.md`, `tasks.md`) are notes about a deliberately
 *    absent `tier:`, not about the status — so it is flagged only when its own text names the
 *    status.
 *
 * The hole this closes is one the rule itself created: `status.inline-comment` tells an author
 * to move the rationale off the status line, and the nearest compliant-looking move — the same
 * text as a column-0 comment on the very next line — was unflagged AND survives the write.
 *
 * REJECTED, with the measurement (DR-086 §4):
 *  - Flagging every column-0 run unconditionally. On this corpus that is 2 findings, both
 *    false positives, and 0 true positives; it would also put a two-file migration of
 *    correct comments in front of the FR-7 flip to `error`.
 *  - Extending the run across a blank line. 0 corpus instances, and a comment separated by a
 *    blank line is as likely to annotate the NEXT key as the status.
 * KNOWN FALSE NEGATIVE: a column-0 run that describes the status without naming it
 * ("# waiting on approval, so not buildable yet") is not flagged.
 *
 * Severity from `config.statusLineAnnotation` (default `warn`, FR-7 ratchet). Scoped
 * to the TOP-LEVEL `status:` key only — an inline comment on any other key
 * (`epic: EPIC-007  # Agent Execute …`) is legitimate and common, and flagging those
 * would be worse than the defect this closes.
 */
export function validateStatusAnnotation(
  spec: ParsedSpec,
  config: MinspecConfig,
): ValidationViolation[] {
  const block = spec.raw.match(FRONTMATTER_BLOCK_RE);
  if (!block) return [];
  const severity: Severity = config.statusLineAnnotation === 'error' ? 'error' : 'warning';
  const lines = block[1].split('\n');
  // Top-level (column-0) `status:` only — that is the key this rule is about, and it is
  // the line the writers rewrite. Since #2149 all three (`setSpecStatus`, `setEpicStatus`,
  // `setAdrStatus`) use the same column-0-anchored, non-global
  // `/^status[ \t]*:[ \t]*.*$/m`, so a nested `status:` is never the line a writer
  // touches, and this rule and the writers pick the same line by construction.
  //
  // That was not always so. Before #2149 the writers' pattern carried a leading
  // `([ \t]*)` and matched the FIRST `status:` at ANY indent: a frontmatter that placed a
  // nested `status:` before the top-level one had the NESTED line rewritten and its real
  // status left untouched. This rule reads the column-0 line, so the two disagreed on such
  // a file until the writers were fixed.
  const idx = lines.findIndex((l) => /^status[ \t]*:/.test(l));
  if (idx === -1) return [];

  const out: ValidationViolation[] = [];
  const value = lines[idx].replace(/^status[ \t]*:/, '');
  // A `#` inside a quoted value is part of the value, not a comment. Strip balanced
  // quotes first so `status: "planning # x"` is not read as annotated.
  const unquoted = value.replace(/"[^"]*"|'[^']*'/g, '');
  if (/(^|[ \t])#/.test(unquoted)) {
    out.push({
      rule: 'status.inline-comment',
      severity,
      message: 'The `status:` frontmatter line carries an inline `#` comment.',
      fixHint:
        'Move the rationale into body prose and leave `status:` carrying only its value. The status writers rebuild this line from the value alone, so the comment is destroyed on the next status write (#1912 / #1900).',
    });
  }

  // Comment lines DIRECTLY after the status line: they survive the rewrite and become
  // orphans. Read at any indent (see the docblock), and one finding regardless of how many.
  // A blank line ends the run — a comment past one is as likely to annotate the next key.
  let n = idx + 1;
  while (n < lines.length && /^[ \t]*#/.test(lines[n])) n++;
  const run = lines.slice(idx + 1, n);
  // The asymmetry the docblock justifies: an indented `#` is a wrapped continuation of the
  // status line and always counts; a free-standing column-0 run counts only when its own
  // text names the status, because in this corpus those runs annotate the FOLLOWING key.
  const wrapped = run.some((l) => /^[ \t]+#/.test(l));
  if (run.length > 0 && (wrapped || /status/i.test(run.join('\n')))) {
    out.push({
      rule: 'status.orphan-comment',
      severity,
      message: `The \`status:\` line is followed by ${run.length} comment line(s).`,
      fixHint:
        'Move the rationale into body prose, not onto the line below. The status writers replace only the `status:` line itself, so an adjacent comment survives at any indent and goes on describing a value that no longer holds — the SPEC-062 case (#1879 / #1912).',
    });
  }

  return out;
}

/**
 * SPEC-038 / #460 — required `implements:`/`affects:` spec→code ownership.
 *
 * The symmetric rule pair (INV-2 / #137), fired only for a **primary requirements
 * spec that is T3/T4 and past Clarify** (FR-3 / FR-6):
 *  - `ownership.implements.missing` — declares neither a non-empty `implements:`
 *    nor the `implements: none` + `implements_reason:` escape. Severity from
 *    `config.ownershipDeclaration` (default `warn`, FR-7 ratchet).
 *  - `ownership.implements.invalid` — a present `implements:`/`affects:` token is
 *    not a valid owned-code path (always `error`).
 *
 * Path validity mirrors the spec-gate via `isValidOwnedPath` (parity-pinned). This
 * only PRODUCES + VALIDATES the signal the gate already consumes — no gate change (FR-8).
 */
export function validateOwnership(spec: ParsedSpec, config: MinspecConfig): ValidationViolation[] {
  const specType = (spec.frontmatter.type ?? '').toLowerCase();
  const tier = spec.frontmatter.tier;
  // Fire only once the spec has entered the build path — "plan in-progress or later"
  // (FR-3), NOT merely clarify-done. A spec parked after Clarify but not yet planned/
  // built owns no code yet, so requiring a declaration there is premature (Slice-2
  // backfill finding: the earlier `clarify === 'done'` trigger false-flagged four
  // never-implemented specs — SPEC-026/027/031/034).
  const plan = spec.frontmatter.phases.plan;
  const inBuildPath = plan === 'in-progress' || plan === 'done';
  if (!isPrimarySpec(specType) || TIER_RANK[tier] < 3 || !inBuildPath) {
    return [];
  }
  const raw = spec.raw;
  const out: ValidationViolation[] = [];

  const implTokens = fmListField(raw, 'implements');
  const isNoneEscape = implTokens.length === 1 && implTokens[0].toLowerCase() === 'none';
  const reason = rawFrontmatterField(raw, 'implements_reason');
  // A real declaration = ≥1 token the gate would actually OWN (isValidOwnedPath). A
  // token that owns nothing (bareword, infra, wrong-ext) leaves the gate un-armed, so
  // it does not satisfy the requirement — it counts as still-missing.
  const declaresCode = implTokens.some(isValidOwnedPath);
  const validEscape = isNoneEscape && reason !== undefined;

  // Missing-direction (#137): no owned-path declaration and no satisfied escape.
  if (!declaresCode && !validEscape) {
    out.push({
      rule: 'ownership.implements.missing',
      severity: config.ownershipDeclaration === 'error' ? 'error' : 'warning',
      message: `${tier} spec past Clarify does not declare its owned code (implements:).`,
      fixHint:
        'Add an `implements:` frontmatter list of the repo-relative code paths this spec creates/owns (e.g. `implements: [packages/minspec/src/lib/foo.ts]`) — or, for a spec that owns no code, `implements: none` plus a one-line `implements_reason:`. This is what arms the spec-gate for this spec (SPEC-038 / #460).',
    });
  }

  // Validity-direction (FR-4/AC-4): flag a declared path that ESCAPES the repo
  // (absolute / `..`). NOT infra/wrong-ext tokens — the gate's `consider()` silently
  // skips those (they own nothing, harmlessly), so flagging them would be stricter
  // than the gate and false-positive a valid spec (#812). The `none` escape is exempt.
  const paths = isNoneEscape ? [] : implTokens;
  const bad = [...paths, ...fmListField(raw, 'affects')].filter(isEscapingPath);
  if (bad.length > 0) {
    out.push({
      rule: 'ownership.implements.invalid',
      severity: 'error',
      message: `implements:/affects: contains invalid owned-code path(s): ${bad.join(', ')}.`,
      fixHint:
        'Each entry must be a repo-relative path to a source file — no absolute paths, no `../` escapes, no build/vendored dirs, and a source extension. A not-yet-created path is fine (greenfield ownership). Fix or remove the offending token(s).',
    });
  }

  return out;
}

/**
 * `implement.claimed-without-evidence` (#1751) — the direction `validateOwnership`
 * does not check. `validateOwnership` asserts a declared `implements:` path is
 * well-shaped, existing-or-not-yet — a not-yet-created path is valid GREENFIELD
 * ownership by design (FR-4/AC-3). But nothing previously cross-checked the other
 * way: when `phases.implement` is `in-progress`/`done` — i.e. the spec is actively
 * claiming implementation progress or completion — nothing asserted that the paths
 * it names actually exist. SPEC-065's backfill claimed `implement: in-progress`
 * while none of its five declared `implements:` files existed on disk; only an LLM
 * review panel caught it (PR #1661), because no deterministic rule did.
 *
 * Fires (severity from `config.implementEvidence`, `warn` by default — same FR-7
 * ratchet SPEC-038's `ownershipDeclaration` used) when ALL of:
 *  - `phases.implement` is `in-progress` or `done`, and
 *  - the spec declares one or more owned-code `implements:` paths (the `none`
 *    escape is exempt — it declares no paths to check), and
 *  - at least one declared path does not exist on disk.
 *
 * `pathExists` is a caller-supplied resolver, not a direct fs read: this module is
 * filesystem-free by design (see header comment), so the existence LOOKUP lives in
 * the caller and only the DECISION lives here — mirroring how `knownEpicRefs` /
 * `knownArtifactRefs` / `siblingShardFiles` push their own I/O up a layer. Omitting
 * the resolver skips the check entirely (no false positive from a caller without
 * filesystem access, the same no-false-positive contract every other optional
 * resolver in `ValidateSpecOptions` keeps).
 *
 * Only tokens `isValidOwnedPath` accepts are checked — a malformed token is already
 * flagged by `ownership.implements.invalid`, and checking a token that owns nothing
 * would just be noise on top of that finding.
 */
export function validateImplementEvidence(
  spec: ParsedSpec,
  config: MinspecConfig,
  pathExists?: (repoRelativePath: string) => boolean,
): ValidationViolation[] {
  if (!pathExists) return [];

  const specType = (spec.frontmatter.type ?? '').toLowerCase();
  if (!isPrimarySpec(specType)) return []; // implements: belongs to the primary/requirements artifact

  const implementPhase = spec.frontmatter.phases.implement;
  if (implementPhase !== 'in-progress' && implementPhase !== 'done') return [];

  const raw = spec.raw;
  const implTokens = fmListField(raw, 'implements');
  const isNoneEscape = implTokens.length === 1 && implTokens[0].toLowerCase() === 'none';
  if (isNoneEscape) return []; // declares no code — nothing to have evidence for

  const codeTokens = implTokens.filter(isValidOwnedPath);
  if (codeTokens.length === 0) return []; // no well-shaped path declared — ownership.implements.missing/invalid already cover this

  const missing = codeTokens.filter((t) => !pathExists(t));
  if (missing.length === 0) return [];

  return [{
    rule: 'implement.claimed-without-evidence',
    severity: config.implementEvidence === 'error' ? 'error' : 'warning',
    message: `Spec claims phases.implement: ${implementPhase} but declared implements: path(s) do not exist on disk: ${missing.join(', ')}.`,
    fixHint: 'Either create the missing file(s), correct the implements: path(s) to what actually landed, or move phases.implement back to a state that matches reality (e.g. "pending") until the code exists. A spec claiming active/finished implementation work while owning zero real files is a false signpost (#1751).',
  }];
}

/**
 * Which close-out state a spec is in (#1595), or undefined for neither. Shared by the
 * validator rules below and by the close-out producer (`scripts/lib/close-finished-specs.ts`),
 * so the gate and the writer cannot disagree about what "finished" means.
 *
 *  - `finished`: `phases.implement` is `in-progress`, the task list has items and every one
 *    is ticked, and the code it owns is on disk: every well-shaped `implements:` path exists,
 *    or the spec declares `implements: none`. A spec that declares no `implements:` at all is
 *    never finished: nothing ties its ticks to code.
 *  - `phantom`: `phases.implement` is `in-progress`, the list has items and NONE is ticked,
 *    and the spec declares code paths that all exist. That is SPEC-038's shape in #1595:
 *    the build merged, nothing ticked a box, and the signpost pointed at finished work.
 *
 * Silent (undefined) when the count is not knowledge: no tally, an empty list, or an
 * unterminated fence. Silent when an approval verdict is supplied and is not `approved`:
 * closing such a spec would not derive `done` (`deriveStatus`, INV-1).
 */
export function implementCloseoutKind(
  spec: ParsedSpec,
  taskTally: CloseoutTaskTally | undefined,
  pathExists: ((repoRelativePath: string) => boolean) | undefined,
  approvalState?: ApprovalStatus,
): 'finished' | 'phantom' | undefined {
  if (!taskTally || !pathExists) return undefined;
  if (!isPrimarySpec((spec.frontmatter.type ?? '').toLowerCase())) return undefined;
  if (spec.frontmatter.phases.implement !== 'in-progress') return undefined;
  if (approvalState !== undefined && approvalState !== 'approved') return undefined;
  if (taskTally.total === 0 || taskTally.unterminatedFence) return undefined;

  const implTokens = fmListField(spec.raw, 'implements');
  const isNoneEscape = implTokens.length === 1 && implTokens[0].toLowerCase() === 'none';
  const codeTokens = implTokens.filter(isValidOwnedPath);
  const codeOnDisk = codeTokens.length > 0 && codeTokens.every((t) => pathExists(t));

  if (taskTally.remaining === 0 && (isNoneEscape || codeOnDisk)) return 'finished';
  if (taskTally.remaining === taskTally.total && codeOnDisk) return 'phantom';
  return undefined;
}

/**
 * `implement.finished-not-closed` and `implement.phantom-hole` (#1595) - the terminal
 * half of the lifecycle that no rule checked. `validateImplementEvidence` asks whether a
 * spec claiming implementation owns real files; nothing asked whether a spec whose build
 * has landed was ever closed. Severity from `config.implementCloseout` (`warn` default).
 */
export function validateImplementCloseout(
  spec: ParsedSpec,
  config: MinspecConfig,
  options: Pick<ValidateSpecOptions, 'taskTally' | 'pathExists' | 'approvalState'> = {},
): ValidationViolation[] {
  const kind = implementCloseoutKind(spec, options.taskTally, options.pathExists, options.approvalState);
  if (!kind) return [];
  const severity = config.implementCloseout === 'error' ? 'error' : 'warning';
  if (kind === 'finished') {
    return [{
      rule: 'implement.finished-not-closed',
      severity,
      message: `Every task is ticked and the declared code is on disk, but phases.implement is still in-progress (${options.taskTally?.total} of ${options.taskTally?.total} tasks done).`,
      fixHint: 'Close the implement phase: set phases.implement to done and status to the value it then derives (done), on this file and on each sibling that mirrors them. The drain\'s close-out step (scripts/lib/close-finished-specs.ts) does this as minspec-sdd[bot] with the commit that ticked the last task cited as evidence (#1595).',
    }];
  }
  return [{
    rule: 'implement.phantom-hole',
    severity,
    message: `Every declared implements: path is on disk, but none of the ${options.taskTally?.total} tasks is ticked: the signpost will point at this spec as unstarted work.`,
    fixHint: 'Check each task against the merged code and tick the ones that landed (cite the pull request), or untick nothing and move phases.implement back if the code is not this spec\'s build. Ticks are never written by a machine without per-task evidence (#1595).',
  }];
}

/**
 * Errors that approving this spec would NEWLY introduce (#1317).
 *
 * Approval does not merely record a signature — it ADVANCES the spec's phase map
 * (`phasesForApproval`: specify/clarify → `done`, and the first unfinished
 * implementing-band phase → `in-progress`). Several rules are gated on that map,
 * so the set of rules that apply to a spec is different before and after the
 * advance. Validating only the pre-advance state therefore has a blind spot
 * exactly the size of "rules that the advance itself arms".
 *
 * `validateOwnership` sits squarely in that blind spot: it fires only once
 * `phases.plan` is `in-progress`/`done`, which is the state approval CREATES. Three
 * specs were approved through that gap (SPEC-051 #1300, SPEC-048 + SPEC-049 #1348);
 * each turned `main` red on the next validator run, on a file the failing PR had
 * never touched.
 *
 * Returns only errors the advance INTRODUCES — a pre-existing error is excluded, so
 * a refusal never names the wrong cause. Empty result = approving is safe.
 * Config-respecting by construction: it re-runs the same `validateSpec` with the
 * same config, so a repo on the default `ownershipDeclaration: 'warn'` sees no new
 * refusals (FR-7 ratchet). Pure — no fs, no mutation of the input.
 */
export function violationsIntroducedByApproval(
  spec: ParsedSpec,
  config: MinspecConfig,
  options: ValidateSpecOptions = {},
): ValidationViolation[] {
  return violationsIntroducedByPhases(
    spec,
    config,
    // Spread the original first so every required `Phase` key is present:
    // `phasesForApproval` returns the open-ended `PhaseState`, while frontmatter
    // requires the complete `Record<Phase, PhaseStatus>`.
    { ...spec.frontmatter.phases, ...phasesForApproval(spec.frontmatter.phases) },
    options,
  );
}

/**
 * Generalisation of {@link violationsIntroducedByApproval} to ANY phase-map move (#1380):
 * the errors `newPhases` introduces that `spec` does not already carry. Every writer of
 * the phase map (approval, `transitionPhase`, a future queue consumer) asks this same
 * question, so the answer lives in one place.
 */
export function violationsIntroducedByPhases(
  spec: ParsedSpec,
  config: MinspecConfig,
  newPhases: ParsedSpec['frontmatter']['phases'],
  options: ValidateSpecOptions = {},
): ValidationViolation[] {
  // Identity includes the message: two instances of the same rule (e.g. two bad
  // paths) are distinct findings, and collapsing them by rule alone would let a
  // newly-introduced one hide behind a pre-existing one.
  const identity = (v: ValidationViolation): string => `${v.rule}\x00${v.message}`;
  const errorsOf = (s: ParsedSpec): ValidationViolation[] =>
    validateSpec(s, config, options).violations.filter((v) => v.severity === 'error');

  const before = new Set(errorsOf(spec).map(identity));

  // Only the phase map moves. `raw` is deliberately left untouched: every
  // raw-reading rule then behaves identically on both sides and cancels out of the
  // diff, which keeps this focused on precisely the phase-gated rules.
  const advanced: ParsedSpec = {
    ...spec,
    frontmatter: {
      ...spec.frontmatter,
      phases: newPhases,
    },
  };

  return errorsOf(advanced).filter((v) => !before.has(identity(v)));
}

export function validateSpec(
  spec: ParsedSpec,
  config: MinspecConfig,
  options: ValidateSpecOptions = {},
): ValidationResult {
  const {
    knownEpicRefs,
    approvalState,
    explicitTerminal,
    knownArtifactRefs,
    siblingShardFiles,
    specSetStatusFiles,
  } = options;
  const tier = spec.frontmatter.tier;
  const raw = spec.raw;
  const rawLower = raw.toLowerCase();
  const violations: ValidationViolation[] = [];

  // Spec→code ownership declaration (SPEC-038 / #460).
  violations.push(...validateOwnership(spec, config));
  // #1912 — the status line carries a value and nothing else (raw-text rule).
  violations.push(...validateStatusAnnotation(spec, config));
  violations.push(...validateFrontmatterProse(spec, config));

  // Implement-phase evidence (#1751) — the opposite direction from ownership:
  // does a spec CLAIMING implement progress/completion actually own real files?
  violations.push(...validateImplementEvidence(spec, config, options.pathExists));
  // Implement close-out (#1595): a spec whose build has landed but was never closed.
  violations.push(...validateImplementCloseout(spec, config, options));

  // 0. Epic reference (soft — warnings only, DR-013 FR-9). Two failure modes,
  //    both leave the spec stranded under "(no epic)":
  //      a. epic.unresolved — an `epic:` ref matching no registered epic.
  //      b. epic.missing    — no `epic:` at all, in a repo that HAS registered
  //         epics. Gated on a non-empty registry: a pre-epic repo is legitimately
  //         epic-less (graceful degradation), and omitting `knownEpicRefs` skips
  //         the check entirely (callers without registry access stay quiet).
  //    The asymmetry that let SPEC-004 sit orphaned: only (a) was checked, so a
  //    spec that simply never got an `epic:` line slipped past silently.
  //    Strip any inline title comment (`epic: EPIC-001  # Title`) before matching.
  const epicRef = epicRefValue(spec.frontmatter.epic);
  if (epicRef) {
    if (knownEpicRefs && !knownEpicRefs.has(epicRef.toLowerCase())) {
      violations.push({
        rule: 'epic.unresolved',
        severity: 'warning',
        message: `Epic "${epicRef}" does not match any registered epic.`,
        fixHint: 'Create the epic (MinSpec: Create Epic) or fix the ref to an existing EPIC-NNN id or slug. The spec stays grouped under "(no epic)" until then.',
      });
    }
  } else if (knownEpicRefs && knownEpicRefs.size > 0) {
    violations.push({
      rule: 'epic.missing',
      severity: 'warning',
      message: 'Spec has no epic reference but epics are registered.',
      fixHint: 'Add an `epic: EPIC-NNN` frontmatter line (MinSpec: Create Epic, or run epic backfill). The spec stays grouped under "(no epic)" until then.',
    });
  }

  // 0b. Closed-set frontmatter — the symmetric primitive (#137). For each
  //     closed-set field assert BOTH directions: present ⇒ valid (a
  //     present-but-unrecognized value is silently coerced by the parser to a
  //     default and shown as if real — a signpost-lie, #115) AND required ⇒
  //     present (a missing required field, the half of the asymmetry that
  //     stranded SPEC-004's epic — see DR-003 Phase 4). WARN, never block:
  //     foreign-but-valid vocabularies (`draft`) and incremental authoring are
  //     legitimate. Field set is derived from the schema (CLOSED_SET_FIELDS),
  //     not scattered literals.
  //
  //     The spec's `type` (lowercased; `''` for a single-file spec) drives the
  //     type-conditional `requiredWhen` rules — e.g. tier is required only for a
  //     primary spec (#103), so the gate needs the type. It also drives the
  //     split-layout phase/acceptance checks below, so it is computed once here.
  const specType = (spec.frontmatter.type ?? '').toLowerCase();
  for (const field of CLOSED_SET_FIELDS) {
    checkClosedSetField(raw, field, specType, violations, knownArtifactRefs);
  }

  // 0c. Literal-status mirror drift (SPEC-022 / INV-4). The literal `status:` line
  //     is a tool-written MIRROR of the derived status; a hand-edit (or the #148
  //     phases/status desync) makes it lie. When the caller supplies an approval
  //     verdict, assert literal == deriveStatus and WARN on drift — never an
  //     error (incremental authoring + foreign vocabularies must not block), same
  //     symmetric discipline as the #137 closed-set gate. Skipped when no verdict
  //     is supplied (no false positive). The gate/CI read DERIVED status, never
  //     the literal line, so a stale literal can never gate — this only surfaces it.
  if (approvalState !== undefined) {
    const literal = rawFrontmatterField(raw, 'status');
    const derived = deriveStatus(
      spec.frontmatter.phases as PhaseState,
      approvalState,
      explicitTerminal,
    );
    // Only flag a PRESENT literal that disagrees — an absent literal is the
    // #115 missing-status gate's concern (handled above), not a mirror drift.
    if (literal !== undefined && literal !== derived) {
      violations.push({
        rule: 'status.mirror-drift',
        severity: 'warning',
        message: `Literal status "${literal}" disagrees with the derived status "${derived}".`,
        fixHint: `The "status:" line is a tool-written mirror of the derived status (computed from {phases, approval}). It reads "${literal}" but should be "${derived}". Re-run a lifecycle action (Approve / Advance Phase) to rewrite the mirror, or fix the phases/approval state — the gate and CI use the DERIVED status, so the literal is only a cache that has drifted.`,
      });
    }
  }

  // Split-layout (#93): a spec whose phases are split across sibling files
  // (`type: requirements | design | tasks`, one phase per file) does NOT carry
  // every `## Phase` section in one file — a `design` file legitimately has no
  // `## Plan`. The in-file phase-section + acceptance-criteria checks below assume
  // a single-file spec, so they are skipped for split-layout phase files (the
  // sibling files carry those). Cross-file coverage (do all required phase files
  // exist for the tier?) is a separate, deferred concern.
  const isSplitLayout = SPLIT_LAYOUT_TYPES.has(specType);

  // 1. Required-phase sections must be present and non-empty (single-file only).
  if (!isSplitLayout) {
    const required: Phase[] = config.phaseMappings[tier]?.requiredPhases ?? [];
    for (const phase of required) {
      const content = spec.phaseSections[phase];
      const empty = !content || content.body.trim() === '';
      if (empty) {
        violations.push({
          rule: `section.${phase}.empty`,
          severity: TIER_RANK[tier] >= 3 ? 'error' : 'warning',
          message: `Required "${phase}" section is missing or empty for ${tier}.`,
          fixHint: `Add a "## ${cap(phase)}" section with content. ${tier} requires the ${required.map(cap).join(' → ')} phases.`,
        });
      }
    }
  }

  // 2. Acceptance criteria (T3/T4). Belongs to the specify/requirements phase, so
  //    in split-layout only the `requirements` file carries it. Delegated to
  //    `checkAcceptanceCriteria` (#654) — the same function the commit/CI gate
  //    calls, so the rule cannot drift between the two surfaces.
  const acViolation = checkAcceptanceCriteria(spec);
  if (acViolation) violations.push(acViolation);

  // 3. Aspect-conditional artifacts. Mockups / schemas / diagrams are
  //    DESIGN-phase deliverables, so in split-layout they live in the `design`
  //    file: a requirements/tasks file that merely references a UX/API/data
  //    surface must not be flagged for a missing artifact that belongs to its
  //    sibling design file (#93 class). Detection is still reported; only the
  //    artifact-requirement violations are gated to design + single-file.
  const declaredAspects = parseDeclaredAspects(raw);
  const detectedAspects = detectAspects(rawLower);
  const effectiveAspects = ASPECTS.filter(
    (a) => declaredAspects.includes(a) || detectedAspects.includes(a),
  );
  const aspectArtifactFile = !isSplitLayout || specType === 'design';
  const sev = aspectArtifactFile ? aspectSeverity(tier) : null;
  if (sev) {
    for (const ar of ASPECT_RULES) {
      if (!effectiveAspects.includes(ar.aspect)) continue;
      if (ar.satisfied(raw)) continue;
      // Detected-only (not declared) aspects soften to warning to limit false positives.
      const detectedOnly = !declaredAspects.includes(ar.aspect);
      violations.push({
        rule: ar.rule,
        severity: detectedOnly && sev === 'error' ? 'warning' : sev,
        message: ar.message,
        fixHint: ar.fixHint,
      });
    }
  }

  // 4. Dangling park reference (#40). A "parked/tracked/filed as a separate issue"
  //    claim with no adjacent `#NNN` / issue URL silently loses parked work (SPEC-005).
  //    WARN only — Tier 0, link-existence is a deferred network concern (DR-004).
  if (hasDanglingParkRef(raw)) {
    violations.push({
      rule: 'park-ref.dangling',
      severity: 'warning',
      message: 'A "parked/tracked as a separate issue" claim has no linked issue.',
      fixHint: 'Add the issue link inline (e.g. `(#NNN)` or a `.../issues/NNN` URL). A park claim with no link silently loses the parked work — file the issue (e.g. `gh issue create`) and link it.',
    });
  }

  // 5. Shard-id consistency (#439). ERROR — see the section above for why this
  //    does not follow the warning-only discipline of the other dir-level checks.
  if (siblingShardFiles) {
    violations.push(...validateShardIdConsistency(siblingShardFiles).violations);
  }

  // 5b. Spec-set literal status agreement (SPEC-212 / #972). WARNING only (DQ-3): a
  //     design.md / tasks.md whose literal `status:` lags requirements.md's, or cannot
  //     be read. Never changes `complete`.
  if (specSetStatusFiles) {
    violations.push(...validateSpecSetStatusAgreement(specSetStatusFiles).violations);
  }

  const complete = !violations.some((v) => v.severity === 'error');

  return {
    specId: spec.frontmatter.id,
    tier,
    complete,
    violations,
    detectedAspects,
    declaredAspects,
    effectiveAspects,
  };
}

// ─── Split-layout cross-file coverage (#111) ─────────────────────────────────
//
// The #93 fix made validateSpec SKIP the in-file `## Phase` section + acceptance
// + aspect checks for a split-layout phase file (`type: requirements|design|tasks`)
// — correct, because a `design` file has no `## Plan` by design (the file IS its
// phase, Model A). But that skip is per-FILE; nothing then asserts the directory's
// SET of sibling files covers the tier's required phases. So a T3 spec dir holding
// only requirements.md (no design.md / tasks.md) validated clean — the gate that
// should reject a missing sibling phase FILE never existed (the asymmetry: per-file
// "this file is fine" was checked, dir-level "are all required phase files here?"
// was not). This closes that half.
//
// Severity is WARNING, never error — mirroring the #137/#103 frontmatter gates and
// for the same reason: incremental authoring is legitimate. A spec mid-Specify
// legitimately has only requirements.md; blocking its approval would punish normal
// in-progress work (and would newly fail ~10 real, hand-authored T3/T4 spec dirs
// that carry only requirements.md). We surface the missing-coverage gap so it can't
// pass *silently*, without converting "in progress" into a hard block. The in-file
// `section.*.empty` error still applies to SINGLE-FILE specs (unchanged).

/** Split-layout `type` → the SDD phase that file embodies (Model A, #93/#111). */
const SPLIT_TYPE_PHASE: Record<string, Phase> = {
  requirements: 'specify',
  design: 'plan',
  tasks: 'tasks',
};

/**
 * The required phases that map to a DEDICATED split-layout file, in tier order.
 * Only specify/plan/tasks have their own sibling file (requirements/design/tasks).
 * `clarify` lives inside requirements.md and `implement` inside tasks.md (see
 * spec-layout PHASE_FILE_MAP), so they are NOT separately-required FILES — a dir
 * is not "missing a clarify file". This keeps the coverage check to the three
 * real artifacts and avoids demanding files the layout never produces.
 */
function requiredSplitPhases(tier: Tier, config: MinspecConfig): Phase[] {
  const required = config.phaseMappings[tier]?.requiredPhases ?? [];
  const fileBacked = new Set<Phase>(Object.values(SPLIT_TYPE_PHASE));
  return required.filter((p) => fileBacked.has(p));
}

/** One sibling file in a split-layout spec directory, reduced to what coverage needs. */
export interface SplitLayoutFile {
  /** The file's `type:` frontmatter, lowercased (`requirements` | `design` | `tasks`). */
  readonly type: string;
  /** The file's `tier:` frontmatter, used to pick the tier when present. */
  readonly tier?: Tier;
}

export interface SplitLayoutCoverageResult {
  /** true when the file set is NOT a split layout at all (no `type:` files seen). */
  readonly notSplitLayout: boolean;
  /** Coverage violations (always warning severity). Empty when fully covered. */
  readonly violations: ValidationViolation[];
}

/**
 * Validate that a split-layout spec DIRECTORY's set of sibling files covers the
 * tier's required, file-backed phases (#111). Pure: takes the already-parsed
 * sibling files (their `type` + `tier`), no filesystem. Callers (the validate
 * command, the CI frontmatter script) assemble the set per directory and pass it.
 *
 * - Returns `notSplitLayout: true` (and no violations) when NONE of the files carry
 *   a split `type:` — a directory of single-file specs is not this check's concern;
 *   each is validated in-file by validateSpec as before.
 * - Otherwise, for each required file-backed phase whose `type` is absent from the
 *   set, emits a WARNING `split-coverage.<type>.missing`. Warning (never error) so a
 *   mid-authoring dir (only requirements.md) is surfaced but not blocked.
 *
 * The tier is taken from the requirements file's `tier:` when present (the primary
 * artifact carries it, #103), else the first file that declares one, else falls
 * back to the supplied `fallbackTier`. A dir with no declared tier anywhere uses
 * the fallback so coverage still runs rather than silently skipping.
 */
export function validateSplitLayoutCoverage(
  files: readonly SplitLayoutFile[],
  config: MinspecConfig,
  fallbackTier: Tier = 'T2',
): SplitLayoutCoverageResult {
  const splitFiles = files.filter((f) => SPLIT_LAYOUT_TYPES.has(f.type));
  if (splitFiles.length === 0) {
    return { notSplitLayout: true, violations: [] };
  }

  // Tier: prefer the requirements (primary) file's tier, then any file's tier, then
  // the fallback. A split dir's authoritative ceremony level lives on requirements.
  const requirementsFile = splitFiles.find((f) => f.type === 'requirements');
  const tier: Tier =
    requirementsFile?.tier ??
    splitFiles.find((f) => f.tier)?.tier ??
    fallbackTier;

  const presentTypes = new Set(splitFiles.map((f) => f.type));
  const violations: ValidationViolation[] = [];

  for (const phase of requiredSplitPhases(tier, config)) {
    // The split `type` whose file embodies this phase (specify→requirements, …).
    const type = (Object.keys(SPLIT_TYPE_PHASE) as string[]).find(
      (t) => SPLIT_TYPE_PHASE[t] === phase,
    );
    if (!type || presentTypes.has(type)) continue;
    violations.push({
      rule: `split-coverage.${type}.missing`,
      severity: 'warning',
      message: `Split-layout spec is missing its ${type}.md — ${tier} requires the ${cap(phase)} phase, which lives in ${type}.md.`,
      fixHint: `Add a sibling "${type}.md" (\`type: ${type}\`) carrying the ${cap(phase)} phase. ${tier} requires ${requiredSplitPhases(tier, config).map((p) => cap(p)).join(' → ')}. A split spec missing a required phase file is incomplete — the phase isn't covered by any sibling.`,
    });
  }

  return { notSplitLayout: false, violations };
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ─── Cross-artifact status monotonicity (#277) ────────────────────────────────
//
// A split-layout spec's parent requirements artifact must not lag behind its
// children. The #112 sibling instance: SPEC-004's requirements.md derived
// `specifying` while tasks.md derived `implementing` and the harness was built +
// run — the parent said not-started, the child said in-progress, and nothing
// asserted the parent's derived status is ≥ its children's. This closes that gap.
//
// Severity is WARNING, never error — same discipline as the #137/#103/#111 gates:
// incremental authoring is legitimate (a parent transiently behind a child is a
// normal mid-authoring state), so we SURFACE the desync without blocking. The gate
// reads DERIVED status (deriveStatus), never the literal `status:` line, so a stale
// mirror can never produce a false monotonicity warning.
//
// Lifecycle order (the comparison): new < specifying < planning < implementing < done. The
// explicit terminals (archived / a future superseded) are NOT ranked here — they
// are human acts orthogonal to the in-progress lane (INV-6), so an artifact in an
// explicit terminal is excluded from the comparison rather than forced into the
// order.

/** Lifecycle rank for the monotonicity comparison; explicit terminals are unranked. */
const LIFECYCLE_RANK: Partial<Record<SpecStatus, number>> = {
  new: 0,
  specifying: 1,
  planning: 2, // DR-069 (#886): approved, pre-implement — ranks above specifying, below implementing
  implementing: 3,
  done: 4,
};

/**
 * One sibling file in a split-layout spec directory, with everything needed to
 * DERIVE its status (#277). Callers (the validate command, the CI script) read
 * each sibling's frontmatter and approval verdict and assemble the set. Mirrors
 * `SplitLayoutFile`, adding the derive inputs.
 */
export interface StatusMonotonicityFile {
  /** The file's `type:` frontmatter, lowercased (`requirements` | `design` | `tasks`). */
  readonly type: string;
  /** The file's `phases:` map (phase → PhaseStatus), fed to `deriveStatus`. */
  readonly phases: PhaseState;
  /** The file's approval verdict, fed to `deriveStatus`. Defaults to `unapproved`. */
  readonly approvalState?: ApprovalStatus;
  /** The file's explicit terminal (archived), if any — fed to `deriveStatus`. */
  readonly explicitTerminal?: ExplicitTerminal;
}

export interface StatusMonotonicityResult {
  /** true when the set is NOT a split layout with a requirements parent to compare. */
  readonly notSplitLayout: boolean;
  /** Monotonicity violations (always warning severity). Empty when monotone. */
  readonly violations: ValidationViolation[];
}

/** Derive a file's status, defaulting an absent approval verdict to `unapproved`. */
function deriveFileStatus(f: StatusMonotonicityFile): SpecStatus {
  return deriveStatus(f.phases, f.approvalState ?? 'unapproved', f.explicitTerminal);
}

/**
 * Validate that a split-layout spec DIRECTORY's parent requirements status is ≥
 * the max of its child design/tasks statuses, in lifecycle order (#277). Pure:
 * takes the already-parsed sibling files (type + phases + approval), no filesystem.
 *
 * - Returns `notSplitLayout: true` (no violations) when the set has no `requirements`
 *   file to act as parent (a single-file or design/tasks-only set is not this
 *   check's concern — there is no cross-artifact parent to compare).
 * - Otherwise compares the parent's DERIVED status against the max DERIVED child
 *   status; a parent strictly behind its highest child emits a WARNING
 *   `status.cross-artifact.regression`. Warning (never error) so a transient
 *   mid-authoring lag is surfaced but not blocked.
 *
 * Children/parent in an explicit terminal (archived) are excluded from the
 * comparison (their status is unranked, INV-6): a terminal artifact does not sit
 * on the in-progress lane the monotonicity assertion is about.
 */
export function validateStatusMonotonicity(
  files: readonly StatusMonotonicityFile[],
): StatusMonotonicityResult {
  const splitFiles = files.filter((f) => SPLIT_LAYOUT_TYPES.has(f.type));
  const parent = splitFiles.find((f) => f.type === 'requirements');
  if (!parent) {
    return { notSplitLayout: true, violations: [] };
  }

  const parentStatus = deriveFileStatus(parent);
  const parentRank = LIFECYCLE_RANK[parentStatus];
  // A parent in an explicit terminal is off the lane — nothing to assert.
  if (parentRank === undefined) {
    return { notSplitLayout: false, violations: [] };
  }

  // Highest-ranked child on the in-progress lane (terminals excluded).
  let maxChildStatus: SpecStatus | undefined;
  let maxChildRank = -1;
  for (const child of splitFiles) {
    if (child.type === 'requirements') continue;
    const status = deriveFileStatus(child);
    const rank = LIFECYCLE_RANK[status];
    if (rank === undefined) continue; // terminal child — unranked
    if (rank > maxChildRank) {
      maxChildRank = rank;
      maxChildStatus = status;
    }
  }

  const violations: ValidationViolation[] = [];
  if (maxChildStatus !== undefined && parentRank < maxChildRank) {
    violations.push({
      rule: 'status.cross-artifact.regression',
      severity: 'warning',
      message: `Parent requirements status "${parentStatus}" is behind a child artifact at "${maxChildStatus}".`,
      fixHint: `A split-layout spec's requirements.md must not lag its design/tasks siblings (lifecycle order new < specifying < implementing < done). The parent derives "${parentStatus}" but a child derives "${maxChildStatus}" — advance/approve the requirements artifact so the parent is at or ahead of its children, or roll the child back. The cross-artifact desync makes the SPECS pane show the parent as less progressed than work that is already underway.`,
    });
  }

  return { notSplitLayout: false, violations };
}

// ─── Spec-set literal status agreement (SPEC-212 / #972) ──────────────────────
//
// Inside one `SPEC-NNN-*/` spec-set, `status:` is authored per file, and the approve
// command writes the new status to requirements.md only. Siblings keep whatever they
// were drafted with, so every approval opens a gap and "may work proceed?" depends on
// which file the reader opens. This rule flags a design.md / tasks.md whose LITERAL
// status ranks strictly below requirements.md's.
//
// Two models of "status" sit next to each other here and must not be conflated (FR-5):
//  - THIS rule (`status.spec-set.lag`) compares one file's LITERAL `status:` line with a
//    sibling's literal line: the signpost a reader actually sees. Direction: sibling
//    behind parent, the shape every approval creates.
//  - `status.cross-artifact.regression` (#277, `validateStatusMonotonicity` above)
//    compares DERIVED status (`deriveStatus`), and runs the opposite direction: parent
//    behind child. A stale literal is invisible to it by design.
//  - `status.mirror-drift` (`validateSpec`, SPEC-022 / SPEC-059) compares ONE file's
//    literal line with that same file's own derivation, never with a sibling.
//
// The literal line is read raw (`rawFrontmatterField`), never through `parseSpec`,
// because the parser coerces an absent or unknown status to `new`, which would make a
// missing witness indistinguishable from a real `new` (SPEC-212 design.md, D2). A file
// whose status cannot be read is reported as `status.spec-set.unreadable`, never skipped
// (invariant 2: a missing witness fails visibly).
//
// Severity is WARNING for both ids (DQ-3): approving requirements.md legitimately opens
// the lag until the siblings are bumped, so an error would red-gate every approval.
// A sibling AHEAD of requirements.md passes (DQ-2), as does a terminal sibling under a
// ranked requirements.md (D5). A terminal requirements.md (archived / superseded)
// requires each sibling to carry the same terminal (FR-2).

/** The files of a spec-set this rule reads, in report order (FR-1). */
export const SPEC_SET_STATUS_FILE_NAMES = ['requirements.md', 'design.md', 'tasks.md'] as const;

/** One file of a `SPEC-NNN-*` directory set, as read from disk (FR-1). */
export interface SpecSetStatusFile {
  /** Basename: 'requirements.md' | 'design.md' | 'tasks.md'. */
  readonly fileName: string;
  /** The file's text after prepareText (LF), or undefined when the read failed. */
  readonly raw: string | undefined;
  /** The read error's message, when raw is undefined. */
  readonly readError?: string;
}

export interface SpecSetStatusResult {
  /** true when the set has no requirements.md (FR-1): nothing is asserted. */
  readonly notApplicable: boolean;
  /** Always severity 'warning' (DQ-3). Empty when the set agrees. */
  readonly violations: ValidationViolation[];
}

type LiteralStatus =
  | { readonly kind: 'ok'; readonly status: SpecStatus }
  | { readonly kind: 'unreadable'; readonly reason: string };

/** Read one file's literal top-level `status:` value, or why it cannot be read. */
function literalStatusOf(f: SpecSetStatusFile): LiteralStatus {
  if (f.raw === undefined) {
    return { kind: 'unreadable', reason: `the file could not be read (${f.readError ?? 'unknown error'})` };
  }
  if (!FRONTMATTER_BLOCK_RE.test(f.raw)) {
    return { kind: 'unreadable', reason: 'it has no frontmatter block' };
  }
  const value = rawFrontmatterField(f.raw, 'status');
  if (value === undefined) {
    return { kind: 'unreadable', reason: 'its frontmatter has no "status:" line' };
  }
  if (!SPEC_STATUS_SET.has(value)) {
    return { kind: 'unreadable', reason: `its "status:" value "${value}" is not a known status (${SPEC_STATUSES.join(', ')})` };
  }
  return { kind: 'ok', status: value as SpecStatus };
}

function unreadableViolation(fileName: string, reason: string): ValidationViolation {
  return {
    rule: 'status.spec-set.unreadable',
    severity: 'warning',
    message: `Cannot read ${fileName}'s status: ${reason}, so its agreement with the rest of the spec-set is unknown.`,
    fixHint: `Give ${fileName} a frontmatter "status:" line with one of: ${SPEC_STATUSES.join(', ')}. Status is excluded from the approval hash, so this edit never voids an approval.`,
  };
}

/**
 * Validate that a `SPEC-NNN-*` spec-set's design.md and tasks.md do not carry a
 * LITERAL `status:` behind requirements.md's (SPEC-212). Pure: no filesystem, no clock;
 * `readSpecSetStatusFiles` (spec-layout.ts) assembles the input from disk.
 *
 * - No requirements.md entry → `notApplicable: true`, no violations (FR-1).
 * - An unreadable status (failed read, no frontmatter, no `status:` line, unknown value)
 *   → one `status.spec-set.unreadable` warning naming the file (FR-3). An unreadable
 *   requirements.md leaves nothing to compare, so no lag is reported for any sibling.
 * - Ranked requirements.md: a sibling ranked strictly lower → `status.spec-set.lag`
 *   (FR-2). Ahead (DQ-2) or terminal (D5) passes.
 * - Terminal requirements.md: a sibling whose status differs → `status.spec-set.lag`.
 *
 * See the section comment for how this differs from `status.cross-artifact.regression`
 * and `status.mirror-drift`.
 */
export function validateSpecSetStatusAgreement(
  files: readonly SpecSetStatusFile[],
): SpecSetStatusResult {
  const known = new Set<string>(SPEC_SET_STATUS_FILE_NAMES);
  const setFiles = files.filter((f) => known.has(f.fileName));
  const parent = setFiles.find((f) => f.fileName === 'requirements.md');
  if (!parent) return { notApplicable: true, violations: [] };

  const violations: ValidationViolation[] = [];
  const parentStatus = literalStatusOf(parent);
  if (parentStatus.kind === 'unreadable') {
    violations.push(unreadableViolation(parent.fileName, parentStatus.reason));
    return { notApplicable: false, violations };
  }
  const want = parentStatus.status;
  const parentRank = LIFECYCLE_RANK[want];

  for (const name of SPEC_SET_STATUS_FILE_NAMES) {
    if (name === 'requirements.md') continue;
    for (const sibling of setFiles.filter((f) => f.fileName === name)) {
      const s = literalStatusOf(sibling);
      if (s.kind === 'unreadable') {
        violations.push(unreadableViolation(sibling.fileName, s.reason));
        continue;
      }
      let lags: boolean;
      if (parentRank === undefined) {
        lags = s.status !== want; // terminal requirements.md: siblings carry the same terminal
      } else {
        const rank = LIFECYCLE_RANK[s.status];
        lags = rank !== undefined && rank < parentRank; // ahead (DQ-2) or terminal (D5) passes
      }
      if (!lags) continue;
      violations.push({
        rule: 'status.spec-set.lag',
        severity: 'warning',
        message: `${sibling.fileName} says "status: ${s.status}" but requirements.md says "status: ${want}"; the spec-set gives two answers to "may work proceed?".`,
        fixHint: `Set ${sibling.fileName}'s "status:" to "${want}" to match requirements.md. Status is excluded from the approval hash, so this edit never voids an approval. (DQ-1 recorded option A: every file keeps status; removing it from siblings is a separate spec.)`,
      });
    }
  }

  return { notApplicable: false, violations };
}

// ─── Shard id consistency (#439) ──────────────────────────────────────────────
//
// A spec-kit directory (`SPEC-NNN-slug/`) splits one spec across sibling shard
// files: requirements.md/spec.md is the canonical/primary file, design.md /
// plan.md / tasks.md are secondaries. `listSpecs` (lib/spec-catalog.ts)
// collapses shards that share one id into a single tree entry — but nothing
// asserted a shard's id actually EQUALS its directory's canonical id. SPEC-007's
// design.md/tasks.md carried freshly-minted ids (SPEC-008/SPEC-009) instead of
// inheriting SPEC-007, so the divergent ids defeated the collapse and each
// shard surfaced as its own phantom `done` spec (#438). A CI invariant test
// (INV-SHARD-ID) now guards THIS repo's own specs/ tree; this is the
// authoring-time counterpart so any MinSpec project gets the same protection
// through `validateSpec` (the Validate/Approve commands), not only this repo's
// CI — the validator-asymmetry class: nothing asserted a shard id must *equal*
// its directory's canonical id, only that ids which exist resolve.
//
// Severity is ERROR — unlike the #111/#277 dir-level checks above (which warn,
// because incremental authoring is legitimate), a divergent shard id is never a
// mid-authoring state: the moment it exists it corrupts the Specs pane with a
// phantom entry, so it is a correctness bug, not a gap to fill in later.
//
// This function stays agnostic of WHICH files are genuine shards — that
// filtering happens upstream, in spec-layout.ts's `readShardIdFiles`
// (`isGenuineShardFile`), before `siblingShardFiles` ever reaches here. A
// naive "any canonical-named file in the same directory" grouping would
// contradict `listSpecs`'s documented per-file-id invariant (a flat directory
// can legitimately hold several independently-numbered specs whose canonical
// basenames merely collide) and false-positive an ERROR that refuses
// Validate/Approve (review finding on #648).

/**
 * Canonical shard filenames whose ids must agree within one spec directory.
 * Mirrored (not imported) in spec-layout.ts's `readShardIdFiles` as
 * `SHARD_ID_FILE_NAMES` — see the comment there for why that reader duplicates
 * this list rather than importing it as a value. Exported (rather than kept
 * private) solely so a parity test (spec-validator.test.ts) can assert the two
 * lists never silently drift apart.
 */
export const SHARD_FILE_NAME_SET = new Set([
  'requirements.md', 'spec.md', 'design.md', 'plan.md', 'tasks.md',
]);

/** One shard file in a spec directory, reduced to what id-consistency needs. */
export interface ShardIdFile {
  /** The file's basename, e.g. "design.md". Non-canonical names are ignored. */
  readonly fileName: string;
  /** The file's `id:` frontmatter, or '' when absent/unparseable. */
  readonly id: string;
}

export interface ShardIdConsistencyResult {
  /** ERROR violations — one per shard whose id diverges from the canonical id. */
  readonly violations: ValidationViolation[];
}

/**
 * Validate that every shard file in a spec directory carries the SAME id as
 * the directory's canonical file (#439). Pure: takes pre-parsed sibling
 * filenames + ids, no filesystem.
 *
 * The canonical id is requirements.md's if present, else spec.md's — the
 * primary/requirements artifact (mirrors the rank order `listSpecs` already
 * uses to pick its representative file). When NEITHER exists there is no
 * reference id to compare against, so nothing is asserted. A shard with no id
 * (absent frontmatter — e.g. a strict spec-kit plan.md/tasks.md, which is
 * body-only by construction) is silently skipped: only a PRESENT, DIVERGENT id
 * is a violation.
 */
export function validateShardIdConsistency(
  files: readonly ShardIdFile[],
): ShardIdConsistencyResult {
  const relevant = files.filter((f) => SHARD_FILE_NAME_SET.has(f.fileName) && f.id);
  const canonical =
    relevant.find((f) => f.fileName === 'requirements.md') ??
    relevant.find((f) => f.fileName === 'spec.md');
  if (!canonical) return { violations: [] };

  const violations: ValidationViolation[] = [];
  for (const f of relevant) {
    if (f.fileName === canonical.fileName || f.id === canonical.id) continue;
    violations.push({
      rule: 'shard-id.mismatch',
      severity: 'error',
      message: `${f.fileName} carries id "${f.id}" but this directory's canonical id (${canonical.fileName}) is "${canonical.id}".`,
      fixHint: `Set ${f.fileName}'s "id:" to "${canonical.id}" — a shard whose id diverges from its directory's primary file is not collapsed with its siblings; it surfaces as its own phantom spec (#438). Renumber the shard to match the canonical file, never the other way round.`,
    });
  }
  return { violations };
}

// ─── Doc status-claims vs referenced status (#98) ─────────────────────────────
//
// An artifact's prose can claim a feature is `implemented`/`done`/`built` while the
// owning spec is still `specifying` with zero code — a false signpost (the SPEC-002
// design.md "Review Webview implemented (SPEC-014)" overclaim while SPEC-014 was
// `specifying`, RCDD 2026-06-01). This is the structural Evidence-Discipline gate:
// scan prose for an explicit implementation-status CLAIM tied to a SPEC-NNN/DR-NNN
// reference and WARN when the referenced artifact's ACTUAL status contradicts it.
//
// Deterministic Slice-1 (DR-004 / Tier-0): clear claim patterns only — no NLP. It
// catches STRUCTURAL lies (claim vs status field), not semantic ones (status says
// `done` but code is a stub — the global grep-check's job). The status map is
// caller-supplied (id → actual status), the same no-false-positive pattern as
// `knownEpicRefs`/`approvalState`: omit it and the check is skipped entirely.

/** The claim verbs asserting a SPEC is finished, and the statuses that satisfy them. */
const SPEC_DONE_VERBS = ['implemented', 'done', 'built', 'shipped'] as const;
const SPEC_DONE_OK = new Set<string>(['implementing', 'done']);
/** The claim verb asserting a DR is settled, and the status that satisfies it. */
const DR_DONE_VERBS = ['accepted'] as const;
const DR_DONE_OK = new Set<string>(['accepted']);

/** A SPEC/DR reference id, e.g. `SPEC-014` or `DR-031`. */
const ARTIFACT_REF = '(SPEC|DR)-(\\d+)';
/** Max chars between a claim verb and its id (either order) to count as "attached". */
const CLAIM_WINDOW = 40;

/**
 * Build a regex matching an implementation-status CLAIM bound to an artifact ref,
 * in EITHER order (verb before id, or id before verb) within a small window. The
 * verb set differs by artifact kind, so this is built per (kind, verbs).
 */
function claimRegex(verbs: readonly string[]): RegExp {
  const v = verbs.join('|');
  // Either: "<verb> … SPEC-NNN"  or  "SPEC-NNN … <verb>". Window-bounded, no newlines.
  return new RegExp(
    `\\b(?:${v})\\b[^\\n]{0,${CLAIM_WINDOW}}?\\b${ARTIFACT_REF}\\b` +
      `|\\b${ARTIFACT_REF}\\b[^\\n]{0,${CLAIM_WINDOW}}?\\b(?:${v})\\b`,
    'gi',
  );
}

const SPEC_CLAIM_RE = claimRegex(SPEC_DONE_VERBS);
const DR_CLAIM_RE = claimRegex(DR_DONE_VERBS);

/** Normalize a captured ref to canonical `SPEC-NNN` / `DR-NNN`. */
function canonRef(kind: string, num: string): string {
  return `${kind.toUpperCase()}-${num}`;
}

/**
 * Scan an artifact's prose for implementation-status claims and warn when a claim
 * contradicts the referenced artifact's ACTUAL status (#98). Pure, deterministic.
 *
 * @param body         The artifact's text (prose to scan).
 * @param actualStatus Map of canonical id (`SPEC-014` / `DR-031`) → actual status.
 *                     A referenced id NOT in the map is skipped (unknown → no false
 *                     positive). An empty map yields no violations.
 *
 * SPEC claims (`implemented|done|built|shipped`) are satisfied by an actual status
 * of `implementing` or `done`; anything else (`new`/`specifying`/`archived`/…)
 * contradicts. DR claims (`accepted`) are satisfied only by `accepted`. Each
 * contradicted (kind, id) pair is reported once, regardless of how many times the
 * claim recurs in the text.
 */
export function validateStatusClaims(
  body: string,
  actualStatus: ReadonlyMap<string, string>,
): ValidationViolation[] {
  if (actualStatus.size === 0) return [];
  const violations: ValidationViolation[] = [];
  const seen = new Set<string>();

  const scan = (re: RegExp, verbs: readonly string[], okStatuses: ReadonlySet<string>) => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(body)) !== null) {
      // The ref is captured by whichever alternative matched: groups 1-2 (verb→id)
      // or groups 3-4 (id→verb). Exactly one pair is populated.
      const kind = m[1] ?? m[3];
      const num = m[2] ?? m[4];
      if (!kind || !num) continue;
      const id = canonRef(kind, num);
      if (seen.has(id)) continue;
      const actual = actualStatus.get(id);
      if (actual === undefined) continue; // unknown ref → skip (no false positive)
      if (okStatuses.has(actual)) continue; // claim is consistent
      seen.add(id);
      const verbList = verbs.join('/');
      violations.push({
        rule: 'status-claim.contradicted',
        severity: 'warning',
        message: `Doc claims ${id} is ${verbList} but its actual status is "${actual}".`,
        fixHint: `An "${verbList}" claim for ${id} contradicts its recorded status "${actual}" — a false signpost (artifact-existence ≠ feature-existence, Evidence Discipline / DR-003). Either correct the prose to the honest state, or, if the work really is done, advance ${id}'s status so the signpost stops lying.`,
      });
    }
  };

  scan(SPEC_CLAIM_RE, SPEC_DONE_VERBS, SPEC_DONE_OK);
  scan(DR_CLAIM_RE, DR_DONE_VERBS, DR_DONE_OK);

  return violations;
}
