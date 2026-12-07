#!/usr/bin/env tsx
/**
 * validate-frontmatter.ts
 *
 * The corpus gate run by `npm run validate`, by the pre-commit hook, and in CI.
 *
 * Rules are numbered and each is documented at its own definition below; grep
 * `Rule <n>` to find one. This header deliberately does NOT enumerate them: the
 * list drifted out of date once already (it stopped at 4 while the file enforced
 * 19), and a partial inventory presented as complete is worse for a maintainer
 * than no inventory at all.
 *
 * Severity convention: `fail()` is FATAL and exits non-zero; `warn()` is
 * non-blocking. A rule that cannot run says so explicitly rather than passing
 * quietly, per `.minspec/constitution.md` invariant 2.
 */

import { readFileSync, existsSync, statSync } from 'fs';
import { join, relative, dirname, sep, basename } from 'path';
import {
  validateDrSequence,
  validateDrIndexStatus,
  validateDrAmendments,
  validatePendingDrAmendments,
  detectDoubledFrontmatter,
} from '../packages/minspec/src/lib/adr-manager';
import {
  validateSplitLayoutCoverage,
  validateShardIdConsistency,
  type ShardIdFile,
  checkAcceptanceCriteria,
  validateOwnership,
  validateImplementEvidence,
  validateImplementCloseout,
  type SplitLayoutFile,
  validateStatusAnnotation,
  validateFrontmatterProse,
  validateSpecSetStatusAgreement,
} from '../packages/minspec/src/lib/spec-validator';
import { readSpecSetStatusFiles } from '../packages/minspec/src/lib/spec-layout';
import { parseSpec } from '../packages/minspec/src/lib/spec';
import { readSpecTaskTally } from '../packages/minspec/src/lib/artifact-graph';
import { getApprovalStatus } from '../packages/minspec/src/lib/approval';
import { DEFAULT_CONFIG, loadConfig } from '../packages/minspec/src/lib/config';
import type { Tier } from '../packages/minspec/src/lib/config';
import {
  checkReferences,
  checkCitationFidelity,
  type ReferenceRegistry,
} from '../packages/minspec/src/lib/reference-checker';
import { listOrphanedRecords, listRecords } from '../packages/minspec/src/lib/approval-store';
import { canonicalSpecHash } from '../packages/minspec/src/lib/approval';
import { classifyApprovablePath } from '../packages/minspec/src/lib/approvable';
import { applyStaleDelegationCoverage, findStaleSidecars, type StaleCoverage, type StaleSidecar } from './lib/stale-sidecar';
import { BOT_ACTOR, evaluateDelegation, parseDelegations, type Delegation as LiveDelegation, type Tier as DelegationTier } from './lib/autonomy';
import { actForPath, frontmatterField } from './lib/approval-actor';
import { readRepeatFixShare, utcToday } from './lib/repeat-fix-share';
import { execFileSync } from 'child_process';
import { realpathSync } from 'fs';
import { checkStatusParity, inspectStatusLine, inspectAllStatusClaims } from '../packages/minspec/src/lib/status-parity';
import { checkManagedRegionMarkers, MINSPEC_GITIGNORE_ENTRIES } from '../packages/minspec/src/lib/scaffold';
import { missingGitignoreEntries } from './lib/gitignore-entries';
import { parseFrontmatter, domainDocFailures, specIdFailure } from './lib/domain-doc-rules';
// The corpus walkers, under their former local names. `safeGlob` now tolerates ONLY an
// absent root; every other read failure reaches the rule's own catch instead of being
// turned into an empty corpus (#1999).
import { drsMissingPlainTerms } from './lib/dr-required-sections';
import { walkFilesByExt as glob, walkOptionalRoot as safeGlob } from './lib/corpus-walk';
import { findDecisionContradictions } from './lib/decision-status-contradiction';
import { checkDeclaredDrIds } from './lib/dr-id-collision';
import { checkDrFrontmatterClosedSet } from './lib/dr-closed-set';
import { checkDeclaredSpecIds } from './lib/spec-id-collision';
import { checkDeclaredEpicIds } from './lib/epic-id-collision';
import { findWrongDelegationCitations, isCorrectedSpec, type Delegation } from './lib/delegation-citation';
import {
  SELF_HOSTED_TEMPLATE_NAMES,
  TEMPLATE_NAMES,
  TEMPLATE_OUTPUT_PATHS,
} from '../packages/minspec/src/lib/template-registry';
import { detectTools } from '../packages/minspec/src/lib/tool-detector';
import { buildContext, renderTemplate } from '../packages/minspec/src/lib/template-engine';
import { parseSections, PREAMBLE_HEADING, detectDoubledTemplateHeadings } from '../packages/minspec/src/lib/merge-refresh';

const ROOT = process.cwd();
let errors = 0;
let warnings = 0;

// `parseFrontmatter` lives in scripts/lib/domain-doc-rules.ts (shared with the headless core,
// SPEC-136 FR-3); its CRLF handling is documented there (#2465).

function fail(file: string, message: string): void {
  console.error(`FAIL ${relative(ROOT, file)}: ${message}`);
  errors++;
}

function warn(message: string): void {
  console.warn(`WARN ${message}`);
  warnings++;
}

// Constitution invariant 2 helpers (#2000). A rule's sweep may be silent about an ABSENT
// corpus root and about nothing else: a listing failure or a per-file read failure is
// reported (fail for a FATAL rule, warn otherwise) and the sweep CONTINUES, so one bad
// file costs that file and not every file that happens to sort after it.
function reportUnrunnable(rule: string, subject: string, err: unknown, failClosed: boolean, target: string = ROOT): void {
  const msg = err instanceof Error ? err.message : String(err);
  const why = `${subject} (${msg}) — ${rule} validated NOTHING for it; do not read the green as a clean corpus.`;
  if (failClosed) fail(target, why);
  else warn(`${rule}: ${why}`);
}

/** Files under `dir`; `[]` only for an absent root. A walk that throws is REPORTED. */
function listCorpus(rule: string, dir: string, ext: string, failClosed: boolean, keep: (f: string) => boolean = () => true): string[] {
  try {
    return safeGlob(dir, ext).filter(keep);
  } catch (err) {
    reportUnrunnable(rule, `the corpus ${relative(ROOT, dir) || dir} could not be listed`, err, failClosed, dir);
    return [];
  }
}

/** Run `fn` per file; a throw is reported against that file and the sweep continues. */
function eachFile(rule: string, files: readonly string[], failClosed: boolean, fn: (file: string) => void): void {
  for (const file of files) {
    try {
      fn(file);
    } catch (err) {
      reportUnrunnable(rule, `${rule} could not run on this file`, err, failClosed, file);
    }
  }
}

// Resolve the decisions directory from .minspec/config.json (default
// docs/decisions). Mirrors the script's own lightweight config reads — no
// extension/vscode dependency.
function resolveDecisionsDir(): string {
  const configPath = join(ROOT, '.minspec', 'config.json');
  let rel = 'docs/decisions';
  try {
    if (existsSync(configPath)) {
      const cfg = JSON.parse(readFileSync(configPath, 'utf-8')) as { decisionsDir?: string };
      if (typeof cfg.decisionsDir === 'string' && cfg.decisionsDir.trim()) {
        rel = cfg.decisionsDir.trim();
      }
    }
  } catch {
    // Malformed config — fall back to the default location.
  }
  return join(ROOT, rel);
}

// Rule 1 + 3 + 4: docs/domain/*.md
const domainDir = join(ROOT, 'docs', 'domain');
{
  const domainFiles = listCorpus('Rule 1/3/4', domainDir, '.md', true);
  eachFile('Rule 1/3/4', domainFiles, true, (file) => {
    for (const message of domainDocFailures(readFileSync(file, 'utf-8'))) fail(file, message);
  });
}

// Registry of valid epic refs (ids + slugs, lowercased) from docs/epics/EPIC-*.md,
// plus enough bookkeeping to tell "this repo has no epics" apart from "this repo
// has epic files but none of them could be read" (#2465). `fileCount === 0` is
// the former — the epic gate below skips entirely (graceful degradation: don't
// demand epics a repo hasn't adopted). `fileCount > 0` with `refs.size === 0` is
// the latter, and must FAIL rather than silently skip: an empty registry reads
// identically to "no epics" at the call site, which is exactly the silent-gate
// shape constitution invariant 2 forbids (this is how a CRLF-only docs/epics/
// tree — every file present, none parsed — went unnoticed).
interface EpicRegistry {
  readonly refs: Set<string>;
  /** Epic files found, regardless of whether an id/slug could be read from them. */
  readonly fileCount: number;
  /** Epic files found but unreadable, or readable with neither id: nor slug:. */
  readonly unreadable: readonly string[];
}

function loadEpicRefs(): EpicRegistry {
  const refs = new Set<string>();
  const unreadable: string[] = [];
  const epicsDir = join(ROOT, 'docs', 'epics');
  let files: string[];
  try {
    // EPIC-NNN*.md only: docs/epics/INDEX.md is a derived, legitimately
    // frontmatter-less index, and is not an epic (buildReferenceRegistry scopes
    // epics the same way). Only an ABSENT docs/epics/ means "no epics registered";
    // a walk that throws is reported, not read as an empty registry (#2000).
    files = safeGlob(epicsDir, '.md').filter((f) => /^EPIC-\d+/.test(basename(f)));
  } catch (err) {
    reportUnrunnable('Rule 5', 'the epic registry could not be listed', err, true, epicsDir);
    return { refs, fileCount: 0, unreadable };
  }
  for (const file of files) {
    try {
      const fm = parseFrontmatter(readFileSync(file, 'utf-8'));
      if (fm['id']) refs.add(fm['id'].toLowerCase());
      if (fm['slug']) refs.add(fm['slug'].toLowerCase());
      // Unreadable = no id AND no slug. Judged per file, not by whether it added a
      // NEW ref, so a duplicate id/slug is not mislabelled as unreadable.
      if (!fm['id'] && !fm['slug']) unreadable.push(relative(ROOT, file));
    } catch (err) {
      unreadable.push(`${relative(ROOT, file)} (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  return { refs, fileCount: files.length, unreadable };
}

// Extract the machine ref from an `epic:` value, dropping any inline title
// comment (`epic: EPIC-004  # Classifier Validation`). Refs never contain `#`.
function epicRef(raw: string | undefined): string {
  if (!raw) return '';
  const hash = raw.indexOf('#');
  return (hash === -1 ? raw : raw.slice(0, hash)).trim();
}

// Build the registry the dangling-reference checker (#161) resolves against:
// every SPEC id (from spec frontmatter AND directory names like
// SPEC-004-classifier-validation), DR id (from docs/decisions/DR-NNN.md
// filenames), and EPIC id (from epic frontmatter/filenames). fileExists is
// re-scoped per artifact at the call site (artifact-dir-relative, then repo-root).
function buildReferenceRegistry(): ReferenceRegistry {
  const specs = new Set<string>();
  const decisions = new Set<string>();
  const epics = new Set<string>();

  const specsRoot = join(ROOT, 'specs');
  // Per-file catch (#2000): one unreadable file must not abort the registry build and
  // take the whole of Rule 9 down with it. It is named, and its siblings still register.
  for (const file of safeGlob(specsRoot, '.md')) {
    try {
      const id = parseFrontmatter(readFileSync(file, 'utf-8'))['id'];
      if (id && /^SPEC-\d+$/.test(id)) specs.add(id);
    } catch (err) {
      reportUnrunnable('Rule 9', 'the reference registry could not read this spec', err, false, file);
    }
  }
  // Directory names also define a spec (split-layout dirs may have no top-level
  // id-bearing file). Match SPEC-NNN at the start of any path segment.
  for (const file of safeGlob(specsRoot, '.md')) {
    for (const seg of relative(ROOT, file).split('/')) {
      const m = seg.match(/^(SPEC-\d+)/);
      if (m) specs.add(m[1]);
    }
  }

  const decisionsRoot = resolveDecisionsDir();
  for (const file of safeGlob(decisionsRoot, '.md')) {
    const m = relative(ROOT, file).split('/').pop()?.match(/^(DR-\d+)/);
    if (m) decisions.add(m[1]);
  }

  const epicsRoot = join(ROOT, 'docs', 'epics');
  for (const file of safeGlob(epicsRoot, '.md')) {
    try {
      const fm = parseFrontmatter(readFileSync(file, 'utf-8'));
      if (fm['id'] && /^EPIC-\d+$/.test(fm['id'])) epics.add(fm['id']);
    } catch (err) {
      reportUnrunnable('Rule 9', 'the reference registry could not read this epic', err, false, file);
    }
    const m = relative(ROOT, file).split('/').pop()?.match(/^(EPIC-\d+)/);
    if (m) epics.add(m[1]);
  }

  return { specs, decisions, epics, fileExists: () => false };
}

// Rule 2 + 5: specs/**/*.md must have id: SPEC-NNN, and — once epics are
// registered — a resolvable `epic:` ref. The epic gate is the CI-side backstop
// for the asymmetry that stranded SPEC-004 (DR-003): a *missing* epic was as
// invisible as a *dangling* one. This is a project-policy gate for THIS repo
// (which has adopted epics); the shipped extension keeps epics soft (warning,
// FR-9). See DR-003 "RCDD on the RCDD" addendum.
const specsDir = join(ROOT, 'specs');
const epicsDir = join(ROOT, 'docs', 'epics');
const epicRegistry = loadEpicRefs();
const epicRefs = epicRegistry.refs;

// Fail CLOSED (#2465) when epic files exist but the registry built from them is
// empty — e.g. every file in docs/epics/ is CRLF and parseFrontmatter cannot see
// any of them. Left silent, `epicRefs.size > 0` below reads identically to "this
// repo has no epics" and skips the whole gate below without saying so, which is
// the silent-stop-evaluating shape invariant 2 forbids. A genuinely epic-less
// repo (fileCount === 0) is unaffected — that is the gate's normal skip path.
if (epicRegistry.fileCount > 0 && epicRefs.size === 0) {
  fail(
    epicsDir,
    `${epicRegistry.fileCount} epic file(s) exist in docs/epics/ but none could be ` +
      `read for an \`id:\`/\`slug:\` (${epicRegistry.unreadable.join(', ')}) — the epic ` +
      'gate cannot tell that apart from "no epics adopted" and would otherwise skip ' +
      'silently. Check these files for CRLF line endings or malformed frontmatter.',
  );
} else if (epicRegistry.unreadable.length > 0) {
  // Registry is non-empty (the gate below still runs), but some epic files
  // contributed nothing to it — surface that too rather than let a bad file hide
  // behind the others' successful reads.
  warn(
    `${epicRegistry.unreadable.length} epic file(s) in docs/epics/ could not be read for an ` +
      `\`id:\`/\`slug:\`, and are silently absent from the epic registry: ${epicRegistry.unreadable.join(', ')}`,
  );
}

{
  const specFiles = listCorpus('Rule 2/5', specsDir, '.md', true);
  eachFile('Rule 2/5', specFiles, true, (file) => {
    const content = readFileSync(file, 'utf-8');
    const fm = parseFrontmatter(content);

    const idFailure = specIdFailure(content);
    if (idFailure) fail(file, idFailure);

    if (epicRefs.size > 0) {
      const ref = epicRef(fm['epic']);
      if (!ref) {
        fail(file, 'missing `epic: EPIC-NNN` frontmatter (epics are registered — every spec must belong to one)');
      } else if (!epicRefs.has(ref.toLowerCase())) {
        fail(file, `epic "${ref}" does not match any registered epic (docs/epics/EPIC-NNN.md)`);
      }
    }
  });
}

// Rule 7 (coverage non-fatal, shard-id agreement fatal): split-layout cross-file coverage (#111). For each spec
// DIRECTORY whose sibling files carry split `type:` frontmatter, warn when the
// SET does not cover the tier's required, file-backed phases (a T3 dir with only
// requirements.md is missing design.md + tasks.md). The #93 fix correctly skips
// the in-FILE phase-section check per split file; this is the dir-level backstop
// it deferred. Coverage gaps WARN only (warning severity), so a mid-authoring
// requirements-only dir surfaces without failing the build. A design/tasks `id:` differing from
// requirements' FAILS via validateShardIdConsistency (#493, #439).
{
  const specFiles = listCorpus('Rule 7', specsDir, '.md', false);
  // Group by containing directory; each dir is one split-layout unit.
  const byDir = new Map<string, SplitLayoutFile[]>();
  const shardsByDir = new Map<string, ShardIdFile[]>();
  eachFile('Rule 7', specFiles, false, (file) => {
    const fm = parseFrontmatter(readFileSync(file, 'utf-8'));
    const type = (fm['type'] ?? '').toLowerCase();
    const dir = dirname(file);
    const list = byDir.get(dir) ?? [];
    // epicRef() strips inline comments from epic; the tier value here may carry one
    // too (e.g. `tier: T4  # rationale`) — take the first whitespace-delimited token.
    const tierToken = (fm['tier'] ?? '').split(/\s+/)[0];
    const tier = /^T[1-4]$/.test(tierToken) ? (tierToken as Tier) : undefined;
    list.push({ type, ...(tier ? { tier } : {}) });
    byDir.set(dir, list);
    // Shard ids (#493): only self-declared split-layout phase files are shards of
    // one spec; reuse validateShardIdConsistency (#439) rather than a second checker.
    if (type === 'requirements' || type === 'design' || type === 'tasks') {
      const shards = shardsByDir.get(dir) ?? [];
      shards.push({ fileName: basename(file), id: (fm['id'] ?? '').split(/\s+/)[0] });
      shardsByDir.set(dir, shards);
    }
  });
  eachFile('Rule 7', [...byDir.keys()], false, (dir) => {
    const result = validateSplitLayoutCoverage(byDir.get(dir) ?? [], DEFAULT_CONFIG);
    for (const v of result.violations) {
      warn(`split-coverage ${relative(ROOT, dir)}: ${v.message}`);
    }
    for (const v of validateShardIdConsistency(shardsByDir.get(dir) ?? []).violations) {
      fail(dir, `${v.rule}: ${v.message}`);
    }
  });
}

// Rule 31 (non-fatal, #972, SPEC-212): one status per spec-set. For each
// `SPEC-NNN-*/` directory holding a requirements.md, warn when design.md or tasks.md
// carries a LITERAL `status:` line behind requirements.md's (or, under a terminal
// requirements.md, a different one), and when any of the three files' status cannot be
// read (constitution invariant 2: an unreadable witness is reported, never skipped).
// This is the SAME pair of functions the extension's MinSpec: Validate Spec command
// calls (readSpecSetStatusFiles + validateSpecSetStatusAgreement, SPEC-212 FR-5), so
// the commit/CI path and the editor read one lens. WARNS only (SPEC-212 DQ-3): it never
// fails the build, matching the extension's warning severity.
{
  const specFiles = listCorpus('Rule 31', specsDir, '.md', false);
  const dirs = [...new Set(specFiles.map((f) => dirname(f)))].sort();
  eachFile('Rule 31', dirs, false, (dir) => {
    const result = validateSpecSetStatusAgreement(readSpecSetStatusFiles(dir));
    for (const v of result.violations) {
      warn(`spec-set-status ${relative(ROOT, dir)}: ${v.message}`);
    }
  });
}

// Rule 6 (non-fatal): local DR-NNN sequence health (issue #41). WARNS — never
// fails the build — on a duplicate number or an under-padded id. Tier-0, offline.
//
// It does NOT warn on a skipped number any more (#2051). That rule read every
// id absent from the run as an error and said "renumber the out-of-sequence DR",
// which is wrong whenever the id is held by an open pull request — the normal
// state under worktree-per-session (#168), and invisible to an offline scan. It
// caught the DR-362 leak once; it fired on correct work continuously.
//
// Cross-PR id truth is .github/workflows/dr-id-collision.yml ALONE — Rule 17
// below is the offline half and, as its own comment says, cannot see any pull
// request. Do not read the two as interchangeable.
try {
  const drWarnings = validateDrSequence(resolveDecisionsDir());
  for (const w of drWarnings) {
    warn(`DR-sequence: ${w.message}`);
  }
} catch (err) {
  // validateDrSequence already returns [] for an ABSENT decisions dir, so a throw here is a
  // real read failure, never absence (#2000, invariant 2).
  reportUnrunnable('Rule 6', 'the DR sequence check could not run', err, false);
}

// Rule 17 (FATAL, #1226): two decision files declaring one `id:`, or a file whose
// declared `id:` disagrees with its own filename.
//
// `nextAdrNumber` hands out `max(existing DR-NNN) + 1` computed against the LOCAL
// checkout (adr-manager.ts:103) — correct in isolation, and unique only if DR
// creation is serialised through `main`. Concurrent worktree sessions (#168, the
// normal mode here) break that by design: two sessions branching from one `main`
// both compute the same number, each correctly, neither able to see the other.
//
// Rule 6 above is NOT this check. It compares FILE NAMES, so `DR-079.md` declaring
// `id: DR-077` is invisible to it — and it only WARNS, joining ~110 other warnings
// nobody reads, which is how the gap survived to bite #1180/#1209. A DR id is the
// register's primary key: two records under one id means one of them cannot be
// cited, and merging over an already-accepted decision overwrites it silently. So
// this is fatal, and the corpus was verified clean first so it ships green.
//
// The filename-mismatch half is load-bearing, not cosmetic: the CI half of this
// gate (.github/workflows/dr-id-collision.yml) keys on FILENAMES, because a PR's
// frontmatter is not cheaply readable across every open PR. A file free to declare
// an id its name does not carry would walk straight past it.
//
// Tier-0 and offline — the decision logic is pure (scripts/lib/dr-id-collision.ts);
// only the cross-PR half touches the network, and it lives in CI, never in
// packages/ (constitution invariant 1).
try {
  const decisionsRoot = resolveDecisionsDir();
  const drFiles = safeGlob(decisionsRoot, '.md').map((file) => ({
    file: relative(ROOT, file),
    content: readFileSync(file, 'utf-8'),
  }));
  // A zero-file scan is itself a defect signal, not a clean register: the two are
  // indistinguishable in the output otherwise (#1999, same guard Rule 19 already carries).
  if (drFiles.length === 0) {
    warn('Rule 17 scanned 0 DR files; do not read the green as a collision-free register.');
  }
  for (const defect of checkDeclaredDrIds(drFiles)) {
    fail(join(ROOT, defect.files[0]), `DR id ${defect.kind} — ${defect.message}`);
  }
} catch (err) {
  // NOT a silent `catch {}`. Constitution invariant 2: a missing or errored witness
  // fails closed AND VISIBLY, never quietly passes. A swallowed error here means the
  // rule validated nothing while the build stayed green — indistinguishable, from the
  // outside, from a register with no duplicates. (Same reasoning as Rule 16.)
  warn(
    `DR-id uniqueness check could not run (${err instanceof Error ? err.message : String(err)}) — ` +
      'Rule 17 validated NOTHING this run; do not read the green as a collision-free register.',
  );
}

// Rule 20 (non-fatal, #2921): every decision record carries `## In plain terms`.
// That section is what the founder reads to accept a DR, and it existed only in the
// generator template, so a hand-written DR skipped it with no gate noticing. WARNS
// until the existing corpus is backfilled, then flips to fatal. Not a silent catch
// (invariant 2): an unreadable register says so.
try {
  const drs = safeGlob(resolveDecisionsDir(), '.md').map((file) => ({
    file: relative(ROOT, file),
    content: readFileSync(file, 'utf-8'),
  }));
  for (const file of drsMissingPlainTerms(drs)) {
    warn(`${file}: decision record lacks a \`## In plain terms\` section (#2921).`);
  }
} catch (err) {
  warn(
    `DR required-section check could not run (${err instanceof Error ? err.message : String(err)}) — ` +
      'Rule 20 validated NOTHING this run.',
  );
}

// Rule 18 (FATAL, #1418): the spec-side twin of Rule 17 — two spec directories
// declaring one `id:`, or a spec whose declared `id:` disagrees with its directory.
//
// DR ids have been collision-checked since #1226; spec ids were not, and on 2026-08-07
// FIVE specs simultaneously declared `id: SPEC-052`. Same lost-update cause as the DR
// case: spec creation hands out `max(existing) + 1` against the LOCAL checkout, and
// concurrent worktree sessions (#168, the normal mode here) each compute the same number
// correctly without seeing the other.
//
// Fatal rather than a warning, for the reason Rule 17 records: an approval sidecar is
// keyed by PATH but every human-facing lookup is keyed by ID, so a duplicate makes
// `facts approval SPEC-NNN` answer about whichever directory it walks first — truthfully
// about that file, while the maintainer's real approval sits on another. It joined ~110
// warnings nobody reads is exactly how the DR gap survived; this one starts fatal.
//
// The corpus was verified clean (50 specs, zero duplicates, zero id/directory mismatches)
// before this shipped, so it goes green on landing.
//
// This rule reads one tree. The cross-PR witness is `lib/spec-id-claims.ts`, which CI runs
// through scripts/check-dr-id-collision.ts in the `dr-id-collision` job (#1327).
//
// Corpus-wide, keyed on spec DIRECTORY (#849): a product-root spec
// (`specs/minspec/requirements.md`, SPEC-001) is a claimant too, so a new SPEC-001-* directory
// collides with it; shards of one spec are one claimant. Shard-vs-shard id agreement is Rule 7.
try {
  const specsRoot = join(ROOT, 'specs');
  const specFiles = safeGlob(specsRoot, '.md')
    .filter((file) => file.endsWith('requirements.md'))
    .map((file) => ({
      file: relative(ROOT, file),
      content: readFileSync(file, 'utf-8'),
    }));
  if (specFiles.length === 0) {
    warn('Rule 18 scanned 0 spec files; do not read the green as a collision-free corpus.');
  }
  for (const defect of checkDeclaredSpecIds(specFiles)) {
    fail(join(ROOT, defect.files[0]), `Spec id ${defect.kind} — ${defect.message}`);
  }
} catch (err) {
  // Same fail-visibly discipline as Rule 17 (constitution invariant 2): a swallowed error
  // would mean this rule validated NOTHING while the build stayed green — indistinguishable
  // from a corpus with no collisions.
  warn(
    `Spec-id uniqueness check could not run (${err instanceof Error ? err.message : String(err)}) — ` +
      'Rule 18 validated NOTHING this run; do not read the green as a collision-free corpus.',
  );
}

// Rule 28 (FATAL, #396): epic-id uniqueness — the third register beside Rule 17 (DR) and
// Rule 18 (spec). Concurrent `max+1` allocation hands two epics one id; the dangling-ref
// check cannot see it because a duplicate still resolves. Fails CLOSED and visibly when the
// corpus cannot be listed or read (invariant 2).
{
  const epicIdFiles: { file: string; content: string }[] = [];
  eachFile(
    'Rule 28',
    listCorpus('Rule 28', epicsDir, '.md', true).filter((f) => /^EPIC-\d+/.test(basename(f))),
    true,
    (file) => {
      epicIdFiles.push({ file: relative(ROOT, file), content: readFileSync(file, 'utf-8') });
    },
  );
  for (const defect of checkDeclaredEpicIds(epicIdFiles)) {
    fail(join(ROOT, defect.files[0]), `Epic id ${defect.kind} — ${defect.message}`);
  }
}

// Rule 26 (FATAL, #1641): decision-record frontmatter closed set. The spec side has
// CLOSED_SET_FIELDS; a DR `status:` was only compared to INDEX.md (Rule 8), never to a
// legal value set. Asserts `status` is present and legal, and rejects retired field
// spellings (append-only alias table in scripts/lib/dr-closed-set.ts). Not a silent
// catch (invariant 2): a listing/read/check error FAILS the gate closed (per-file isolation); a zero-file scan is flagged.
{
  const drFiles = listCorpus('Rule 26', resolveDecisionsDir(), '.md', true);
  const drs: { file: string; content: string }[] = [];
  eachFile('Rule 26', drFiles, true, (file) => {
    drs.push({ file: relative(ROOT, file), content: readFileSync(file, 'utf-8') });
  });
  if (drFiles.length === 0) {
    warn('Rule 26 scanned 0 DR files; do not read the green as a clean register.');
  }
  try {
    for (const d of checkDrFrontmatterClosedSet(drs)) {
      fail(join(ROOT, d.file), `DR frontmatter — ${d.message}`);
    }
  } catch (err) {
    reportUnrunnable('Rule 26', 'the DR frontmatter closed-set check could not run', err, true, resolveDecisionsDir());
  }
}

// Rule 8 (FATAL): INDEX.md status must match each DR's frontmatter status
// (issue #220). INDEX.md is a DERIVED artifact whose only regeneration paths
// require the extension to be running; a direct/agent/sed edit to a DR's status
// bypasses all of them and leaves the INDEX stale. This gate makes that drift
// un-committable regardless of how the edit was made. Symmetric — flags a value
// mismatch, a DR with no INDEX entry, and an INDEX entry with no DR file.
try {
  const statusDrifts = validateDrIndexStatus(resolveDecisionsDir());
  for (const d of statusDrifts) {
    fail(join(resolveDecisionsDir(), 'INDEX.md'), `DR-index status drift — ${d.message}`);
  }
} catch (err) {
  // validateDrIndexStatus already returns [] for an absent dir or INDEX.md (#2000).
  reportUnrunnable('Rule 8', 'the DR index status check could not run', err, true, join(resolveDecisionsDir(), 'INDEX.md'));
}

// Rule 16 (FATAL, #1145): an ACCEPTED DR that claims to amend or supersede
// another DR, whose target never mentions it. `acceptAdrCommand` sets one status
// and regenerates INDEX.md — it NEVER opens a second file, so an amendment lives
// entirely in a human remembering a sentence. Measured 2026-08-05: three accepted
// DRs had claimed amendments their targets had never heard of, one of them
// load-bearing (DR-070 §3 read "there is no second admission lane" while two
// shipped front ends were a second authorising party). An accepted DR is
// authoritative, so a stale one does not merely go out of date — it misinforms,
// which is this product's worst defect class.
//
// FATAL rather than a warning, and the corpus was cleaned first so it starts
// green: a warning joins ~110 others and is read by nobody, which is how the
// original gap survived. `proposed` sources are exempt by construction — a
// pending amendment is exactly what proposed means.
try {
  const amendmentGaps = validateDrAmendments(resolveDecisionsDir());
  for (const g of amendmentGaps) {
    fail(join(resolveDecisionsDir(), `${g.target}.md`), `DR amendment not carried out — ${g.message}`);
  }
} catch (err) {
  // Deliberately NOT a silent `catch {}` like its siblings. Constitution invariant 2:
  // a missing or errored witness must fail closed AND VISIBLY, never quietly pass. A
  // swallowed error here means the gate validated nothing while the build stayed green
  // — indistinguishable, from the outside, from a clean corpus. Warn rather than fail,
  // because an unreadable decisions directory is a repo-shape problem this rule does
  // not own; but say so out loud. (The identical silent catch in Rules 6/8 predates
  // this and is left alone rather than widened here — noted for a separate sweep.)
  warn(`DR-amendment check could not run (${err instanceof Error ? err.message : String(err)}) — Rule 16 validated NOTHING this run; do not read the green as a clean register.`);
}

// Rule 16 advisory twin (WARN, #3106): the same check for PROPOSED sources. Rule 16 is
// fatal at acceptance but exempts proposed DRs, so without this nothing warned while the
// target notes could still be staged in the proposing PR — the gate first fired on the
// founder's own acceptance PR, which cannot contain the fix. Warn-only: a pending
// amendment is what proposed means. Accept ADR refuses on the same condition.
try {
  for (const g of validatePendingDrAmendments(resolveDecisionsDir())) {
    warn(
      `${join(resolveDecisionsDir(), `${g.target}.md`)}: DR amendment pending — ${g.source} (proposed) ${g.relation} ${g.target}, ` +
        `but ${g.target} never mentions ${g.source}; stage an "Amended by ${g.source} (on acceptance)" note in the proposing PR, ` +
        `or acceptance will fail Rule 16.`,
    );
  }
} catch (err) {
  warn(`Pending DR-amendment check could not run (${err instanceof Error ? err.message : String(err)}) — the Rule 16 advisory validated NOTHING this run.`);
}

// Parent-register exemptions for Rule 9 (#3752). `scripts/reference-check-exemptions.json`
// lists ids that name an artifact in another repo's register, written bare in prose. Each
// entry carries a reason. Fails VISIBLE, never silent (invariant 2): an unreadable or
// malformed list warns that the exemptions were NOT applied (so the corpus reads red, not
// falsely green), and an exempt id that now resolves locally warns so the list cannot rot
// into a blanket look-away.
function loadReferenceExemptions(reg: ReferenceRegistry): Set<string> {
  const file = join(ROOT, 'scripts', 'reference-check-exemptions.json');
  const ids = new Set<string>();
  // An ABSENT list is the declared "no exemptions" state (any other corpus); only a
  // list that exists and cannot be used is reported.
  if (!existsSync(file)) return ids;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as { exemptions?: Array<{ id?: unknown; reason?: unknown }> };
    if (!Array.isArray(parsed.exemptions)) throw new Error('missing "exemptions" array');
    for (const e of parsed.exemptions) {
      if (typeof e.id !== 'string' || !/^(SPEC|DR|EPIC)-\d{3,}$/.test(e.id)) throw new Error(`bad exemption id ${JSON.stringify(e.id)}`);
      if (typeof e.reason !== 'string' || e.reason.trim() === '') throw new Error(`exemption ${e.id} has no written reason`);
      const local = e.id.startsWith('SPEC') ? reg.specs : e.id.startsWith('DR') ? reg.decisions : reg.epics;
      if (local.has(e.id)) warn(`ref-check exemption ${e.id} now resolves locally — remove it from scripts/reference-check-exemptions.json.`);
      ids.add(e.id);
    }
  } catch (err) {
    reportUnrunnable('Rule 9', 'the parent-register exemption list could not be loaded, so NO exemptions were applied', err, false, file);
    return new Set();
  }
  return ids;
}

// Rule 9 (non-fatal — Slice-1, #161): dangling-reference checker. Scans every
// spec + DR for SPEC/DR/EPIC/file:line citations and WARNS on any that resolve to
// no existing artifact or file (phantom ids, drifted line citations, broken
// research-doc paths). Warn-first by design: the corpus today carries known
// cross-repo refs (SPEC-100/101/102 @ scroogellm) that this slice surfaces rather
// than blocks; tightening to a hard failure is a follow-up once the corpus is
// clean and the `@namespace` exemption is adopted. Standalone module — does not
// touch spec-validator.ts.
{
  let registry: ReferenceRegistry = { specs: new Set(), decisions: new Set(), epics: new Set(), fileExists: () => false };
  let registryOk = true;
  try {
    registry = buildReferenceRegistry();
    registry.externalIds = loadReferenceExemptions(registry);
  } catch (err) {
    // Without the registry every citation would read as dangling; say so once and skip.
    registryOk = false;
    reportUnrunnable('Rule 9', 'the reference registry could not be built', err, false);
  }
  // Scan specs + decisions. Paths in file:line citations are resolved relative to
  // the artifact's own directory first, then the repo root — matching how authors
  // actually write `../../docs/research/…` and `src/foo.ts#L42`.
  const artifactFiles = registryOk
    ? [
        ...listCorpus('Rule 9', specsDir, '.md', false),
        ...listCorpus('Rule 9', resolveDecisionsDir(), '.md', false),
      ]
    : [];
  eachFile('Rule 9', artifactFiles, false, (file) => {
    const content = readFileSync(file, 'utf-8');
    const artifactDir = dirname(file);
    const scopedRegistry: ReferenceRegistry = {
      ...registry,
      fileExists: (relPath) =>
        existsSync(join(artifactDir, relPath)) || existsSync(join(ROOT, relPath)),
      readFile: (relPath) => {
        for (const p of [join(artifactDir, relPath), join(ROOT, relPath)]) {
          try {
            if (statSync(p).isFile()) return readFileSync(p, 'utf-8');
          } catch {
            // try the next candidate
          }
        }
        return undefined;
      },
    };
    for (const v of checkReferences(content, scopedRegistry)) {
      warn(`ref-check ${relative(ROOT, file)}: ${v.message}`);
    }
    // Fidelity tier (#1643): warning severity — line bound + nearby-literal echo.
    for (const v of checkCitationFidelity(content, scopedRegistry)) {
      warn(`ref-check ${relative(ROOT, file)}: ${v.message}`);
    }
  });
}

// Rule 10 (non-fatal, #630): orphaned approval sidecars. Flags a committed
// `.minspec/approvals/**.json` record whose keyed path no longer classifies as
// an approvable spec (e.g. a `design.md.json` / `tasks.md.json` sidecar minted
// before the classifier narrowed to requirements.md/spec.md). These sidecars
// are never re-hashed or GC'd by the current approve path, so a naive reader
// could mistake a stale record for live ground truth. WARNS only — a durable
// gate makes the drift visible without failing the build on already-committed
// history.
try {
  for (const orphan of listOrphanedRecords(ROOT)) {
    warn(`orphaned approval sidecar for "${orphan.specPath}" (no longer an approvable spec): ${relative(ROOT, orphan.sidecarFile)}`);
  }
} catch (err) {
  // listOrphanedRecords tolerates an absent approvals dir itself (#2000).
  reportUnrunnable('Rule 10', 'the orphaned-approval check could not run', err, false);
}

// Rule 30 delegation witness (#3831). A stale SPEC approval is a warning, not a failure,
// only when ALL of these hold, each read from the BASE (the merge-base with
// origin/<GITHUB_BASE_REF or main>), never from the change under validation, so a change
// cannot grant itself coverage by editing a delegation, a decision record or a tier:
//   - a live delegation in .minspec/delegations.json covers a bot spec approval of this
//     spec's tier (`evaluateDelegation`, the delegated caller's own pre-check), which also
//     requires its decision record accepted and the repeat-fix share known and under the
//     tripwire (a shallow clone reads the share as unknown, so it stays fatal);
//   - the approval record on disk is byte-identical to the base's (the change did not touch
//     the sidecar: DR-081 section 5 forbids a change carrying both a spec and its record).
// Anything unreadable (no git, no base in the clone, no or unparseable delegations) is "not
// covered", and the finding stays fatal. On a push to main the base is HEAD itself.
interface Rule30Context {
  readonly base: string;
  readonly repo: string;
  readonly delegations: LiveDelegation[];
  readonly share: number | undefined;
  readonly shareWhy: string | undefined;
  readonly today: string;
}

const RULE30_TIERS: readonly DelegationTier[] = ['T1', 'T2', 'T3', 'T4'];

function rule30Git(args: string[]): string | null {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
}

function readRule30Context(): Rule30Context | string {
  const top = rule30Git(['rev-parse', '--show-toplevel'])?.trim();
  let sameRoot = false;
  try {
    sameRoot = top !== undefined && realpathSync(top) === realpathSync(ROOT);
  } catch {
    sameRoot = false;
  }
  if (!sameRoot) return 'the validated directory is not the root of a git repository, so the base cannot be read';
  const baseBranch = process.env.GITHUB_BASE_REF || 'main';
  if (!/^[A-Za-z0-9._/-]+$/.test(baseBranch)) return `the base branch name ${JSON.stringify(baseBranch)} is not a plain ref`;
  const baseRef = `origin/${baseBranch}`;
  const base = rule30Git(['merge-base', 'HEAD', baseRef])?.trim();
  if (!base) {
    return `no merge-base with ${baseRef} in this clone (a shallow CI checkout has none; the delegated-edit warning needs fetch-depth: 0)`;
  }
  const text = rule30Git(['show', `${base}:.minspec/delegations.json`]);
  if (text === null) return `no .minspec/delegations.json on the base ${base.slice(0, 12)}`;
  const delegations = parseDelegations(text);
  if (delegations === undefined) return `.minspec/delegations.json on the base ${base.slice(0, 12)} is unreadable`;
  const url = rule30Git(['remote', 'get-url', 'origin'])?.trim() ?? '';
  const repo = url.match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/)?.[1];
  if (repo === undefined) return 'the repository is unknown (no GitHub origin remote)';
  const today = utcToday();
  const m = readRepeatFixShare(ROOT, base, today);
  return { base, repo, delegations, share: m.share, shareWhy: m.reason, today };
}

function rule30Coverage(ctx: Rule30Context | string, s: StaleSidecar): StaleCoverage {
  if (typeof ctx === 'string') return { covered: false, detail: ctx };
  const act = actForPath(s.specPath);
  if (act !== 'spec-approval') return { covered: false, detail: 'only spec approvals are covered' };
  const sidecar = `.minspec/approvals/${s.specPath}.json`;
  const baseSidecar = rule30Git(['show', `${ctx.base}:${sidecar}`]);
  if (baseSidecar === null) return { covered: false, detail: `the approval record ${sidecar} is not on the base, so this change wrote it` };
  let onDisk: string;
  try {
    onDisk = readFileSync(join(ROOT, sidecar), 'utf-8');
  } catch (err) {
    return { covered: false, detail: `the approval record ${sidecar} could not be read: ${(err as Error).message}` };
  }
  if (onDisk !== baseSidecar) {
    return { covered: false, detail: `this change also edits the approval record ${sidecar} (DR-081 section 5: a change may not carry both a spec and its approval)` };
  }
  const baseSpec = rule30Git(['show', `${ctx.base}:${s.specPath}`]);
  const tier = baseSpec === null ? undefined : frontmatterField(baseSpec, 'tier');
  if (tier === undefined || !RULE30_TIERS.includes(tier as DelegationTier)) {
    return { covered: false, detail: 'the spec on the base declares no tier T1..T4' };
  }
  const decisionStatus = (id: string): string | undefined => {
    if (!/^DR-\d+$/.test(id)) return undefined;
    const t = rule30Git(['show', `${ctx.base}:docs/decisions/${id}.md`]);
    return t === null ? undefined : frontmatterField(t, 'status');
  };
  const v = evaluateDelegation(ctx.delegations, decisionStatus, {
    repo: ctx.repo,
    act,
    tier: tier as DelegationTier,
    actor: BOT_ACTOR,
    author: '(pre-check)',
    verdictBy: '(pre-check verdict)',
    repeatFixShare: ctx.share,
    today: ctx.today,
    paths: [s.specPath],
  });
  const why = !v.covered && ctx.share === undefined && ctx.shareWhy ? ` (${ctx.shareWhy})` : '';
  return { covered: v.covered === true, detail: `${v.detail}${why}` };
}

// Rule 30 (FATAL for specs, #1227): a committed approval sidecar must match the file it
// approves. #1205 landed an approval and #1181 then added `implements:` (a hashed field),
// so `main` read `status: planning` while the record resolved `stale`; both PRs were green
// because CI checked the field's presence, never the approval it invalidated. The pre-commit
// race gate (#424) sees one commit; this sees the merged tree. Decision-record/epic sidecars
// warn only (existing corpus drift); orphans are Rule 10's.
try {
  const exemptFile = join(ROOT, 'scripts', 'stale-approval-exemptions.json');
  const exempt = new Map<string, string>();
  // ABSENT list = the declared "no known debt" state; a present-but-malformed one fails closed.
  if (existsSync(exemptFile)) {
    try {
      const parsed = JSON.parse(readFileSync(exemptFile, 'utf-8')) as { exemptions?: Array<{ path?: unknown; reason?: unknown }> };
      if (!Array.isArray(parsed.exemptions)) throw new Error('missing "exemptions" array');
      for (const e of parsed.exemptions) {
        if (typeof e.path !== 'string' || e.path === '') throw new Error(`bad exemption path ${JSON.stringify(e.path)}`);
        if (typeof e.reason !== 'string' || e.reason.trim() === '') throw new Error(`exemption ${e.path} has no written reason`);
        exempt.set(e.path, e.reason);
      }
    } catch (err) {
      exempt.clear();
      reportUnrunnable('Rule 30', 'the stale-approval exemption list could not be loaded, so NO exemptions were applied', err, true, exemptFile);
    }
  }
  const staleNow = new Set<string>();
  const stale = findStaleSidecars(
    listRecords(ROOT),
    (p) => canonicalSpecHash(join(ROOT, p)),
    (p) => classifyApprovablePath(p),
  );
  // Exempt (known-debt) findings never reach the delegation witness: they warn already.
  let ctx: Rule30Context | string | undefined;
  const judged = applyStaleDelegationCoverage(stale, (s) =>
    exempt.has(s.specPath) ? { covered: false, detail: 'known debt (exempt), not asked' } : rule30Coverage((ctx ??= readRule30Context()), s),
  );
  for (const { sidecar: s, fatal, note } of judged) {
    const msg =
      `stale approval (#1227) - sidecar records specHash ${s.recorded.slice(0, 12)}... but the file now hashes to ${s.current.slice(0, 12)}.... ` +
      'A hashed field changed after approval; re-run "MinSpec: Approve Spec" (or revert the edit) so the signpost and the record agree.';
    staleNow.add(s.specPath);
    const debt = exempt.get(s.specPath);
    if (fatal && debt === undefined) fail(join(ROOT, s.specPath), `${msg}${note !== undefined ? `\n      ${note}` : ''}`);
    else if (debt !== undefined) warn(`${s.specPath}: ${msg} [known debt: ${debt}]`);
    else if (note !== undefined) {
      warn(
        `${s.specPath}: ${msg}\n      ${note}\n      ` +
          'The spec reads unapproved until the delegated caller (scripts/lib/delegated-approval-caller.ts) re-approves it after this content merges; the freeze gate refuses code against it meanwhile.',
      );
    } else warn(`${s.specPath}: ${msg}`);
  }
  for (const p of exempt.keys()) {
    if (!staleNow.has(p)) warn(`${p}: no longer stale - remove it from scripts/stale-approval-exemptions.json.`);
  }
} catch (err) {
  reportUnrunnable('Rule 30', 'the stale-approval check could not run', err, true);
}

// Rule 11 (FATAL, #626): the body status line must match frontmatter `status:`.
// The #362 backfill found ~20-29 approvables whose frontmatter `status:` disagreed with
// the body `**Status:**` (specs) / `## Status` (DRs) line — status-correction / re-approval
// commits flip the frontmatter field to match the record and leave the prose header stale,
// and nothing checked the two agree (the recurring validator-asymmetry class: present-and-
// valid is checked, cross-representation PARITY of the same fact is not). Two disagreeing
// status readouts in one file is the worst never-wrong defect. Conservative: only a body
// line whose leading token is a RECOGNISED status word AND differs is flagged, so free-form
// status prose ("Clarify complete — awaiting Approve", "Specifying (derived — …)") can never
// false-positive (a false error would block a legitimate commit).
//
// Rule 11b (WARN, #968): a status line the parser CANNOT READ must be visible.
// A silent non-comparable is how #968 hid — the DR arm could not read an emphasised
// "**Proposed**, …" line, returned "not comparable", and that was indistinguishable from
// "agrees". The register's only 2 real mismatches were exactly the 2 files it could not
// read, so the FATAL rule above reported nothing while missing 2/2 defects. Reading
// failures are now counted and surfaced: still non-blocking (an unreadable line is not
// proof of a defect, and a false FATAL would block legitimate commits), but never silent.
// Constitution invariant #2 — no silent gate.
{
  const parityFiles: { file: string; kind: 'spec' | 'dr' }[] = [
    ...listCorpus('Rule 11', specsDir, '.md', true).map((file) => ({ file, kind: 'spec' as const })),
    ...listCorpus('Rule 11', resolveDecisionsDir(), '.md', true).map((file) => ({ file, kind: 'dr' as const })),
  ];
  const unreadable: string[] = [];
  const kindOf = new Map(parityFiles.map((p) => [p.file, p.kind] as const));
  eachFile('Rule 11', parityFiles.map((p) => p.file), true, (file) => {
    const kind = kindOf.get(file) as 'spec' | 'dr';
    const content = readFileSync(file, 'utf-8');
    const fm = parseFrontmatter(content);
    const finding = checkStatusParity(content, fm.status, kind);
    if (finding) {
      fail(
        relative(ROOT, file),
        `status parity (#626) — frontmatter \`status: ${finding.frontmatter}\` disagrees with the body status line "${finding.body}" (line ${finding.line}). Reconcile the two: advance/correct whichever is stale. A file showing two different statuses is a false signpost.`,
      );
    }

    // #1223: compare EVERY status claim, not just the one `checkStatusParity` picks.
    // A DR can carry a `## Status` section AND a head blockquote, and they can disagree —
    // DR-022 had frontmatter `accepted`, section `accepted`, blockquote `proposed`, so the
    // singular check compared the two that agreed and never saw the third.
    const fmToken = (fm.status ?? '').trim().split(/\s+/)[0]?.replace(/#.*$/, '').toLowerCase();
    if (fmToken) {
      for (const claim of inspectAllStatusClaims(content, kind)) {
        if (claim.kind !== 'comparable') continue;
        if (claim.token === fmToken) continue;
        if (finding && finding.line === claim.line) continue; // already reported above
        fail(
          relative(ROOT, file),
          `status parity (#1223) — frontmatter \`status: ${fmToken}\` disagrees with a SECOND status claim "${claim.token}" (line ${claim.line}). A document asserting its status in two places must say the same thing in both; whichever is stale, reconcile it.`,
        );
      }
    }

    const shape = inspectStatusLine(content, kind);
    if (shape.kind === 'unparseable') {
      unreadable.push(`${relative(ROOT, file)}:${shape.line} "${shape.text}"`);
    }
  });
  if (unreadable.length > 0) {
    const shown = unreadable.slice(0, 5).join('; ');
    const more = unreadable.length > 5 ? ` (+${unreadable.length - 5} more)` : '';
    warn(
      `status parity (#968) — ${unreadable.length} status line(s) exist but could not be read, so rule 11 is NOT checking them: ${shown}${more}. Either reword to lead with a status word, or teach status-parity.ts the shape.`,
    );
  }
}

// Rule 12 (FATAL, #678): every file scripts/gen-ci-templates.mjs generates —
// packages/minspec/src/lib/ci-review-templates.ts and hook-templates.ts — must be
// byte-identical to what the generator regenerates from the repo's own working
// sources: the CI-review stack (.github/workflows/ai-review.yml + ready-to-merge.yml
// + ai-review-retry.yml, scripts/review-branch.sh, scripts/review-decide.sh,
// scripts/roles/*, .github/scripts/ai-review-guard.js) and the Claude Code hooks
// (.claude/hooks/session-title.{sh,py}, #1093). Editing any of those source
// files without regenerating the embedded copy used to drift silently — the
// `ci-stack-portability` vitest suite was the only gate, and it only runs on
// push/PR, so the drift landed on main before anyone caught it (3 recurrences:
// #453→#619, #619→#635, an ai-review.yml comment edit→#675). This rule runs in
// CI's `lint` job (`npm run validate`) on every PR regardless of which files
// changed, turning a silent main-breakage into a commit/PR-time error with the
// exact fix command. Dynamic `import()` (not a top-level await) keeps this file
// runnable under either CJS or ESM compilation of this script.
//
// FAIL CLOSED (#871, constitution invariant 2). This rule used to wrap its WHOLE body
// in `try { … } catch { /* stay silent */ }`, which made it the one gate guaranteed not
// to notice the thing it exists to notice: a registered managed source that is absent or
// unreadable throws inside `generateAll`, and the catch turned that into a quiet pass —
// while also abandoning every generated file after the first error. "Could not check" is
// not "checked and fine", and the corpus-optional rules this was copied from are not an
// analogy: those scan directories that legitimately may not exist, whereas every path
// here is REGISTERED in the generator, so its absence is a defect by construction.
async function checkCiReviewTemplatesFresh(): Promise<void> {
  type GeneratedFile = { outputPath: string; content: string };
  const GEN = join(ROOT, 'scripts/gen-ci-templates.mjs');
  let gen: {
    generateAll: (repoRoot: string) => GeneratedFile[];
    CI_TEMPLATE_OUTPUT_PATHS?: readonly string[];
  };
  try {
    gen = await import('./gen-ci-templates.mjs');
  } catch (error) {
    fail(GEN, `cannot be loaded (${(error as Error).message}) — template staleness is UNVERIFIED, not clean.`);
    return;
  }

  // APPLICABILITY, decided BEFORE anything can throw, and decided on the generated
  // OUTPUTS rather than on the sources. `ROOT` is `process.cwd()`, so this script is
  // also run against scratch trees that were never meant to hold an embedded-template
  // stack; "this is not that repo" is a real answer and must stay distinguishable from
  // "this repo is broken". Keying on a SOURCE would collapse the two — a deleted
  // managed source would read as "not that repo" and go quiet, which is the #871 hole.
  const outputs = gen.CI_TEMPLATE_OUTPUT_PATHS ?? [];
  if (!outputs.some((p) => existsSync(join(ROOT, p)))) return;

  // Iterate EVERY generated file the generator owns (the CI-review stack and the
  // Claude Code hook stack, #1093) rather than naming one — a file added to the
  // generator is gated here without anyone remembering to widen this rule.
  let generated: GeneratedFile[];
  try {
    generated = gen.generateAll(ROOT);
  } catch (error) {
    fail(GEN, `${(error as Error).message}`);
    return;
  }

  for (const { outputPath, content } of generated) {
    const outFile = join(ROOT, outputPath);
    let onDisk: string;
    try {
      onDisk = readFileSync(outFile, 'utf-8');
    } catch (error) {
      // Keep going: one missing generated file must not stop the remaining ones being
      // checked ("never … stops evaluating", invariant 2).
      fail(outFile, `generated file is missing or unreadable (${(error as Error).message}). Run: node scripts/gen-ci-templates.mjs`);
      continue;
    }
    if (onDisk !== content) {
      fail(
        outFile,
        'stale — drifted from its on-disk sources (#678). Run: node scripts/gen-ci-templates.mjs',
      );
    }
  }
}

// Rule 13 (FATAL, #654): T3/T4 specs must carry acceptance criteria. This rule
// was previously enforced ONLY by the in-extension approve gate (`validateSpec`
// in spec-validator.ts) — nothing on the commit/CI path called it, so a
// hand-authored or agent-authored T3/T4 requirements.md with no AC section
// passed commit → CI → PR → merge unchecked (SPEC-034 / #644, caught only by a
// human opening the approve flow by hand). `checkAcceptanceCriteria` is the
// SAME function `validateSpec` calls — not a reimplementation that could drift
// from it again (Goal G-6: one rule, enforced identically on every surface).
{
  const specFiles = listCorpus('Rule 13', specsDir, '.md', true);
  eachFile('Rule 13', specFiles, true, (file) => {
    const content = readFileSync(file, 'utf-8');
    const violation = checkAcceptanceCriteria(parseSpec(content));
    if (violation) {
      fail(file, `${violation.message} ${violation.fixHint}`);
    }
  });
}

// Rule 15 (#460, SPEC-038): T3/T4 specs past Clarify must declare their owned
// code (implements:/affects:). `validateOwnership` is the SAME function the
// in-extension approve gate (`validateSpec`) calls — enforced identically on the
// commit/CI surface, not a reimplementation that could drift (Goal G-6, the #654
// lesson). Ships as `warn` per `ownershipDeclaration` (FR-7 ratchet) — inert
// until the corpus is backfilled, then a one-line flip to `error` makes it FATAL
// here too. `ownership.implements.invalid` is always fatal (a malformed path).
{
  const ownCfg = loadConfig(ROOT);
  const ownFailsClosed = ownCfg.ownershipDeclaration === 'error';
  eachFile('Rule 15', listCorpus('Rule 15', specsDir, '.md', ownFailsClosed), ownFailsClosed, (file) => {
    const content = readFileSync(file, 'utf-8');
    for (const v of validateOwnership(parseSpec(content), ownCfg)) {
      if (v.severity === 'error') fail(file, `${v.message} ${v.fixHint}`);
      else warn(`ownership ${relative(ROOT, file)}: ${v.message}`);
    }
  });
}

// Rule 22 (#1751): a spec whose `phases.implement` is `in-progress`/`done` must
// have its declared `implements:` files actually exist on disk. `validateOwnership`
// (Rule 15 above) only checks the OTHER direction — a declared path is valid whether
// or not it exists yet (greenfield ownership). Nothing previously checked that a
// spec CLAIMING active/finished implementation work owns real files; SPEC-065's
// backfilled `phases:` block claimed `implement: in-progress` with none of its five
// declared `implements:` files on disk, and only an ai-review LLM panel caught it
// (PR #1661) — this rule makes that deterministic and gates it on the commit/CI
// surface. `validateImplementEvidence` is the SAME function `validateSpec`'s
// in-extension approve gate calls (Goal G-6: one rule, every surface). Ships as
// `warn` by default (`implementEvidence` FR-7 ratchet, mirrors Rule 15's
// `ownershipDeclaration`) — inert until flipped to `error`.
{
  const evCfg = loadConfig(ROOT);
  const evFailsClosed = evCfg.implementEvidence === 'error';
  eachFile('Rule 22', listCorpus('Rule 22', specsDir, '.md', evFailsClosed), evFailsClosed, (file) => {
    const content = readFileSync(file, 'utf-8');
    // implements: paths are always repo-ROOT-relative (SPEC-038), unlike Rule 9's
    // file:line citations — an owned-code path is never resolved against the
    // spec's own directory.
    for (const v of validateImplementEvidence(
      parseSpec(content),
      evCfg,
      (relPath) => existsSync(join(ROOT, relPath)),
    )) {
      if (v.severity === 'error') fail(file, `${v.message} ${v.fixHint}`);
      else warn(`implement-evidence ${relative(ROOT, file)}: ${v.message}`);
    }
  });
}

// Rule 27 (#1812, `decision.status-contradiction`): one document marking the SAME decision id
// (`D<n>`/`OQ<n>`/`PQ<n>`) both open ("still open", "remain open", "Decision needed — D1") and
// resolved ("RESOLVED <date> — ...") — the stale-sibling defect ai-review caught post-push in
// #1658 and #1797. A marker match on this repo's own vocabulary, NOT a general consistency
// checker: contradictions phrased outside the conventional forms are missed (ai-review stays
// the backstop). `warn` by default, `error` via `decisionStatusContradiction` (FR-7 ratchet).
{
  const dcCfg = loadConfig(ROOT);
  const dcFailsClosed = dcCfg.decisionStatusContradiction === 'error';
  const dcRoots = [specsDir, resolveDecisionsDir()];
  for (const root of dcRoots) {
    eachFile('Rule 27', listCorpus('Rule 27', root, '.md', dcFailsClosed), dcFailsClosed, (file) => {
      for (const f of findDecisionContradictions(readFileSync(file, 'utf-8'))) {
        const msg =
          `${f.id} is marked open at line ${f.openLine} and resolved at line ${f.resolvedLine} ` +
          `(#1812). Update every register that states it (frontmatter comment, FR bodies, Clarify ` +
          `block, DR note) so the document says one thing.`;
        if (dcFailsClosed) fail(file, msg);
        else warn(`decision-status-contradiction ${relative(ROOT, file)}: ${msg}`);
      }
    });
  }
}

// Rule 14 (harden, #760): every MANAGED_REGION_TEMPLATES output path present on
// disk must carry valid MinSpec markers. `refreshManagedRegionTemplates`
// (scaffold.ts) already DETECTS a marker-less managed file — but only when a
// human happens to run "MinSpec: Refresh Harness Files"; until then the file is
// fully committable. Root-caused via a scrooge port (#48/#760): two CI-review
// files were hand-ported without markers, one then diverged locally, and both
// stayed merged, unnoticed, across several commits. FATAL when the body has
// diverged (auto-heal cannot recover it, so Refresh will skip + warn this file
// silently forever); a WARN when the body is still byte-identical to the
// template (auto-heal can restore the markers losslessly — worth surfacing, not
// blocking). `SELF_HOSTED_TEMPLATE_NAMES` excludes the #564 CI-review-stack
// templates in THIS repo only: minspec authors those files directly (never
// marker-wrapped here) and gates their freshness via Rule 12 above instead.
try {
  for (const v of checkManagedRegionMarkers(ROOT, detectTools(ROOT), {
    exclude: SELF_HOSTED_TEMPLATE_NAMES,
  })) {
    if (v.severity === 'error') {
      fail(join(ROOT, v.outputPath), v.message);
    } else {
      warn(`${v.outputPath}: ${v.message}`);
    }
  }
} catch (err) {
  // A managed file that cannot be read stops the whole marker sweep; say so (#2000).
  reportUnrunnable('Rule 14', 'the managed-region marker check could not run', err, false);
}

// Rule 23 (#1912): the `status:` frontmatter line carries a value and nothing
// else (the #1900 convention). `validateStatusAnnotation` is the SAME function the
// in-extension approve gate (`validateSpec`) calls — enforced identically on the
// commit/CI surface, never a reimplementation that could drift (the #654 lesson).
//
// WHY CI AND NOT ONLY THE APPROVE GATE. The approve path runs the status WRITER, so
// a rule that fires only there reports the annotation at the moment it is being
// destroyed or orphaned. CI is what keeps the bad state out of the corpus in the
// first place, which is the Phase-4 gate #1879 was closed without.
//
// Ships as `warn` per `statusLineAnnotation` (the SPEC-038 FR-7 ratchet) — inert
// until the corpus is clean AND the writers consume continuation lines, then a
// one-line flip to `error` makes it FATAL here too.
//
// SCOPE: `specs/` only, matching Rule 15's wiring. The DR and epic writers carry the
// same defect (#1912 names all three), but every file the issue measured is a spec,
// and `parseSpec` is the spec reader — widening to `docs/decisions/` and `docs/epics/`
// belongs with the writer half, which is where those artifact kinds get their reader.
//
// NO SILENT SKIP (invariant #2). A single `try` around the whole loop would let one
// unreadable or unparseable file abort the sweep and leave every REMAINING file
// unchecked, with nothing said — best-effort enforcement wearing a green tick. Once
// `statusLineAnnotation` ratchets to `error` that is a merge-gating check going quiet,
// which is precisely what the invariant forbids. So: directory absence is the only
// silence, and a file the rule could not run on is REPORTED at the configured severity.
// DELIBERATELY NOT `safeGlob` — audit the feeder, not just a rule's own catch (#1999).
// This rule USED TO call `safeGlob`, and that made the per-file catch below unreachable
// for any error raised while BUILDING the list: `safeGlob` then converted a failure
// anywhere in its recursive walk into an empty list, so one unreadable directory under
// `specs/` handed this loop zero files and the catch never fired. Measured before the
// change: 2 findings on a clean tree, 0 with a single unreadable subdirectory, and
// `Frontmatter validation passed.` printed both times.
//
// So the throwing `glob` is used directly and the two cases are separated by hand:
// an absent `specs/` is the only silence, and a walk that throws is REPORTED. `safeGlob`
// itself has since been fixed (#1999 / PR #2005: it now tolerates only an absent root),
// so either walker would be correct here today. The explicit form is kept because it
// says which case is silent at the point of use.
// No try here on purpose: `loadConfig` is total (config.ts catches its own read/parse
// and returns DEFAULT_CONFIG), so a guard would be an unreachable branch pretending to
// cover something. That totality hides a separate, PRE-EXISTING downgrade — a corrupt
// `.minspec/config.json` silently drops a repo that configured `error` back to `warn`.
// That lives in shared config, not in this rule, and is filed rather than patched here.
const annCfg = loadConfig(ROOT);
const annFailsClosed = annCfg.statusLineAnnotation === 'error';
let annFiles: string[] = [];
if (existsSync(specsDir)) {
  try {
    annFiles = glob(specsDir, '.md');
  } catch (error) {
    const why = `the specs corpus could not be listed (${(error as Error).message}) — Rule 23 validated NOTHING this run; do not read the green as a clean corpus.`;
    if (annFailsClosed) fail(specsDir, why);
    else warn(`status-annotation: ${why}`);
  }
}
for (const file of annFiles) {
  let findings: ReturnType<typeof validateStatusAnnotation>;
  try {
    const parsed = parseSpec(readFileSync(file, 'utf-8'));
    findings = [
      ...validateStatusAnnotation(parsed, annCfg),
      ...validateFrontmatterProse(parsed, annCfg),
    ];
  } catch (error) {
    const why = `the status-annotation rules could not run on this file (${(error as Error).message})`;
    if (annFailsClosed) fail(file, why);
    else warn(`status-annotation ${relative(ROOT, file)}: ${why}`);
    continue;
  }
  for (const v of findings) {
    if (v.severity === 'error') fail(file, `${v.message} ${v.fixHint}`);
    else warn(`status-annotation ${relative(ROOT, file)}: ${v.message}`);
  }
}

// Rule 24 (#1595): the terminal half of the lifecycle. Nothing wrote
// `phases.implement: done` when a spec's build landed, and no rule noticed, so SPEC-038
// sat at `implementing` for ~33 days with all four of its PRs merged and the signpost
// pointing at it. `validateImplementCloseout` is the SAME function `validateSpec` calls
// (Goal G-6): `implement.finished-not-closed` (every task ticked, code on disk) and
// `implement.phantom-hole` (code on disk, zero ticks). The task count comes from
// `readSpecTaskTally`, the reader the signpost's implement hole uses, so the gate and the
// signpost cannot disagree. Ships as `warn` (`implementCloseout`, the FR-7 ratchet); the
// drain's close-out step (scripts/lib/close-finished-specs.ts) is the writer that clears
// the finished case. Same no-silent-skip shape as Rule 23: an unlistable corpus or a file
// the rule could not run on is reported, never dropped.
const closeCfg = loadConfig(ROOT);
const closeFailsClosed = closeCfg.implementCloseout === 'error';
let closeFiles: string[] = [];
if (existsSync(specsDir)) {
  try {
    closeFiles = glob(specsDir, '.md').filter((f) => /(^|[\\/])(requirements|spec)\.md$/.test(f));
  } catch (error) {
    const why = `the specs corpus could not be listed (${(error as Error).message}) - Rule 24 validated NOTHING this run.`;
    if (closeFailsClosed) fail(specsDir, why);
    else warn(`implement-closeout: ${why}`);
  }
}
for (const file of closeFiles) {
  let findings: ReturnType<typeof validateImplementCloseout>;
  try {
    const parsed = parseSpec(readFileSync(file, 'utf-8'));
    findings = validateImplementCloseout(parsed, closeCfg, {
      taskTally: readSpecTaskTally(file, parsed),
      pathExists: (relPath) => existsSync(join(ROOT, relPath)),
      approvalState: getApprovalStatus(ROOT, file),
    });
  } catch (error) {
    const why = `the implement close-out rules could not run on this file (${(error as Error).message})`;
    if (closeFailsClosed) fail(file, why);
    else warn(`implement-closeout ${relative(ROOT, file)}: ${why}`);
    continue;
  }
  for (const v of findings) {
    if (v.severity === 'error') fail(file, `${v.message} ${v.fixHint}`);
    else warn(`implement-closeout ${relative(ROOT, file)}: ${v.rule}: ${v.message}`);
  }
}

// Rule 19 (FATAL, #1683, DR-087): three integrity words are forbidden claims.
//
// DR-087 records that a hash binds content, never authorship, and that the strong
// integrity properties are structurally unavailable to a local offline tool. In a
// product whose pitch is that the signpost never lies, a false claim of a property
// IS the defect, so `tamper-proof`, `non-forgeable` and `non-repudiable` may not be
// asserted in the corpus.
//
// Why this rule exists at all: DR-087 is prose, and prose enforcing prose is the
// failure mode `.minspec/constitution.md` names. Without this check the decision is
// a convention nobody can fail.
//
// Why it does NOT try to detect negation: "MinSpec is not tamper-proof" is true and
// useful, but a gate that guesses at negation guesses wrong, and a wrong FATAL is
// worse than a noisy one. So the word is blocked outright and an author who means it
// deliberately says so with a `claim-ok` marker on the same line. That turns every
// use into a reviewable act, which is what DR-087 is actually asking for. The marker
// mirrors the `pii-ok` convention already used by the secret scanner.
//
// Known limitation, found by this rule catching itself: the match is plain text, so
// the word trips inside a FILE PATH or identifier as readily as inside a claim. The
// research note behind DR-087 was originally named `nonforgeable-log.md` and reddened
// the generated DR INDEX that quoted its path. Renaming was the right fix there, but
// where a path genuinely must carry the word, `claim-ok` is the escape. Teaching the
// rule about code spans was considered and rejected: it adds a parser to a gate whose
// whole value is being obvious, and a claim can trivially be written inside backticks.
//
// Second finding from the same episode: GENERATED artifacts inherit claims from their
// sources. The INDEX summary is derived from each DR's Context section, so a forbidden
// word in a DR that is itself exempt still propagates into a file that is not. The fix
// is upstream, in the source prose, not a wider exemption.
const FORBIDDEN_CLAIM_WORDS: ReadonlyArray<{ readonly pattern: RegExp; readonly instead: string }> = [
  { pattern: /tamper[-\s]?proof/i, instead: 'tamper-evident (and say what detects the tampering)' },
  { pattern: /(?:non[-\s]?|un)forgeable/i, instead: 'tamper-evident below an independently held mark' },
  // The noun form is included deliberately. DR-087 names the adjective, but
  // "the log provides non-repudiation" asserts the identical property, and a gate
  // that blocks the claim only in its adjectival dress is a gate with a documented
  // way around it.
  { pattern: /non[-\s]?repudia(?:ble|bility|tion)/i, instead: 'attributable (and name the identity that attributes it)' },
];

// Files that discuss these words rather than assert them. Kept deliberately short
// and stated with a reason, because every entry is a hole in the gate.
const CLAIM_WORD_EXEMPT: ReadonlyArray<{ readonly path: string; readonly why: string }> = [
  { path: 'docs/decisions/DR-087.md', why: 'defines the rule, so it must name the words' },
  { path: 'docs/research/', why: 'dated analyses of these properties, not product claims' },
];

try {
  const claimScanRoots = ['specs', 'docs'];
  let claimFilesScanned = 0;

  for (const root of claimScanRoots) {
    for (const file of safeGlob(join(ROOT, root), '.md')) {
      const rel = relative(ROOT, file).split(sep).join('/');
      if (CLAIM_WORD_EXEMPT.some(e => rel === e.path || rel.startsWith(e.path))) continue;
      claimFilesScanned++;

      const lines = readFileSync(file, 'utf-8').split('\n');
      lines.forEach((line, i) => {
        if (line.includes('claim-ok')) return;
        for (const { pattern, instead } of FORBIDDEN_CLAIM_WORDS) {
          const hit = line.match(pattern);
          if (hit) {
            fail(
              file,
              `line ${i + 1}: "${hit[0]}" is a forbidden integrity claim (DR-087). ` +
                `Say ${instead} instead, or add a \`claim-ok\` marker on this line if you ` +
                `are discussing the word rather than claiming the property.`,
            );
          }
        }
      });
    }
  }

  // A zero-file scan means the roots moved, not that the corpus is clean, so the
  // rule reports its own absence rather than passing quietly.
  //
  // Be precise about what this does and does not satisfy. Constitution invariant 2
  // has two halves: a missing witness must fail the gate CLOSED and VISIBLY. This
  // branch delivers the second half only. It warns loudly and exits 0, so it fails
  // OPEN, which means a genuine fs error or a moved root would let a forbidden claim
  // through with nothing worse than a warning. Calling that invariant-2 compliance
  // would be a claim this code does not support, which is the exact defect Rule 19
  // exists to catch.
  //
  // Left as warn() deliberately, to match Rules 16, 17 and 18, which all take the
  // same warn-not-fail route on an unrunnable check. Making Rule 19 alone fail closed
  // would be inconsistent and could wedge commits on a branch where specs/ or docs/
  // legitimately does not exist. Whether all four should instead fail closed is a
  // cross-cutting decision, tracked separately rather than settled here.
  if (claimFilesScanned === 0) {
    warn(
      'Rule 19 scanned 0 files; do not read the green as a corpus free of forbidden claims.',
    );
  }
} catch (err) {
  warn(
    `claim-word check could not run (${err instanceof Error ? err.message : String(err)}) — ` +
      'Rule 19 validated NOTHING this run; do not read the green as a clean corpus.',
  );
}

// Rule 20 (non-fatal, #2467): a decision or epic record carrying TWO
// frontmatter-shaped `---` blocks back to back. This is the shape
// `setAdrStatus` (adr-manager.ts:711-717) produces when handed a record whose
// EXISTING block it could not parse: it synthesizes a fresh LF block and
// prepends it, leaving the original block as body text immediately below,
// stale `status:` line and all — four `---` lines and two `status:` lines in
// one record. Nothing downstream notices: `listAdrs` reads only the FIRST
// block (adr-manager.ts:1308-1336), and the status-parity rule (Rule 11 above)
// compares frontmatter against a `## Status` section or a head blockquote — a
// stray body `status:` line is neither. The CRLF parsing fix (SPEC-095, #2397)
// stops new damage; this is the backstop for a file already damaged, which
// nothing else finds or repairs. WARN only (Low severity, #2467): the damage is
// visible in a diff, and whether any real project carries such a file is
// unverified.
{
  const doubledFmRoots: { dir: string; label: string }[] = [
    { dir: resolveDecisionsDir(), label: 'decision' },
    { dir: join(ROOT, 'docs', 'epics'), label: 'epic' },
  ];
  for (const { dir, label } of doubledFmRoots) {
    eachFile('Rule 20b', listCorpus('Rule 20b', dir, '.md', false), false, (file) => {
      const finding = detectDoubledFrontmatter(readFileSync(file, 'utf-8'));
      if (finding) {
        warn(
          `doubled-frontmatter ${relative(ROOT, file)}: this ${label} record carries TWO ` +
            `frontmatter-shaped blocks — the first closes at line ${finding.firstBlockEndLine}, ` +
            `and a second \`---\` block opens again immediately at line ${finding.secondBlockStartLine} ` +
            `(#2467). Likely a synthesized block prepended ahead of the original. Merge the two ` +
            `into one frontmatter block (keep the correct \`status:\`) and remove the stale duplicate.`,
        );
      }
    });
  }
}

// Rule 21 (non-fatal, #2467): a generated harness file (CLAUDE.md, AGENTS.md,
// .cursorrules, .minspec/constitution.md, labels.md) in which a TEMPLATE
// heading occurs twice — the shape `refreshHarnessFiles` → `mergeFile`
// (merge-refresh.ts:986-990) produces on a CRLF-damaged existing file: every
// `##` heading gets appended a second time rather than merged. Measured
// (#2467): a CRLF copy of CLAUDE.md went 418→835 lines (12→24 headings);
// `.minspec/constitution.md` went 4→8. The harness merge keeps a surplus
// duplicate-named section as user content BY DESIGN (merge-refresh.ts:993-1005),
// so a later Refresh leaves a doubled file doubled forever — nothing else in
// the pipeline notices. WARN only (Low severity, #2467).
try {
  const harnessConfig = loadConfig(ROOT);
  const harnessContext = buildContext(ROOT, harnessConfig);
  for (const name of TEMPLATE_NAMES) {
    const outputPath = join(ROOT, TEMPLATE_OUTPUT_PATHS[name]);
    if (!existsSync(outputPath)) continue;
    try {
    const templateHeadings = parseSections(renderTemplate(name, harnessContext))
      .map((s) => s.heading)
      .filter((h) => h !== PREAMBLE_HEADING);
    const existingContent = readFileSync(outputPath, 'utf-8');
    const doubled = detectDoubledTemplateHeadings(existingContent, templateHeadings);
    if (doubled.length > 0) {
      const shown = doubled.slice(0, 5).join(', ');
      const more = doubled.length > 5 ? ` (+${doubled.length - 5} more)` : '';
      warn(
        `doubled-sections ${relative(ROOT, outputPath)}: ${doubled.length} template heading(s) ` +
          `appear twice — ${shown}${more} (#2467; likely a CRLF-damaged Refresh, see SPEC-095). ` +
          `Each doubled section must be reconciled by hand: decide which copy is current and delete the other.`,
      );
    }
    } catch (err) {
      reportUnrunnable('Rule 21', 'the doubled-section check could not run on this file', err, false, outputPath);
    }
  }
} catch (err) {
  reportUnrunnable('Rule 21', 'the harness-file doubled-section check could not run', err, false);
}

// Rule 24 (FATAL, #2684): a known limit admitted in shipped product source or
// template text must cite a tracked issue. The commit-message follow-up gate
// (COMMIT_MSG_HOOK, template-registry.ts) already requires a tracked ref when a
// commit MESSAGE defers work in prose (DR-023/DR-059) — but nothing applied that
// same rule to a limit recorded in a comment or in text this repo SHIPS. Found
// twice in August with no issue anywhere nearby: "Know the limit of the lower
// tiers" (template-registry.ts, the shipped CLAUDE.md template) and "That is a
// known limit of both gates" (template-registry.ts, the shipped pre-commit-hook
// template). A prose-only admission is exactly the leak the deferred-work gate
// already closes on commit messages — just on a different artifact class.
//
// Text match, deliberately approximate (constitution invariant 2: a noisy gate
// beats a silent one). Scoped to \`packages/*/src/\` — shipped product source —
// and never \`tests/\`, so a test documenting a deliberate test-only limitation
// (dr-amendments.test.ts already does this correctly, citing \`#1448\`) is not
// swept in.
//
// "Nearby" is the surrounding PARAGRAPH, not the whole file: the contiguous run
// of lines sharing the matched line's comment leader (\`*\`, \`#\`, \`//\`, or none
// for plain template prose), bounded by a blank(-ish) line or a change of
// leader. A fixed-line-count window would have let an unrelated \`#NNN\` elsewhere
// in the same function silently satisfy the gate — the hook-template instance
// above sits six lines from an \`#1908\` that cites a different claim entirely;
// a paragraph-scoped window still correctly flags it.
const KNOWN_LIMIT_PATTERN = /\bknow(?:n)?\s+(?:the\s+)?limit/i;
const ISSUE_REF_PATTERN = /#\d+/;
const COMMENT_LEADER_PATTERN = /^\s*(\/\*\*|\*\/|\*|\/\/|#)/;

function commentLeader(line: string): string | null {
  const m = line.match(COMMENT_LEADER_PATTERN);
  return m ? m[1] : null;
}

function isKnownLimitParagraphBoundary(line: string, anchorLeader: string | null): boolean {
  const stripped = line.replace(COMMENT_LEADER_PATTERN, '').trim();
  if (stripped === '') return true;
  return anchorLeader !== null && commentLeader(line) !== anchorLeader;
}

try {
  let limitFilesScanned = 0;
  for (const file of safeGlob(join(ROOT, 'packages'), '.ts')) {
    const rel = relative(ROOT, file).split(sep).join('/');
    // Shipped product source only: packages/<pkg>/src/, never tests/, and never a
    // vendored or built tree (node_modules/, dist/) that merely contains a src/ folder.
    if (!/^packages\/[^/]+\/src\//.test(rel)) continue;
    if (rel.split('/').some(seg => seg === 'node_modules' || seg === 'dist')) continue;
    limitFilesScanned++;

    const lines = readFileSync(file, 'utf-8').split('\n');
    lines.forEach((line, i) => {
      if (!KNOWN_LIMIT_PATTERN.test(line)) return;

      const anchorLeader = commentLeader(line);
      let start = i;
      while (start > 0 && !isKnownLimitParagraphBoundary(lines[start - 1], anchorLeader)) start--;
      let end = i;
      while (end < lines.length - 1 && !isKnownLimitParagraphBoundary(lines[end + 1], anchorLeader)) end++;

      const paragraph = lines.slice(start, end + 1).join('\n');
      if (!ISSUE_REF_PATTERN.test(paragraph)) {
        fail(
          file,
          `line ${i + 1}: admits a known limit with no tracked issue nearby — "${line.trim()}". ` +
            'Cite the issue that tracks it (e.g. "(#NNN)") in the same paragraph (#2684).',
        );
      }
    });
  }
  if (limitFilesScanned === 0) {
    warn('Rule 24 scanned 0 files under packages/*/src/; do not read the green as verified.');
  }
} catch (err) {
  warn(
    `known-limit check could not run (${err instanceof Error ? err.message : String(err)}) — ` +
      'Rule 24 validated NOTHING this run; do not read the green as clean.',
  );
}

// Rule 25 (FATAL, #3463): a spec that cites a delegation as authority for an act that
// delegation's `covers` list omits. DLG-001 covers spec approval and engineering-DR
// acceptance only, yet 25 specs said Clarify selections were recorded under it (#3411).
// Specs named in docs/corrections/2026-10-31-dlg-001-clarify-citation.md are exempt BY ID
// (CORRECTED_SPECS): the approval hash binds their text, so it cannot be edited.
try {
  const delegationsPath = join(ROOT, '.minspec', 'delegations.json');
  if (existsSync(delegationsPath)) {
    const delegations = (JSON.parse(readFileSync(delegationsPath, 'utf-8')).delegations ?? []) as Delegation[];
    let citationFilesScanned = 0;
    for (const file of safeGlob(join(ROOT, 'specs'), '.md')) {
      const rel = relative(ROOT, file).split(sep).join('/');
      citationFilesScanned++;
      if (isCorrectedSpec(rel)) continue;
      for (const f of findWrongDelegationCitations(readFileSync(file, 'utf-8'), delegations)) {
        fail(
          file,
          `line ${f.line}: cites ${f.delegation} for "${f.act}", an act its covers list omits (#3463). ` +
            `Say the agent made the selection and ${f.delegation} covers approval only.`,
        );
      }
    }
    if (citationFilesScanned === 0) warn('Rule 25 scanned 0 spec files; do not read the green as verified.');
  }
} catch (err) {
  fail(
    join(ROOT, '.minspec', 'delegations.json'),
    `delegation-citation check could not run (${err instanceof Error ? err.message : String(err)}) — failing closed (#3463).`,
  );
}

// #383: committed .gitignore must cover every MINSPEC_GITIGNORE_ENTRIES line. The runtime
// writer (ensureGitignoreEntries) is extension-version-dependent; a stale VSIX never
// backfilled template-baseline.json, which then leaked untracked. Fails closed on an
// unreadable .gitignore. Only applies where MinSpec is opted in (.minspec/ present).
if (existsSync(join(ROOT, '.minspec'))) {
  const giPath = join(ROOT, '.gitignore');
  try {
    for (const m of missingGitignoreEntries(readFileSync(giPath, 'utf-8'), MINSPEC_GITIGNORE_ENTRIES)) {
      fail(giPath, `missing MinSpec ephemeral-data entry "${m}" (MINSPEC_GITIGNORE_ENTRIES, #383). Add it, or it leaks untracked.`);
    }
  } catch (err) {
    fail(giPath, `gitignore-entries check could not run (${err instanceof Error ? err.message : String(err)}) - failing closed (#383).`);
  }
}

checkCiReviewTemplatesFresh().then(() => {
  if (warnings > 0) {
    console.warn(`\n${warnings} non-fatal warning(s).`);
  }

  if (errors > 0) {
    console.error(`\n${errors} validation error(s). Fix before committing.`);
    process.exit(1);
  } else {
    console.log('Frontmatter validation passed.');
  }
});
