/**
 * Artifact-Graph fs adapter — SPEC-012 signpost wiring (the fs/vscode-free Node
 * layer that feeds the Tier-0 resolver in `@aiclarity/shared`).
 *
 * Reads the REAL workspace (epics, specs, ADRs, approval sidecars, the
 * constitution Goals list, and cross-cutting frontmatter edges) and maps it onto
 * the resolver's `ArtifactGraph` shape. It is a PURE MAPPING LAYER:
 *
 *   - It CONSUMES the resolver (`resolveNextTask` etc. live in @aiclarity/shared);
 *     no severity / coherence / cycle logic is reimplemented here (INV-CONSUME).
 *   - It NEVER imports `vscode` (Tier-1 fs layer, not a UI surface).
 *   - It DERIVES every spec's status via the project's OWN `deriveStatus`
 *     (DR-034) — NEVER the literal `status:` frontmatter line, which is a mirror
 *     cache that can drift (SPEC-022). Feeding the literal would re-introduce the
 *     #112/#148 stale-status class of bug the approval foundation closed.
 *     (INV-FIDELITY.)
 *   - Missing dirs / empty workspace ⇒ an empty (but well-formed) graph, never a
 *     throw (INV-DEGRADE); the command layer degrades on top of that.
 *
 * Edges (FR-13: `depends_on` / `supersedes` / `relates_to`) are passed through
 * FAITHFULLY, including danglers — the resolver detects danglers as corruption;
 * the adapter must not pre-filter (it would hide a real "state unclear").
 *
 * The one process this file starts is local, read-only git, in the SPEC FRESHNESS section
 * at the end (SPEC-134 FR-16/FR-17). It starts only from the `check` that
 * `buildArtifactGraphWithCheck` returns (and `buildCheckedArtifactGraph`, which calls it);
 * `buildArtifactGraph`, which activation calls, starts none.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  assessFreshness,
  FRESHNESS_NOT_CHECKED,
  specHash,
} from '@aiclarity/shared';
import type {
  Freshness,
  FreshnessFile,
  FreshnessTarget,
  ArtifactGraph,
  EpicNode,
  SpecNode,
  AdrNode,
  Edge,
  EdgeKind,
  ImplementHole,
  EpicStatus as ResolverEpicStatus,
  SpecStatus as ResolverSpecStatus,
  AdrStatus as ResolverAdrStatus,
  ApprovalState as ResolverApprovalState,
} from '@aiclarity/shared';

import { loadConfig, resolveAndValidate } from './config';
import { listEpics, epicRefValue, resolveEpic, type EpicStatus } from './epic-manager';
import { listAdrs, type AdrStatus } from './adr-manager';
import { parseSpec, type ParsedSpec, type SpecStatus } from './spec';
import { getCurrentPhase } from './lifecycle';
import { deriveStatus, explicitTerminalOf, type ExplicitTerminal } from './lifecycle';
import { getApprovalStatus, type ApprovalStatus } from './approval';
import { isTerminalSpecStatus, stripInlineComment } from './spec-vocabulary';
import { fmListField } from './spec-validator';

// ───────────────────────────────────────────────────────────────────────────
// Status-enum mapping tables — STRICT 1:1 (INV-FIDELITY).
//
// All three enums are already identical in name + meaning between this package
// and the resolver's Tier-0 redeclarations. The maps are the identity, but they
// are declared explicitly with `satisfies Record<RealEnum, ResolverEnum>` so a
// FUTURE enum drift fails to compile (a test, not a silent mis-coercion).
// ───────────────────────────────────────────────────────────────────────────

const EPIC_STATUS_MAP = {
  proposed: 'proposed',
  active: 'active',
  done: 'done',
  abandoned: 'abandoned',
} satisfies Record<EpicStatus, ResolverEpicStatus>;

const SPEC_STATUS_MAP = {
  new: 'new',
  specifying: 'specifying',
  // DR-069 (#886): 'planning' (approved, pre-implement) maps to the resolver's
  // 'implementing' — an approved-planning spec IS in-flight, so every resolver seam
  // (answer-OQ, isAdvancing, spec-ahead-of-epic, flooring) treats it exactly as before.
  // This mapping is behaviour-neutral for next-task and MUST stay 'implementing'.
  planning: 'implementing',
  implementing: 'implementing',
  done: 'done',
  archived: 'archived',
  superseded: 'superseded',
} satisfies Record<SpecStatus, ResolverSpecStatus>;

const ADR_STATUS_MAP = {
  proposed: 'proposed',
  accepted: 'accepted',
  deprecated: 'deprecated',
  superseded: 'superseded',
} satisfies Record<AdrStatus, ResolverAdrStatus>;

const APPROVAL_STATE_MAP = {
  approved: 'approved',
  stale: 'stale',
  unapproved: 'unapproved',
} satisfies Record<ApprovalStatus, ResolverApprovalState>;

// ───────────────────────────────────────────────────────────────────────────
// Frontmatter readers — array edges + goal ref.
//
// The lightweight YAML parsers in spec.ts / epic-manager.ts do NOT parse arrays,
// and `SpecFrontmatter` carries no `goal` field, so both are read here with
// dedicated regexes against the RAW frontmatter block (mirroring `readArtifactEpic`).
// ───────────────────────────────────────────────────────────────────────────

const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---/;
const EDGE_KINDS: readonly EdgeKind[] = ['depends_on', 'supersedes', 'relates_to'];

/** Extract the leading `---`…`---` frontmatter block from raw file content, or ''. */
function frontmatterBlock(content: string): string {
  const m = content.replace(/\r\n?/g, '\n').match(FRONTMATTER_RE);
  return m ? m[1] : '';
}

/** Drop one MATCHED pair of surrounding quotes; a lone quote stays, so it still dangles. */
function unquote(item: string): string {
  return item.replace(/^(["'])(.*)\1$/, '$2').trim();
}

/**
 * Parse a `kind: [A, B, C]` inline-array frontmatter line into `Edge[]` from
 * `fromId`. The value may carry a trailing inline `# comment` after the `]`,
 * which is dropped (the regex stops at the first `]`). Empty/absent ⇒ no edges.
 * Items may be quoted: YAML reads `["SPEC-1"]` and `[SPEC-1]` as the same list,
 * so the quotes are never part of the ref (#4226).
 */
function parseEdgeArray(fmBlock: string, kind: EdgeKind, fromId: string): Edge[] {
  const re = new RegExp(`^${kind}:[ \\t]*\\[([^\\]]*)\\]`, 'm');
  const m = fmBlock.match(re);
  if (!m) return [];
  return m[1]
    .split(',')
    .map((s) => unquote(s.trim()))
    .filter((s) => s.length > 0)
    .map((to) => ({ kind, from: fromId, to }));
}

/** All cross-cutting edges declared in one artifact's frontmatter block. */
function edgesFrom(fmBlock: string, fromId: string): Edge[] {
  const out: Edge[] = [];
  for (const kind of EDGE_KINDS) out.push(...parseEdgeArray(fmBlock, kind, fromId));
  return out;
}

/** The raw `goal:` ref (e.g. `G-2`) from a frontmatter block, inline-comment-stripped, or null. */
function goalRefOf(fmBlock: string): string | null {
  const m = fmBlock.match(/^goal:[ \t]*([^\s#]+)/m);
  return m ? m[1].trim() : null;
}

// ───────────────────────────────────────────────────────────────────────────
// Constitution Goals → goal-rank map (DR-039).
//
// `## Goals` is a numbered list whose ORDER is importance. Each item names a
// stable id `G-N`; the rank is the LIST position (1-based) — read from the leading
// `N.` rather than re-deriving from the id, so a mis-numbered id can't lie. A
// `goal: G-N` ref on an artifact resolves to that rank; absent/unknown ⇒ undefined
// (the resolver substitutes +Infinity — lowest precedence in that tie-break term).
// ───────────────────────────────────────────────────────────────────────────

const CONSTITUTION_REL = '.minspec/constitution.md';
const GOAL_ID_IN_GOALS_RE = /^\s*(\d+)\.\s+\*\*\s*(G-\d+)\b/;

/** Build `G-N → rank` from the constitution's `## Goals` section. Missing file ⇒ empty map. */
function buildGoalRankMap(rootDir: string): Map<string, number> {
  const map = new Map<string, number>();
  const file = path.join(rootDir, ...CONSTITUTION_REL.split('/'));
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf-8');
  } catch {
    return map; // no constitution ⇒ no goal ranks (degrade, never throw)
  }
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  let inGoals = false;
  for (const line of lines) {
    if (/^##\s+Goals\s*$/i.test(line)) {
      inGoals = true;
      continue;
    }
    if (inGoals && /^##\s+/.test(line)) break; // next H2 ends the Goals section
    if (!inGoals) continue;
    const m = line.match(GOAL_ID_IN_GOALS_RE);
    if (m) {
      const rank = Number(m[1]);
      const id = m[2];
      if (Number.isFinite(rank) && !map.has(id)) map.set(id, rank);
    }
  }
  return map;
}

/** Resolve a frontmatter `goal:` ref to its rank, or undefined when absent/unknown. */
function goalRankOf(fmBlock: string, goalRanks: Map<string, number>): number | undefined {
  const ref = goalRefOf(fmBlock);
  if (!ref) return undefined;
  return goalRanks.get(ref);
}

// ───────────────────────────────────────────────────────────────────────────
// Spec discovery — recursive walk + split-layout dedupe.
//
// Deliberately NOT shared with `lib/spec-catalog`'s recursive `listSpecs`: that
// returns `SpecSummary`, a pane-shaped projection which drops both the parsed
// body and the raw frontmatter block. The graph needs the whole `ParsedSpec`
// per spec — `parsed.raw` is what `frontmatterBlock` re-reads below to resolve
// the `goal:`/`epic:` refs `SpecSummary` never carries — so it walks once here.
// Beware the near-namesake: the top-level-only scan this comment once cited as
// the reason for the walk is `listSpecsShallow` (`lib/spec-manager`), renamed
// out of the way by SPEC-040 FR-4; `listSpecs` is the recursive one and does
// reach the real repo's nested `specs/<product>/<feature>/requirements.md`.
//
// The walk dedupes split-layout siblings (`requirements.md` / `design.md` /
// `tasks.md` sharing one id) by id, taking the `specify`-phase file that OWNS
// approval as the canonical node:
//   requirements.md  ▸  spec.md  ▸  (first seen)
// ───────────────────────────────────────────────────────────────────────────

interface DiscoveredSpecFile {
  readonly filePath: string;
  readonly parsed: ParsedSpec;
  readonly fileName: string;
}

/** Canonical-file precedence within a split-layout id group (lower = preferred). */
function specFileRank(fileName: string): number {
  const lower = fileName.toLowerCase();
  if (lower === 'requirements.md') return 0;
  if (lower === 'spec.md') return 1;
  if (lower === 'design.md') return 2;
  if (lower === 'tasks.md') return 3;
  return 4;
}

/**
 * Walk the specs dir recursively, parse every `.md` carrying a frontmatter `id`,
 * and return one canonical `ParsedSpec` per spec id (split-layout deduped). The
 * returned map is id → discovered file (carrying the path the human should open).
 */
function discoverSpecs(rootDir: string): Map<string, DiscoveredSpecFile> {
  const byId = new Map<string, DiscoveredSpecFile>();
  let specsDir: string;
  try {
    const config = loadConfig(rootDir);
    specsDir = resolveAndValidate(rootDir, config.specsDir);
  } catch {
    return byId;
  }
  if (!fs.existsSync(specsDir)) return byId;

  const stack = [specsDir];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!entry.name.endsWith('.md')) continue;
      let parsed: ParsedSpec;
      try {
        parsed = parseSpec(fs.readFileSync(full, 'utf-8'));
      } catch {
        continue; // unparseable — skip
      }
      const id = parsed.frontmatter.id;
      if (!id) continue;
      const candidate: DiscoveredSpecFile = { filePath: full, parsed, fileName: entry.name };
      const existing = byId.get(id);
      if (!existing || specFileRank(entry.name) < specFileRank(existing.fileName)) {
        byId.set(id, candidate);
      }
    }
  }
  return byId;
}

// ───────────────────────────────────────────────────────────────────────────
// Implement-phase hole (#1436) — the `phase-action` node source.
//
// The resolver is Tier-0 and may not touch a filesystem, so the "is this spec's
// implement phase finished?" question is answered HERE and travels to it as
// `SpecNode.implementHole` — the same seam `hasUnresolvedOpenQuestions` uses.
// This computes a HOLE, never a severity or an ordering: that stays in the
// resolver (INV-CONSUME).
// ───────────────────────────────────────────────────────────────────────────

/**
 * A task line. Leading whitespace is allowed so an indented sub-task counts,
 * matching what `spec.ts`'s `parseTasks` already does (it trims before testing
 * its own `TASK_RE`, so the two agree on indentation).
 *
 * The one deliberate WIDENING over `spec.ts` is `[~]` (in progress), which that
 * regex does not match at all. A spec whose last task is underway would
 * otherwise read as finished, and the human would be told they are clear
 * mid-task. Counting it as open is the honest reading. #1465 tracks converging
 * the two into a single shared predicate.
 */
const TASK_LINE_RE = /^\s*- \[([ xX~])\]\s+(.+?)\s*$/;

/**
 * A fenced code block delimiter, capturing the fence character and its run
 * length. Both matter: per CommonMark a fence is closed only by a fence of the
 * SAME character that is at least as long, so a `~~~` inside a ``` block, or a
 * 3-backtick fence inside a 4-backtick block, is literal text and must not
 * close anything. Tracking only "saw a fence, flip a boolean" mis-pairs those
 * and can leave the flag stuck, hiding every task after it — which would put
 * the signpost right back to reading "clear" while work is pending (#1436).
 */
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;

/** Longest `nextItem` handed to the resolver; the imperative is a ONE-LINE surface. */
const NEXT_ITEM_MAX = 80;

/**
 * Reduce a markdown task line to plain readable text: unwrap links, drop
 * emphasis marks, collapse whitespace, then clip to one line's worth.
 *
 * Emphasis is stripped only OUTSIDE inline-code spans. The text inside
 * backticks is almost always the identifier or path the human has to act on
 * (`snake_case_name`, `packages/**\/*.test.ts`), and blanket-stripping `*` and
 * `_` renames it to something that does not exist. Clipping walks code POINTS,
 * not UTF-16 units, so it can never split a surrogate pair and emit a lone
 * half. Pure and deterministic.
 */
function taskItemText(raw: string, softWrapped = false): string {
  // Split on backticks: even indices are outside code spans, odd are inside.
  const clean = raw
    .split('`')
    .map((seg, i) => (i % 2 === 1 ? seg : seg.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_]/g, '')))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();

  const points = Array.from(clean);
  if (points.length > NEXT_ITEM_MAX) {
    return `${points.slice(0, NEXT_ITEM_MAX - 1).join('').trimEnd()}…`;
  }
  // A soft-wrapped item continues on the next source line. Say so, rather than
  // presenting the first line as if it were the whole task.
  return softWrapped ? `${clean}…` : clean;
}

/** Tally of open/total task items, plus the first open item's text. */
export interface TaskTally {
  total: number;
  remaining: number;
  nextItem?: string;
  /** A fence was still open at EOF, so anything after it was swallowed. */
  unterminatedFence?: boolean;
}

/**
 * Count checkbox lines in a markdown body, ignoring fenced code blocks.
 * Checkbox-shaped lines inside a fence are documentation examples, not work.
 */
export function tallyTaskLines(body: string): TaskTally {
  const lines = body.split('\n');
  let fence: string | undefined; // the OPEN fence's marker, or undefined
  const tally: TaskTally = { total: 0, remaining: 0 };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = FENCE_RE.exec(line);
    if (f) {
      if (fence === undefined) {
        fence = f[1];
        continue;
      }
      // Close only on the same character, at least as long as the opener.
      if (f[1][0] === fence[0] && f[1].length >= fence.length) fence = undefined;
      continue;
    }
    if (fence !== undefined) continue;

    const m = TASK_LINE_RE.exec(line);
    if (!m) continue;
    tally.total++;
    if (m[1] === 'x' || m[1] === 'X') continue;
    tally.remaining++;
    if (tally.nextItem === undefined) {
      // Peek: an indented, non-checkbox, non-blank next line continues this item.
      const nxt = lines[i + 1];
      const softWrapped =
        nxt !== undefined &&
        /^\s+\S/.test(nxt) &&
        !TASK_LINE_RE.test(nxt) &&
        !FENCE_RE.test(nxt);
      tally.nextItem = taskItemText(m[2], softWrapped);
    }
  }
  if (fence !== undefined) tally.unterminatedFence = true;
  return tally;
}

/**
 * The spec's task tally, from whichever layout carries its checkboxes: a sibling
 * `tasks.md` this spec owns (split layout) or its own `## Tasks` / `## Implement`
 * sections (single-file layout). The ONE reader of a spec's task progress: the
 * signpost's implement hole and the close-out gate (`implement.finished-not-closed` /
 * `implement.phantom-hole`, #1595) both call it, so the two cannot disagree on
 * what a ticked task is. Never throws; an unreadable `tasks.md` reads as no list.
 */
export function readSpecTaskTally(filePath: string, parsed: ParsedSpec): TaskTally {
  let tally: TaskTally = { total: 0, remaining: 0 };

  const tasksPath = path.join(path.dirname(filePath), 'tasks.md');
  let splitBody: string | undefined;
  try {
    if (fs.existsSync(tasksPath)) {
      const raw = fs.readFileSync(tasksPath, 'utf-8');
      // OWNERSHIP. Sharing a directory is not the same as owning the file. A
      // flat layout can put several specs' canonical files side by side (this
      // repo does exactly that at specs/<product>/), and attributing a
      // neighbour's task list to this spec would report someone else's progress
      // as its own. Claim the file only when its `id:` says so; a tasks.md with
      // no id at all is still accepted, since the scaffolder's output and older
      // hand-written lists predate the convention.
      const owner = /^id:[ \t]*(\S+)/m.exec(frontmatterBlock(raw))?.[1];
      if (owner === undefined || owner === parsed.frontmatter.id) splitBody = raw;
    }
  } catch {
    /* unreadable — fall through to the single-file sections, then missing-tasks */
  }

  if (splitBody !== undefined) {
    tally = tallyTaskLines(splitBody);
  } else {
    // Single-file layout: whichever phase section carries the checkboxes.
    for (const phase of ['tasks', 'implement'] as const) {
      const body = parsed.phaseSections[phase]?.body;
      if (body === undefined) continue;
      const t = tallyTaskLines(body);
      tally = {
        total: tally.total + t.total,
        remaining: tally.remaining + t.remaining,
        nextItem: tally.nextItem ?? t.nextItem,
        // Carry the flag through the merge. Dropping it here would let a
        // single-file spec whose open tasks are swallowed by an unterminated
        // fence report "no hole" — the same false all-clear the split branch
        // guards against, just one layout over.
        unterminatedFence: tally.unterminatedFence || t.unterminatedFence,
      };
    }
  }
  return tally;
}

/**
 * The spec's implement-phase hole, or `undefined` when there is none.
 *
 * Reads BOTH layouts MinSpec supports, because the extension ships into repos
 * this monorepo's own conventions do not describe (constitution invariant 3):
 *   - SPLIT layout — a sibling `tasks.md` next to the canonical spec file.
 *   - SINGLE-FILE layout — a `## Tasks` / `## Implement` section in the spec
 *     itself, already parsed into `phaseSections` by `parseSpec`.
 * Split wins when both exist; the sections are the fallback, so a single-file
 * spec is never mislabelled as having no task list at all.
 *
 * An unreadable `tasks.md` degrades to `missing-tasks` rather than throwing
 * (INV-DEGRADE): the human is still pointed at the right spec.
 */
function readImplementHole(disc: DiscoveredSpecFile): ImplementHole | undefined {
  const tally = readSpecTaskTally(disc.filePath, disc.parsed);

  // No task list anywhere — or one with no items in it. Either way the spec is
  // being implemented with nothing tracking that work.
  if (tally.total === 0) return { kind: 'missing-tasks' };
  // An unterminated fence swallowed the rest of the file, so "nothing left
  // open" is not something we actually know. Reporting no hole here would put
  // a green tick on a spec whose remaining work is simply unreadable, which is
  // the exact failure #1436 exists to remove. Report it as untracked instead:
  // wrong in the harmless direction, and it points at the file to fix.
  if (tally.remaining === 0 && tally.unterminatedFence) return { kind: 'missing-tasks' };
  if (tally.remaining === 0) return undefined; // every item checked → no hole
  return {
    kind: 'unchecked-tasks',
    remaining: tally.remaining,
    total: tally.total,
    nextItem: tally.nextItem,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Freshness inputs (SPEC-134 FR-16, FR-17).
//
// What an approved, unbuilt spec says it touches and depends on. `fmListField` reads the
// lists. It can return only part of a list written in a form it does not handle, such as a
// list split over lines or a path with a space in it. Nothing checks the missing part, so
// the spec could read `fresh` wrongly. `listField` therefore counts the entries itself and
// reports any difference as a problem, which can never read `fresh` (INV-2).
// ───────────────────────────────────────────────────────────────────────────

interface ListField {
  readonly present: boolean;
  /** True for `key: [...]` on one line. */
  readonly inline: boolean;
  readonly entries: readonly string[];
  /** False when `entries` may not be the whole list. */
  readonly complete: boolean;
}

function listField(raw: string, key: string): ListField {
  const lines = frontmatterBlock(raw).split('\n');
  const keyLine = new RegExp(`^${key}[ \\t]*:(.*)$`);
  const at = lines.findIndex((l) => keyLine.test(l));
  if (at < 0) return { present: false, inline: false, entries: [], complete: true };

  const entries = fmListField(raw, key);
  const value = stripInlineComment(keyLine.exec(lines[at])?.[1] ?? '').trim();
  const once = lines.filter((l) => keyLine.test(l)).length === 1;
  // Everything under the key, up to the next top-level key. Blank and comment lines hold no data.
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => /^[^\s#-]/.test(l));
  const below = (end < 0 ? rest : rest.slice(0, end)).filter((l) => !/^[ \t]*(#.*)?$/.test(l));

  if (value === '') {
    const complete = once && entries.length > 0 && below.length === entries.length;
    return { present: true, inline: false, entries, complete };
  }
  const list = /^\[([^[\]]*)\]$/.exec(value);
  const expected = (list ? list[1] : value)
    .split(',')
    .map((e) => e.trim().replace(/^["']+|["']+$/g, ''))
    .filter((e) => e !== '');
  const complete =
    once && below.length === 0 && expected.length === entries.length && expected.every((e, i) => e === entries[i]);
  return { present: true, inline: list !== null, entries, complete };
}

/** What to check for one spec. `filesById` holds every file that claims an artifact id. */
function freshnessRequest(
  id: string,
  disc: DiscoveredSpecFile,
  filesById: ReadonlyMap<string, readonly string[]>,
): FreshnessRequest {
  const raw = disc.parsed.raw;
  const problems: string[] = [];

  const owned = (['implements', 'affects'] as const).map((key) => ({ key, ...listField(raw, key) }));
  for (const field of owned) {
    if (!field.complete) problems.push(`its ${field.key}: list could not be read in full`);
  }
  // Neither key is "not stated", not "none": nothing was compared, so this is not fresh.
  if (owned.every((field) => !field.present)) problems.push('it has no implements: or affects: list');
  const files = [...new Set(owned.flatMap((field) => field.entries))].filter((f) => f !== 'none');

  // FR-1: no key means "not stated", and only `[]` means "depends on nothing".
  const dependsOn = listField(raw, 'depends_on');
  const readable = dependsOn.present && dependsOn.inline && dependsOn.complete;
  if (!dependsOn.present) problems.push('it has no depends_on: statement');
  else if (!readable) problems.push('its depends_on: statement could not be read as a one-line list');

  const targets: FreshnessRequestTarget[] = [];
  for (const target of new Set(dependsOn.entries)) {
    const found = filesById.get(target) ?? [];
    if (found.length === 1) targets.push({ id: target, file: found[0] });
    else if (found.length > 1) targets.push({ id: target, unreadable: 'more than one file has this id' });
    // In an unreadable statement a stray word may not be an id. The problem above covers it.
    else if (readable) targets.push({ id: target, unreadable: 'no spec, decision record or epic has this id' });
  }
  return { id, specFile: disc.filePath, files, targets, problems };
}

const NOT_CHECKED: Freshness = assessFreshness({
  baseline: null,
  files: [],
  targets: [],
  problems: [FRESHNESS_NOT_CHECKED],
});

// ───────────────────────────────────────────────────────────────────────────
// Public adapter API.
// ───────────────────────────────────────────────────────────────────────────

/**
 * An index from artifact id → the file path a human should open to act on it.
 * Built alongside the graph so the command/status-bar layer can reveal a target
 * without re-walking the tree. Corruption nodes may point at a dangling id with
 * no entry here — the caller skips the open in that case (never throws).
 */
export function artifactFileIndex(rootDir: string): Map<string, string> {
  const index = new Map<string, string>();
  for (const e of listEpics(rootDir)) index.set(e.id, e.filePath);
  for (const a of listAdrs(rootDir)) index.set(a.id, a.filePath);
  for (const [id, disc] of discoverSpecs(rootDir)) index.set(id, disc.filePath);
  return index;
}

/**
 * Build the resolver's `ArtifactGraph` from the real workspace at `rootDir`.
 * Pure mapping over the existing readers + the project's own `deriveStatus`.
 * Missing dirs ⇒ empty arrays (INV-DEGRADE). Never throws on a well-formed call;
 * the caller still wraps it in try/catch for defense-in-depth.
 *
 * Starts no git process, so activation can call it: every spec that derives `planning`
 * reads `unknown`, "not checked yet" (SPEC-134 FR-17). `buildCheckedArtifactGraph` checks.
 */
export function buildArtifactGraph(rootDir: string): ArtifactGraph {
  return scanArtifacts(rootDir).graph;
}

/** The unchecked graph now, and a function that checks its freshness later. */
export interface GraphWithCheck {
  readonly graph: ArtifactGraph;
  readonly check: () => Promise<ArtifactGraph>;
}

/**
 * One scan that serves both paints of a refresh. The scan is synchronous, and slow in a
 * large workspace, so the refresh must not repeat it. Git starts only when `check` is called.
 */
export function buildArtifactGraphWithCheck(rootDir: string): GraphWithCheck {
  const { graph, requests } = scanArtifacts(rootDir);
  const check = async (): Promise<ArtifactGraph> => {
    const checked = await readSpecFreshness(rootDir, requests);
    return {
      ...graph,
      specs: graph.specs.map((s) => (s.freshness ? { ...s, freshness: checked.get(s.id) ?? s.freshness } : s)),
    };
  };
  return { graph, check };
}

/**
 * The same graph, with each `planning` spec's freshness read from local git (SPEC-134
 * FR-16, FR-17). For explicit commands and the debounced refresh, never for activation.
 * A failed git read never rejects; it gives those specs `unknown` and a reason.
 */
export async function buildCheckedArtifactGraph(rootDir: string): Promise<ArtifactGraph> {
  return buildArtifactGraphWithCheck(rootDir).check();
}

/** One scan gives both the graph and what to check, so the two describe the same files. */
function scanArtifacts(rootDir: string): { graph: ArtifactGraph; requests: FreshnessRequest[] } {
  const goalRanks = buildGoalRankMap(rootDir);
  const edges: Edge[] = [];

  // Load epics ONCE; reuse for EpicNode[] and for canonicalising membership refs.
  const epicSummaries = listEpics(rootDir);

  // MinSpec allows `epic:` refs in EITHER id form (`EPIC-004`) or kebab-slug form
  // (`telemetry`) — `resolveEpic` accepts both, case-insensitively. The Tier-0
  // resolver indexes epics by `id` ONLY, so a slug ref would look like a dangling
  // ref and the signpost would confidently report "state unclear" for a valid
  // spec. Canonicalise to the resolved epic's id here; keep the raw stripped ref
  // when genuinely unresolvable so real danglers still surface as corruption.
  const canonicalEpic = (ref: string | undefined): string | undefined => {
    if (ref === undefined) return undefined;
    return resolveEpic(ref, epicSummaries)?.id ?? epicRefValue(ref);
  };

  // ── Epics ──────────────────────────────────────────────────────────────
  const epics: EpicNode[] = [];
  for (const e of epicSummaries) {
    let fmBlock = '';
    try {
      fmBlock = frontmatterBlock(fs.readFileSync(e.filePath, 'utf-8'));
    } catch {
      /* unreadable — no edges/goal for this epic */
    }
    edges.push(...edgesFrom(fmBlock, e.id));
    epics.push({
      id: e.id,
      status: EPIC_STATUS_MAP[e.status],
      order: e.order,
      goalRank: goalRankOf(fmBlock, goalRanks),
      priority: undefined,
    });
  }

  const adrSummaries = listAdrs(rootDir);
  const discovered = discoverSpecs(rootDir);

  // Every file claiming each id, so a duplicate id is seen rather than one being picked.
  const filesById = new Map<string, string[]>();
  const claim = (id: string, file: string) => filesById.set(id, [...(filesById.get(id) ?? []), file]);
  for (const e of epicSummaries) claim(e.id, e.filePath);
  for (const a of adrSummaries) claim(a.id, a.filePath);
  for (const [id, disc] of discovered) claim(id, disc.filePath);

  // ── Specs ──────────────────────────────────────────────────────────────
  const specs: SpecNode[] = [];
  const requests: FreshnessRequest[] = [];
  for (const [id, disc] of discovered) {
    const fm = disc.parsed.frontmatter;
    const fmBlock = frontmatterBlock(disc.parsed.raw);

    // CRITICAL (INV-FIDELITY): derive, never read the literal `status:` line.
    const approvalState: ApprovalStatus = getApprovalStatus(rootDir, disc.filePath);
    const explicitTerminal: ExplicitTerminal = explicitTerminalOf(fm.status);
    const derived: SpecStatus = deriveStatus(fm.phases, approvalState, explicitTerminal);

    // SPEC-134 FR-16: only an approved spec whose build has not started is checked. Read
    // from `derived`, because SPEC_STATUS_MAP below folds `planning` into `implementing`.
    const checkable = derived === 'planning';
    if (checkable) requests.push(freshnessRequest(id, disc, filesById));

    edges.push(...edgesFrom(fmBlock, id));
    specs.push({
      id,
      status: SPEC_STATUS_MAP[derived],
      tier: fm.tier,
      phase: getCurrentPhase(fm.phases) ?? undefined,
      epic: canonicalEpic(fm.epic),
      approvalState: APPROVAL_STATE_MAP[approvalState],
      goalRank: goalRankOf(fmBlock, goalRanks),
      priority: undefined,
      // #1436 phase-action source. Computed for every spec; the resolver decides
      // which ones it acts on (only approved + implementing specs qualify), so
      // the gate stays in ONE place rather than being half-encoded here.
      implementHole: readImplementHole(disc),
      // #2370: deliberately the ONE spot that reads the literal `status:` line for
      // a spec — not to derive `status` above (that would re-introduce #112), but
      // to tell the resolver when `commands/approve.ts` / `approve-active.ts`
      // (which DO trust the literal, by design since #440) would refuse this spec.
      // Same predicate those commands use, so the two surfaces can't drift again.
      literalStatusTerminal: isTerminalSpecStatus(fm.status),
      ...(checkable ? { freshness: NOT_CHECKED } : {}),
    });
  }

  // ── ADRs ───────────────────────────────────────────────────────────────
  const adrs: AdrNode[] = [];
  for (const a of adrSummaries) {
    let fmBlock = '';
    try {
      fmBlock = frontmatterBlock(fs.readFileSync(a.filePath, 'utf-8'));
    } catch {
      /* unreadable — no edges/goal for this ADR */
    }
    edges.push(...edgesFrom(fmBlock, a.id));
    adrs.push({
      id: a.id,
      status: ADR_STATUS_MAP[a.status],
      epic: canonicalEpic(a.epic), // canonicalise id|slug → EPIC-NNN (see canonicalEpic)
      goalRank: goalRankOf(fmBlock, goalRanks),
      priority: undefined,
    });
  }

  // Omit `edges` entirely when none found (the resolver handles absent).
  const graph: ArtifactGraph = { epics, specs, adrs };
  if (edges.length > 0) (graph as { edges?: Edge[] }).edges = edges;
  return { graph, requests };
}

// ═══════════════════════════════════════════════════════════════════════════
// Spec freshness: the adapter's git reads (SPEC-134 design.md, Freshness).
// ═══════════════════════════════════════════════════════════════════════════

/**
 * SPEC FRESHNESS - the local git reader behind spec freshness - SPEC-134 (specify just in time) FR-15 to FR-17.
 *
 * It gathers what `assessFreshness` (`@aiclarity/shared`) decides on. It makes no decision
 * itself, and it never throws: a failed read becomes a named reason, which reads `unknown`.
 *
 * RULES:
 *   - LOCAL AND READ-ONLY. No command here fetches. In a partial clone, reading an object can
 *     fetch it over the network, and git before 2.44 has no switch to stop that. So the clone
 *     type is read from git config first, and a partial clone stops before any object is read.
 *     Optional locks are off, so `status` does not rewrite the index.
 *   - A FIXED NUMBER OF PROCESSES, however many specs there are. History is read once and
 *     walked in memory, and one `cat-file --batch` process serves every object.
 *   - ASYNCHRONOUS, and off unless the caller asks (`buildCheckedArtifactGraph`). Activation
 *     never asks (FR-17).
 *   - THE WORKING TREE COUNTS. A file is changed if it differs between the baseline and HEAD,
 *     or has uncommitted edits. Targets are read from disk.
 *
 * The baseline is always derived for now: no recorded baseline exists yet (FR-15, FR-19).
 */

/** One approved, unbuilt spec to check. */
export interface FreshnessRequest {
  readonly id: string;
  /** Absolute path of the spec file that approval covers. */
  readonly specFile: string;
  /** Paths from `implements:` and `affects:`, relative to the project root. */
  readonly files: readonly string[];
  readonly targets: readonly FreshnessRequestTarget[];
  /** What the frontmatter itself left unreadable or unsaid. */
  readonly problems: readonly string[];
}

/** A `depends_on` id, with its absolute file path, or why it has none. */
export type FreshnessRequestTarget =
  | { readonly id: string; readonly file: string }
  | { readonly id: string; readonly unreadable: string };

const TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

/** A failed read whose message is the reason shown to the user. */
class Unreadable extends Error {}

// ─── Running git ─────────────────────────────────────────────────────────────

/** Variables that point git at another repository, as set inside a git hook. */
const REPO_ENV = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_GRAFT_FILE',
];

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of REPO_ENV) delete env[key];
  // GIT_NO_LAZY_FETCH needs git 2.44; it only backs up the partial-clone check.
  return { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };
}

interface Git {
  readonly cwd: string;
  readonly signal: AbortSignal;
}

function start(git: Git, args: readonly string[]): ChildProcessWithoutNullStreams {
  const child = spawn('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd: git.cwd,
    env: gitEnv(),
    signal: git.signal,
    windowsHide: true,
  });
  // Git may exit before it has read all of its input. The exit code reports that.
  child.stdin.on('error', () => undefined);
  child.stderr.resume();
  return child;
}

function run(git: Git, args: readonly string[], input = ''): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = start(git, args);
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        child.kill();
        reject(new Unreadable('the git history is too large to check'));
      } else {
        chunks.push(chunk);
      }
    });
    child.on('error', () => reject(new Unreadable('git could not be run')));
    child.on('close', (code) => resolve({ code, out: Buffer.concat(chunks).toString('utf-8') }));
    child.stdin.end(input);
  });
}

async function read(git: Git, args: readonly string[], input?: string): Promise<string> {
  const { code, out } = await run(git, args, input);
  if (code !== 0) throw new Unreadable(`git ${args[0]} failed`);
  return out;
}

/** One `git cat-file --batch` process that answers every object read, in order. */
class ObjectReader {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly waiting: { resolve(content: string | null): void; reject(e: Error): void }[] = [];
  private readonly cache = new Map<string, Promise<string | null>>();
  private buffer: Buffer = Buffer.alloc(0);
  private failure: Error | undefined;

  constructor(git: Git) {
    this.child = start(git, ['cat-file', '--batch']);
    this.child.stdout.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drain();
    });
    this.child.on('error', () => this.fail(new Unreadable('git could not be run')));
    this.child.on('close', () => this.fail(new Unreadable('git cat-file stopped early')));
  }

  /** The approval hash of an object (an id, or `<commit>:<path>`). Null when it is absent. */
  hash(name: string): Promise<string | null> {
    let found = this.cache.get(name);
    if (!found) {
      found = this.content(name).then((text) => (text === null ? null : specHash(text)));
      this.cache.set(name, found);
    }
    return found;
  }

  close(): void {
    this.child.stdin.end();
  }

  private content(name: string): Promise<string | null> {
    return new Promise((resolve, reject) => {
      if (this.failure) return reject(this.failure);
      this.waiting.push({ resolve, reject });
      this.child.stdin.write(`${name}\n`);
    });
  }

  private drain(): void {
    while (this.waiting.length > 0) {
      const eol = this.buffer.indexOf(0x0a);
      if (eol < 0) return;
      const header = this.buffer.toString('utf-8', 0, eol);
      const object = /^[0-9a-f]{40,64} blob (\d+)$/.exec(header);
      if (object) {
        const end = eol + 1 + Number(object[1]);
        if (this.buffer.length < end + 1) return; // content plus its closing newline
        const text = this.buffer.toString('utf-8', eol + 1, end);
        this.buffer = this.buffer.subarray(end + 1);
        this.waiting.shift()?.resolve(text);
      } else if (header.endsWith(' missing')) {
        this.buffer = this.buffer.subarray(eol + 1);
        this.waiting.shift()?.resolve(null);
      } else {
        this.fail(new Unreadable('git returned something that is not a file'));
        this.child.kill();
        return;
      }
    }
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const w of this.waiting.splice(0)) w.reject(this.failure);
  }
}

// ─── The repository ──────────────────────────────────────────────────────────

interface Repo extends Git {
  readonly head: string;
  /** The project root relative to the repository root: '' or 'dir/'. */
  readonly prefix: string;
}

async function openRepo(rootDir: string, signal: AbortSignal): Promise<Repo> {
  const here: Git = { cwd: rootDir, signal };
  // FIRST, and from config alone: see LOCAL AND READ-ONLY above.
  const partial = await run(here, [
    'config',
    '--get-regexp',
    '^(extensions\\.partialclone|remote\\..*\\.(promisor|partialclonefilter))$',
  ]);
  if (partial.code === 0) {
    throw new Unreadable('this is a partial clone, where reading history could use the network');
  }
  if (partial.code !== 1) throw new Unreadable('git config could not be read');

  const where = await run(here, ['rev-parse', '--is-shallow-repository', '--show-prefix', '--show-toplevel']);
  if (where.code !== 0) throw new Unreadable('this folder is not in a git working tree');
  const [shallow, prefix, top] = where.out.split('\n');
  if (shallow !== 'false') throw new Unreadable('this is a shallow clone, so its history is incomplete');
  return { cwd: top, signal, prefix, head: await headOf({ cwd: top, signal }) };
}

async function headOf(git: Git): Promise<string> {
  const { code, out } = await run(git, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  if (code !== 0) throw new Unreadable('this repository has no commits');
  return out.trim();
}

// ─── History ─────────────────────────────────────────────────────────────────

interface History {
  readonly key: string;
  readonly parents: ReadonlyMap<string, readonly string[]>;
  /** Markdown path -> commit -> its object id after that commit, or null once deleted. */
  readonly changes: ReadonlyMap<string, ReadonlyMap<string, string | null>>;
  /** Commit -> the markdown files it deleted, each with its last object id. */
  readonly deleted: ReadonlyMap<string, readonly { path: string; oid: string }[]>;
}

/** The last history read. A commit's history never changes, so HEAD is the whole key. */
let cachedHistory: History | undefined;

/**
 * Read the commit graph, and every markdown change against each commit's FIRST parent.
 *
 * `git log -- <paths>` is not used: its history simplification drops merges that match one
 * parent, and those are needed to know which version each commit holds.
 */
async function readHistory(repo: Repo): Promise<History> {
  const key = `${repo.cwd}\0${repo.head}`;
  if (cachedHistory?.key === key) return cachedHistory;

  const parents = new Map<string, string[]>();
  for (const line of (await read(repo, ['rev-list', '--parents', repo.head])).split('\n')) {
    const [commit, ...rest] = line.split(' ');
    if (commit) parents.set(commit, rest);
  }

  const pairs = [...parents].map(([commit, p]) => (p.length > 0 ? `${commit} ${p[0]}` : commit));
  const raw = await read(
    repo,
    ['diff-tree', '--stdin', '--root', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', '--', ':(top,glob)**/*.md'],
    `${pairs.join('\n')}\n`,
  );

  const changes = new Map<string, Map<string, string | null>>();
  const deleted = new Map<string, { path: string; oid: string }[]>();
  const fields = raw.split('\0');
  let commit = '';
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field === '') continue;
    if (!field.startsWith(':')) {
      commit = field;
      continue;
    }
    // ":<old mode> <new mode> <old id> <new id> <status>", then the path.
    const [, , oldId, newId] = field.split(' ');
    const file = fields[++i];
    const gone = /^0+$/.test(newId);
    let byCommit = changes.get(file);
    if (!byCommit) changes.set(file, (byCommit = new Map()));
    byCommit.set(commit, gone ? null : newId);
    if (gone) deleted.set(commit, [...(deleted.get(commit) ?? []), { path: file, oid: oldId }]);
  }

  cachedHistory = { key, parents, changes, deleted };
  return cachedHistory;
}

/** Answers "which object is at this path in this commit?" by following first parents. */
function versionReader(history: History): (commit: string, file: string) => string | null {
  const known = new Map<string, Map<string, string | null>>();
  return (commit, file) => {
    const changes = history.changes.get(file);
    if (!changes) return null;
    let memo = known.get(file);
    if (!memo) known.set(file, (memo = new Map()));
    const passed: string[] = [];
    let at: string | undefined = commit;
    let version: string | null = null;
    while (at !== undefined) {
      const found: string | null | undefined = memo.has(at) ? memo.get(at) : changes.get(at);
      if (found !== undefined) {
        version = found;
        break;
      }
      passed.push(at);
      at = history.parents.get(at)?.[0];
    }
    for (const c of passed) memo.set(c, version);
    return version;
  };
}

/**
 * The last commit that changed the spec's canonical content (FR-15).
 *
 * From HEAD, step to any parent that holds the same canonical content, and stop when none
 * does. Two cases would otherwise stop too late, hide the changes before that point, and
 * report a stale spec as fresh:
 *   - A MERGE. Stepping to the branch that wrote the text reaches the commit that wrote it,
 *     not the merge that brought it in.
 *   - A MOVE. A file added in the commit that deletes the same content elsewhere was moved,
 *     so the walk carries on from its old path. A merge can hide a move, and that reads as
 *     unreadable instead of being guessed.
 */
async function derivedBaseline(
  repo: Repo,
  history: History,
  objects: ObjectReader,
  specPath: string,
  now: string,
): Promise<string> {
  const versionAt = versionReader(history);
  let commit = repo.head;
  let file = specPath;
  let version = versionAt(commit, file);
  if (version === null) throw new Unreadable('the spec is not committed to git');
  if ((await objects.hash(version)) !== now) {
    throw new Unreadable("the spec's current text is not committed to git");
  }

  walk: for (;;) {
    const parents = history.parents.get(commit) ?? [];
    for (const parent of parents) {
      const before = versionAt(parent, file);
      if (before !== null && (before === version || (await objects.hash(before)) === now)) {
        commit = parent;
        version = before;
        continue walk;
      }
    }
    if (parents.length > 0 && versionAt(parents[0], file) === null) {
      for (const old of history.deleted.get(commit) ?? []) {
        if ((await objects.hash(old.oid)) === now) {
          commit = parents[0];
          file = old.path;
          version = old.oid;
          continue walk;
        }
      }
    }
    if (parents.length > 1 && parents.some((p) => versionAt(p, file) === null)) {
      throw new Unreadable(`its history could not be followed through merge ${commit.slice(0, 12)}`);
    }
    return commit;
  }
}

// ─── Owned files ─────────────────────────────────────────────────────────────

/** True when `inner` is `outer`, or is inside it. */
const within = (inner: string, outer: string): boolean => inner === outer || inner.startsWith(`${outer}/`);

interface WorkingTree {
  /** Paths with uncommitted changes, including untracked files. */
  readonly dirty: readonly string[];
  /** Tracked paths whose edits git was told to ignore. */
  readonly hidden: readonly { path: string; sparse: boolean }[];
  readonly submodules: readonly string[];
}

async function readWorkingTree(repo: Repo): Promise<WorkingTree> {
  const status = await read(repo, [
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--no-renames',
    '--ignore-submodules=all',
  ]);
  const hidden: { path: string; sparse: boolean }[] = [];
  const submodules: string[] = [];
  // "<tag> <mode> <id> <stage>\t<path>". `S` is skip-worktree; lower case is assume-unchanged.
  for (const entry of (await read(repo, ['ls-files', '-v', '-s', '-z'])).split('\0')) {
    const m = /^(\S) (\d+) \S+ \d\t([\s\S]+)$/.exec(entry);
    if (!m) continue;
    const [, tag, mode, file] = m;
    if (mode === '160000') submodules.push(file);
    if (tag === 'S' || tag !== tag.toUpperCase()) hidden.push({ path: file, sparse: tag.toUpperCase() === 'S' });
  }
  return {
    // "XY <path>": exactly two status characters and a space, either of which may be blank.
    dirty: status.split('\0').filter((e) => e.length > 3).map((e) => e.slice(3)),
    hidden,
    submodules,
  };
}

/** An owned path relative to the repository root, or why it cannot be compared. */
function ownedPath(repo: Repo, declared: string): { path: string } | { unreadable: string } {
  if (/[*?{}]/.test(declared)) return { unreadable: 'a pattern, not a path' };
  const slashed = declared.replace(/\\/g, '/');
  const full = path.posix.normalize(`${repo.prefix}${slashed}`).replace(/\/+$/, '');
  if (slashed.startsWith('/') || full === '..' || full.startsWith('../') || /[\0\n]/.test(full)) {
    return { unreadable: 'not a path in this repository' };
  }
  if (full === '' || full === '.') return { unreadable: 'names the whole repository' };
  return { path: full };
}

function onDisk(repo: Repo, file: string): boolean {
  try {
    fs.lstatSync(path.join(repo.cwd, ...file.split('/')));
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw new Unreadable('could not be read from disk');
  }
}

function compareFile(
  repo: Repo,
  tree: WorkingTree,
  declared: string,
  file: string,
  atBaseline: string | null,
  atHead: string | null,
): FreshnessFile {
  if (tree.submodules.some((s) => within(file, s) || within(s, file))) {
    return { path: declared, unreadable: 'in a submodule, or contains one' };
  }
  if (atBaseline !== atHead) return { path: declared, changed: true };
  if (tree.dirty.some((d) => within(d, file))) return { path: declared, changed: true };
  // Status lists a separate repository inside this one as a single "dir/" entry.
  if (tree.dirty.some((d) => d.endsWith('/') && file.startsWith(d))) {
    return { path: declared, unreadable: 'inside a separate git repository' };
  }
  try {
    for (const h of tree.hidden) {
      // A sparse checkout leaves the file off disk, so there is no edit to hide.
      if (within(h.path, file) && !(h.sparse && !onDisk(repo, h.path))) {
        return { path: declared, unreadable: 'git is set to ignore edits to it' };
      }
    }
    if (atHead === null && onDisk(repo, file)) return { path: declared, unreadable: 'not tracked by git' };
  } catch (e) {
    return { path: declared, unreadable: reasonOf(e) };
  }
  return { path: declared, changed: false };
}

/** The object id of each `<commit>:<path>` name, or null when absent. One process. */
async function objectIds(repo: Repo, names: readonly string[]): Promise<Map<string, string | null>> {
  const ids = new Map<string, string | null>();
  if (names.length === 0) return ids;
  const out = await read(repo, ['cat-file', '--batch-check=%(objectname)'], `${names.join('\n')}\n`);
  const lines = out.split('\n');
  names.forEach((name, i) => {
    const line = lines[i] ?? '';
    if (/^[0-9a-f]{40,64}$/.test(line)) ids.set(name, line);
    else if (line === `${name} missing`) ids.set(name, null);
    else throw new Unreadable('git cat-file gave an answer that could not be read');
  });
  return ids;
}

// ─── Targets ─────────────────────────────────────────────────────────────────

async function compareTarget(
  repo: Repo,
  rootDir: string,
  objects: ObjectReader,
  baseline: string,
  target: FreshnessRequestTarget,
): Promise<FreshnessTarget> {
  if ('unreadable' in target) return target;
  const owned = ownedPath(repo, path.relative(rootDir, target.file));
  if ('unreadable' in owned) return { id: target.id, unreadable: owned.unreadable };
  let now: string;
  try {
    now = specHash(fs.readFileSync(target.file, 'utf-8'));
  } catch {
    return { id: target.id, unreadable: 'its file could not be read' };
  }
  return { id: target.id, atBaseline: await objects.hash(`${baseline}:${owned.path}`), now };
}

// ─── Public API ──────────────────────────────────────────────────────────────

function reasonOf(e: unknown): string {
  return e instanceof Unreadable ? e.message : `the check failed (${e instanceof Error ? e.message : String(e)})`;
}

function unreadable(request: FreshnessRequest, reason: string): Freshness {
  return assessFreshness({ baseline: null, files: [], targets: [], problems: [reason, ...request.problems] });
}

async function check(
  rootDir: string,
  requests: readonly FreshnessRequest[],
  signal: AbortSignal,
): Promise<Map<string, Freshness>> {
  const results = new Map<string, Freshness>();
  const repo = await openRepo(rootDir, signal);
  const history = await readHistory(repo);
  const objects = new ObjectReader(repo);
  try {
    const found: { request: FreshnessRequest; commit: string }[] = [];
    for (const request of requests) {
      try {
        const own = ownedPath(repo, path.relative(rootDir, request.specFile));
        if ('unreadable' in own) throw new Unreadable(`the spec file is ${own.unreadable}`);
        const now = specHash(fs.readFileSync(request.specFile, 'utf-8'));
        found.push({ request, commit: await derivedBaseline(repo, history, objects, own.path, now) });
      } catch (e) {
        if (signal.aborted) throw e;
        results.set(request.id, unreadable(request, reasonOf(e)));
      }
      // Hand the thread back between specs: the walk itself is in memory.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    const names = new Set<string>();
    for (const { request, commit } of found) {
      for (const declared of request.files) {
        const owned = ownedPath(repo, declared);
        if ('path' in owned) names.add(`${commit}:${owned.path}`).add(`${repo.head}:${owned.path}`);
      }
    }
    const ids = await objectIds(repo, [...names]);
    const tree = await readWorkingTree(repo);

    for (const { request, commit } of found) {
      const files = request.files.map((declared): FreshnessFile => {
        const owned = ownedPath(repo, declared);
        if ('unreadable' in owned) return { path: declared, unreadable: owned.unreadable };
        const before = ids.get(`${commit}:${owned.path}`) ?? null;
        const head = ids.get(`${repo.head}:${owned.path}`) ?? null;
        return compareFile(repo, tree, declared, owned.path, before, head);
      });
      const targets = await Promise.all(
        request.targets.map((t) => compareTarget(repo, rootDir, objects, commit, t)),
      );
      results.set(
        request.id,
        assessFreshness({ baseline: { commit, derived: true }, files, targets, problems: request.problems }),
      );
    }

    // Status compares with whatever HEAD is now. If HEAD moved since the first read, the two
    // halves of the comparison used different commits and could miss a change between them.
    if ((await headOf(repo)) !== repo.head) {
      throw new Unreadable('the checked-out commit changed during the check');
    }
    return results;
  } finally {
    objects.close();
  }
}

/**
 * Check each request against local git. Never rejects: whatever could not be read is an
 * `unknown` with its reason. Every request gets a result. With no requests, no git runs.
 */
export async function readSpecFreshness(
  rootDir: string,
  requests: readonly FreshnessRequest[],
  timeoutMs: number = TIMEOUT_MS,
): Promise<Map<string, Freshness>> {
  if (requests.length === 0) return new Map();
  const abort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort.abort();
  }, timeoutMs);
  try {
    return await check(rootDir, requests, abort.signal);
  } catch (e) {
    const reason = timedOut ? `the check took longer than ${timeoutMs / 1000} seconds` : reasonOf(e);
    return new Map(requests.map((r) => [r.id, unreadable(r, reason)]));
  } finally {
    clearTimeout(timer);
  }
}
