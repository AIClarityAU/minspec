/**
 * The delegated-approval merge lane's judge (SPEC-296, DR-119 - delegated approvals land
 * through a lane of their own; issue #3379).
 *
 * The bot records a spec approval under its own name after an AI reviewer passed the spec
 * (DR-108, the delegated-approval record). The approval pull request then has no merger but
 * the founder. DR-119 decided a lane in this repo merges such a pull request, one at a time,
 * only when every condition of its section 1 holds. This module is the PURE half of that
 * lane: every condition is a named guard in {@link LANE_GUARDS}, judged over facts the caller
 * read and a git byte reader, with no network and no other input. The impure half (reading
 * the API, fetching heads, the queue, the writes) lives in `scripts/alta-self-merge.ts`
 * (SPEC-296 tasks.md section 2, the seam).
 *
 * Also here, equally pure:
 *   - {@link judgeChecks}: DR-119 section 1 item 10 (CI green on the head), plus Clarify
 *     decision D1 (a): a head still unfinished 45 minutes after its commit is `stale`.
 *   - {@link countUndoneLaneApprovals}: the FR-13 tripwire over `main`'s first-parent history.
 *   - {@link verifySquash}: FR-11, the squash landed exactly the two judged paths on the
 *     judged base.
 *   - {@link laneMergeArgs}: FR-10 and FR-12, the only merge call shape the lane makes.
 *   - {@link classifyUpdateResponse}: FR-9, what an `update-branch` reply means.
 *   - {@link readLaneRecordState}: DR-119 section 1 item 1 as a run-level fact.
 *
 * FAILS CLOSED (constitution invariant 2). {@link judgeLane} never throws: a guard that
 * throws, or a fact that is missing, is a refusal with `error: true`, and the caller turns
 * an error into a red run. The only path to `eligible` is every guard in the table passing.
 * A read the lane decides on never swallows its error: "absent" is told apart from
 * "unreadable" by asking git for the tree entry first ({@link readBlob}).
 *
 * WHY A TABLE (design E2). SPEC-296 AC-1 asks for one mutant per condition that removes its
 * guard. With the guards in a table, "remove the guard" is the table without that entry,
 * which a test builds from the shipped table with no source rewrite; the test pinning the
 * table's ids and order catches a guard deleted from the source.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { specHash } from '../../packages/shared/src/canonical';
import { readRecord } from '../../packages/minspec/src/lib/approval-store';
import { failingRequiredChecks, type Gh, type RequiredCheck } from '../alta-self-merge';
import {
  APPROVALS_PREFIX,
  RECORD_KEYS,
  isSafeRelPath,
  parseRawDiff,
  stripLifecycleStrict,
  type GitBytes,
  type PrFacts,
  type RawDiffEntry,
} from './alta-approval-only';
import { ACTOR_FIELDS, DELEGATION_BASIS, checkApprovalActor, frontmatterField, type DelegationWitnesses } from './approval-actor';
import { BOT_ACTOR, parseDelegations } from './autonomy';
import { openClarifyDetail } from './clarify-open';
import { readContentPullRequest } from './content-pr';
import {
  judgeHeadReviewPass,
  resolveReviewer,
  withRepositoryReviewer,
  type ReviewEvidence,
  type ReviewerResolution,
} from './delegated-approval';

export type { GitBytes } from './alta-approval-only';

// ─── constants ──────────────────────────────────────────────────────────────

/** The one repository the lane runs in (DR-119 section 1 item 1). */
export const LANE_REPO = 'AIClarityAU/minspec';
/** Refused by literal name, whatever any other check says (DR-108: never delegated). */
export const NEVER_LANE_REPO_NAME = 'memory-fabric';
/** The lane's own decision record, read from the judged base on every run. */
export const LANE_RECORD_PATH = 'docs/decisions/DR-119.md';
/** The only author the lane takes (DR-119 section 1 item 2; keyed on type, #3212). */
export const LANE_BOT_LOGIN = BOT_ACTOR;
export const LANE_BOT_TYPE = 'Bot';
/** FR-12: the trailer every lane merge writes, so lane merges are identifiable from `main`. */
export const LANE_TRAILER = 'Delegated-Approval-Lane';
/** FR-4: a comment carrying this hands the pull request to the founder. */
export const HANDOFF_MARKER = '<!-- minspec-shepherd-handoff -->';
/** Clarify D1 (a): an unfinished head older than this stops counting as in flight. */
export const IN_FLIGHT_CEILING_MS = 45 * 60 * 1000;
/** FR-13: two or more distinct undone lane approvals trip the lane. */
export const TRIPWIRE_UNDONE_MAX = 2;
/** FR-13: an undo counts only when the undoing commit is this recent. */
export const TRIPWIRE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * FR-9: the `update-branch` refusal messages that mean "the App lacks a permission", so the
 * lane closes the pull request and lets the caller reopen it. Ships EMPTY (design E4): no
 * real refusal text is on record, so every refusal is red until one is seen and its text is
 * added here in a reviewed pull request.
 */
export const UPDATE_REFUSED_ALLOWLIST: readonly string[] = Object.freeze([]);

/** The labels that refuse (FR-4; `needs-human-review` per Clarify D2 (a)). */
const REFUSING_LABELS: readonly string[] = ['ai-review:changes', 'ai-review:blocked', 'needs-human-review'];
const BASE_STATUSES: ReadonlySet<string> = new Set(['new', 'specifying']);
const HEAD_STATUSES: ReadonlySet<string> = new Set(['planning', 'implementing']);
const SHA_RE = /^[0-9a-f]{40}$/;
const REGULAR_FILE = '100644';
/** FR-5: the record path, and through it the spec path. */
const LANE_RECORD_RE = /^\.minspec\/approvals\/(specs\/[^/]+\/SPEC-\d+-[^/]+\/requirements\.md)\.json$/;
const SPEC_ID_RE = /\/(SPEC-\d+)-[^/]+\/requirements\.md$/;
const DELEGATED_RECORD_KEYS: ReadonlySet<string> = new Set([...RECORD_KEYS, ...ACTOR_FIELDS]);

// ─── facts ──────────────────────────────────────────────────────────────────

/** The pull request, as the API reported it. Extends the approval-only judge's facts. */
export interface LanePr extends PrFacts {
  readonly title: string;
  /** `user.type`; `undefined` when the API gave no string (FR-3, #3212). */
  readonly authorType: string | undefined;
  /** Read and carried for messages only: the branch name is never evidence (FR-3). */
  readonly headRef?: string;
}

/** One issue comment on the pull request; only its body is read (the hand-off marker). */
export interface LaneComment {
  readonly body: string;
}

/** What the pull request that last changed the spec says about itself (item 9). */
export interface ContentReview {
  readonly merged: boolean;
  /** The content pull request's head sha; the spec is read there from the git objects. */
  readonly headSha: string;
  /** Re-read from the API by the caller, never taken from the record. */
  readonly evidence: ReviewEvidence;
}

/** A latest check-run on the head, in the API's own shape. */
export interface ApiCheckRun {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly app: { readonly id: number; readonly slug: string } | null;
}

/** A commit status on the head, in the API's own shape; listed newest first. */
export interface ApiStatus {
  readonly context: string;
  readonly state: string;
  readonly creator: { readonly login: string; readonly type: string } | null;
}

/** Everything item 10 and D1 read. Pure facts. */
export interface ChecksFacts {
  readonly required: readonly RequiredCheck[];
  readonly checkRuns: readonly ApiCheckRun[];
  readonly statuses: readonly ApiStatus[];
  /** The head commit's committer date, ISO 8601, read from the object. */
  readonly headCommittedAt: string;
  /** ISO 8601. */
  readonly now: string;
}

export type ChecksVerdict =
  | { readonly state: 'green' }
  | { readonly state: 'pending' | 'stale' | 'failing'; readonly reason: string };

/** The facts only the merge guards read, gathered immediately before the merge call. */
export interface MergeFacts {
  readonly checks: ChecksFacts;
  /** The base tip re-read just now; must equal the judged base (item 11). */
  readonly rereadBaseSha: string;
}

export interface LaneInput {
  readonly repo: string;
  readonly pr: LanePr;
  /** The base tip judged against; the squash lands on exactly this. */
  readonly baseSha: string;
  /** Reads the local object store, which holds the base, the head and the content PR head. */
  readonly git: GitBytes;
  readonly comments: readonly LaneComment[];
  /** The repeat-fix share (0..1) measured on the base; `null` = measured as unknown. */
  readonly repeatFixShare: number | null;
  /** `YYYY-MM-DD`, UTC. */
  readonly today: string;
  /** Who may write a verdict; see {@link laneReviewer}. */
  readonly reviewer: ReviewerResolution;
  /**
   * `specNotApprovable` bound to a tree materialised at `baseSha` (design E3). The judge
   * passes the judged base sha so the binding can assert it judges the right tree.
   */
  readonly specNotApprovable: (baseSha: string, specPath: string, content: string) => string | undefined;
  /** Reads the content pull request's facts from the API. A throw is an error refusal. */
  readonly contentReview: (prNumber: number) => ContentReview;
  /** Present only when judging for a merge (the `merge` phase guards). */
  readonly merge?: MergeFacts;
}

// ─── verdicts and guards ────────────────────────────────────────────────────

export type LaneGuardId =
  | 'repo'
  | 'item-1'
  | 'item-2'
  | 'item-3'
  | 'item-4'
  | 'item-5'
  | 'item-6'
  | 'item-7'
  | 'item-8'
  | 'item-9'
  | 'item-10'
  | 'item-11';

export type LaneVerdict =
  | {
      readonly decision: 'eligible';
      readonly headSha: string;
      readonly baseSha: string;
      readonly recordPath: string;
      readonly specPath: string;
      readonly verdictBy: string;
    }
  | { readonly decision: 'refused'; readonly guard: LaneGuardId | 'judge'; readonly reason: string; readonly error: boolean };

/** A guard's refusal. `error` marks an unreadable fact, which turns the run red. */
export interface GuardRefusal {
  readonly reason: string;
  readonly error?: boolean;
}

export interface LaneGuard {
  readonly id: LaneGuardId;
  /** `screen`: judged when screening a candidate. `merge`: judged again right before the merge. */
  readonly phase: 'screen' | 'merge';
  /** The facts this guard reads; a missing one is an error refusal by this guard. */
  readonly needs: readonly (keyof LaneInput)[];
  readonly check: (input: LaneInput, ctx: LaneContext) => GuardRefusal | undefined;
}

const refuse = (reason: string): GuardRefusal => ({ reason });
const errorOut = (reason: string): GuardRefusal => ({ reason: `error: ${reason}`, error: true });
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ─── git readers (no swallowed errors) ──────────────────────────────────────

const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * The blob at `rev:p` as strict UTF-8, `null` when the tree has no entry there. A missing
 * revision, a git failure, a non-regular file or invalid UTF-8 throws: "absent" is decided
 * by the tree listing, never by a failed read, so an unreadable object is never read as
 * "not there".
 */
export function readBlob(git: GitBytes, rev: string, p: string): string | null {
  if (!isSafeRelPath(p)) throw new Error(`unsafe path ${JSON.stringify(p)}`);
  const listing = git(['ls-tree', '-z', '--full-tree', rev, '--', p]).toString('utf-8');
  const rows = listing.split('\0').filter(Boolean);
  const exact = rows.filter((r) => r.slice(r.indexOf('\t') + 1) === p);
  if (exact.length === 0) return null;
  const m = exact[0].match(/^(\d{6}) (\w+) ([0-9a-f]{40})\t/);
  if (!m) throw new Error(`${rev}:${p}: unrecognised tree entry`);
  if (m[1] !== REGULAR_FILE || m[2] !== 'blob') throw new Error(`${rev}:${p}: not a regular file (${m[1]} ${m[2]})`);
  return utf8.decode(git(['cat-file', 'blob', m[3]]));
}

const gitText = (git: GitBytes, args: readonly string[]): string => git(args).toString('utf-8');

// ─── the per-judgement context (lazy, memoised derivations) ─────────────────

/**
 * Derived facts several guards read. Each is computed on first use and memoised, so a
 * guard never depends on an EARLIER guard having run: the table with any entry removed
 * still judges every remaining guard on its own reads.
 */
export interface LaneContext {
  readonly mergeBase: () => string;
  readonly entries: () => readonly RawDiffEntry[];
  /** The one record in the diff, and the spec it names. Throws when there is no single one. */
  readonly paths: () => { readonly recordPath: string; readonly specPath: string };
  readonly baseSpec: () => string | null;
  readonly headSpec: () => string | null;
  readonly recordRaw: () => string;
  readonly record: () => Record<string, unknown>;
  readonly contentPr: () => number | undefined;
}

function once<T>(f: () => T): () => T {
  let done = false;
  let value: T;
  return () => {
    if (!done) {
      value = f();
      done = true;
    }
    return value;
  };
}

function makeContext(input: LaneInput): LaneContext {
  const mergeBase = once(() => {
    const mb = gitText(input.git, ['merge-base', input.baseSha, input.pr.headSha]).trim();
    if (!SHA_RE.test(mb)) throw new Error('merge base is unreadable');
    return mb;
  });
  const entries = once(() =>
    parseRawDiff(
      gitText(input.git, [
        'diff',
        '--raw',
        '--no-abbrev',
        '-z',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        mergeBase(),
        input.pr.headSha,
      ]),
    ),
  );
  const paths = once(() => {
    const records = entries().filter((e) => e.path.startsWith(APPROVALS_PREFIX));
    if (records.length !== 1) throw new Error(`the diff holds ${records.length} approval records, not one`);
    const m = records[0].path.match(LANE_RECORD_RE);
    if (!m) throw new Error(`${records[0].path} is not a spec requirements approval record`);
    return { recordPath: records[0].path, specPath: m[1] };
  });
  const baseSpec = once(() => readBlob(input.git, input.baseSha, paths().specPath));
  const headSpec = once(() => readBlob(input.git, input.pr.headSha, paths().specPath));
  const recordRaw = once(() => {
    const raw = readBlob(input.git, input.pr.headSha, paths().recordPath);
    if (raw === null) throw new Error(`${paths().recordPath} is not on the head`);
    return raw;
  });
  const record = once(() => {
    const parsed: unknown = JSON.parse(recordRaw());
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('the record is not a JSON object');
    return parsed as Record<string, unknown>;
  });
  const contentPr = once(() =>
    readContentPullRequest('', input.baseSha, paths().specPath, (args) => gitText(input.git, args)),
  );
  return { mergeBase, entries, paths, baseSpec, headSpec, recordRaw, record, contentPr };
}

// ─── the guards ─────────────────────────────────────────────────────────────

function guardRepo(input: LaneInput): GuardRefusal | undefined {
  const name = input.repo.split('/').pop() ?? '';
  if (name.toLowerCase() === NEVER_LANE_REPO_NAME) return refuse(`${input.repo} is never delegated; its approvals stay the founder's`);
  if (input.repo !== LANE_REPO) return refuse(`the lane runs only in ${LANE_REPO}, not ${input.repo}`);
  return undefined;
}

/** DR-119 section 1 item 1, as a run-level fact. Never throws. */
export type LaneRecordState =
  | { readonly lane: 'on' }
  | { readonly lane: 'off'; readonly reason: string }
  | { readonly lane: 'error'; readonly reason: string };

export function readLaneRecordState(git: GitBytes, baseSha: string): LaneRecordState {
  try {
    if (!SHA_RE.test(baseSha)) return { lane: 'error', reason: 'the base sha is unreadable' };
    const text = readBlob(git, baseSha, LANE_RECORD_PATH);
    if (text === null) return { lane: 'error', reason: `${LANE_RECORD_PATH} is not on the base ${baseSha}` };
    const status = frontmatterField(text, 'status');
    if (status === undefined) return { lane: 'error', reason: `${LANE_RECORD_PATH} has no readable status: on the base` };
    if (status !== 'accepted') return { lane: 'off', reason: `${LANE_RECORD_PATH} is ${status}, not accepted; the lane merges nothing` };
    return { lane: 'on' };
  } catch (e) {
    return { lane: 'error', reason: `${LANE_RECORD_PATH} could not be read: ${message(e)}` };
  }
}

function guardItem1(input: LaneInput): GuardRefusal | undefined {
  const s = readLaneRecordState(input.git, input.baseSha);
  if (s.lane === 'on') return undefined;
  return s.lane === 'off' ? refuse(s.reason) : errorOut(s.reason);
}

function guardItem2(input: LaneInput, ctx: LaneContext): GuardRefusal | undefined {
  const pr = input.pr;
  if (pr.authorType !== LANE_BOT_TYPE) return refuse(`author type is ${String(pr.authorType)}, not ${LANE_BOT_TYPE}`);
  if (pr.authorLogin !== LANE_BOT_LOGIN) return refuse(`author ${pr.authorLogin} is not ${LANE_BOT_LOGIN}`);
  if (pr.state !== 'open') return refuse(`PR is ${pr.state}, not open`);
  if (pr.draft) return refuse('PR is a draft');
  if (pr.merged) return refuse('PR is already merged');
  if (!pr.defaultBranch || pr.baseRef !== pr.defaultBranch) return refuse(`PR targets ${pr.baseRef}, not the default branch`);
  if (pr.baseRepo !== input.repo) return refuse(`PR base repository ${pr.baseRepo} is not ${input.repo}`);
  if (!pr.headRepo || pr.headRepo !== pr.baseRepo) return refuse('PR head is not in this repository');
  if (!SHA_RE.test(pr.headSha)) return errorOut('PR head sha is unreadable');
  if (!SHA_RE.test(input.baseSha)) return errorOut('base sha is unreadable');
  if (pr.commits.length === 0 || pr.commits.length !== pr.commitCount) {
    return refuse(`commit listing is incomplete (${pr.commits.length} of ${pr.commitCount})`);
  }
  for (const c of pr.commits) {
    if (c.parentCount > 1) continue;
    if (c.authorLogin !== LANE_BOT_LOGIN) return refuse(`commit ${c.sha.slice(0, 12)} is not attributed to ${LANE_BOT_LOGIN}`);
  }
  // A merge commit is exempt from attribution only because it brings in base content, so
  // its own change (M^1..M) may not touch a file the pull request changes.
  const changed = new Set(ctx.entries().map((e) => e.path));
  for (const c of pr.commits) {
    if (c.parentCount < 2) continue;
    if (!SHA_RE.test(c.sha)) return errorOut('merge commit sha is unreadable');
    const touched = gitText(input.git, ['diff', '--name-only', '-z', '--no-renames', `${c.sha}^1`, c.sha]).split('\0').filter(Boolean);
    const overlap = touched.find((p) => changed.has(p));
    if (overlap) return refuse(`merge commit ${c.sha.slice(0, 12)} changes ${overlap}, a file this PR changes`);
  }
  return undefined;
}

function guardItem3(input: LaneInput): GuardRefusal | undefined {
  const labels = input.pr.labels.map((l) => l.toLowerCase());
  const hold = labels.find((l) => l.startsWith('hold:'));
  if (hold) return refuse(`PR carries ${hold}`);
  const refusing = REFUSING_LABELS.find((l) => labels.includes(l));
  if (refusing) return refuse(`PR carries ${refusing}`);
  if (!labels.includes('ai-review:pass')) return refuse('PR has no ai-review:pass');
  if (input.comments.some((c) => typeof c.body !== 'string' || c.body.includes(HANDOFF_MARKER))) {
    return refuse('a comment hands this PR to the founder');
  }
  return undefined;
}

function guardItem4(_input: LaneInput, ctx: LaneContext): GuardRefusal | undefined {
  const entries = ctx.entries();
  if (entries.length !== 2) return refuse(`the diff from the merge base has ${entries.length} entries, not the record and its spec`);
  for (const e of entries) {
    if (!isSafeRelPath(e.path)) return refuse(`unsafe path ${JSON.stringify(e.path)}`);
    if (e.newMode !== REGULAR_FILE || (e.status !== 'A' && e.oldMode !== REGULAR_FILE)) {
      return refuse(`${e.path}: not a regular file change (${e.oldMode} -> ${e.newMode})`);
    }
  }
  const record = entries.find((e) => e.path.startsWith(APPROVALS_PREFIX));
  if (!record) return refuse('the diff carries no approval record');
  const m = record.path.match(LANE_RECORD_RE);
  if (!m) return refuse(`${record.path} is not a spec requirements approval record`);
  if (record.status !== 'A' && record.status !== 'M') return refuse(`${record.path}: change type ${record.status} is not add or modify`);
  const spec = entries.find((e) => e !== record);
  if (!spec || spec.path !== m[1]) return refuse(`the record names ${m[1]}, but the other entry is ${String(spec?.path)}`);
  if (spec.status !== 'M') return refuse(`${spec.path}: change type ${spec.status}; an approval only modifies an existing spec`);
  return undefined;
}

function guardItem5(_input: LaneInput, ctx: LaneContext): GuardRefusal | undefined {
  const { specPath } = ctx.paths();
  const base = ctx.baseSpec();
  if (base === null) return refuse(`${specPath} is not on the base tip`);
  const head = ctx.headSpec();
  if (head === null) return errorOut(`${specPath} is not on the head`);
  if (stripLifecycleStrict(base) !== stripLifecycleStrict(head)) {
    return refuse(`${specPath}: the head differs from the base tip in more than the frontmatter status/phases`);
  }
  const baseStatus = frontmatterField(base, 'status');
  if (baseStatus === undefined || !BASE_STATUSES.has(baseStatus)) return refuse(`base status is ${String(baseStatus)}, not new or specifying`);
  const headStatus = frontmatterField(head, 'status');
  if (headStatus === undefined || !HEAD_STATUSES.has(headStatus)) return refuse(`head status is ${String(headStatus)}, not planning or implementing`);
  return undefined;
}

function guardItem6(_input: LaneInput, ctx: LaneContext): GuardRefusal | undefined {
  const { specPath } = ctx.paths();
  const hash = ctx.record().specHash;
  if (typeof hash !== 'string') return refuse('the record has no specHash');
  const base = ctx.baseSpec();
  if (base === null) return refuse(`${specPath} is not on the base tip`);
  if (hash !== specHash(base)) return refuse(`the record's specHash is not specHash() of ${specPath} on the base tip`);
  const head = ctx.headSpec();
  if (head === null) return errorOut(`${specPath} is not on the head`);
  if (hash !== specHash(head)) return refuse(`the record's specHash is not specHash() of ${specPath} on the head`);
  return undefined;
}

/** The record through the repo's own sidecar reader, as `judgeApprovalOnly` reads one. */
function readRecordStrict(raw: string, specPath: string): ReturnType<typeof readRecord> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-record-'));
  try {
    const p = path.join(tmp, ...APPROVALS_PREFIX.split('/').filter(Boolean), ...specPath.split('/')) + '.json';
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, raw, 'utf-8');
    return readRecord(tmp, specPath);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * The object-only part of item 7 (known keys, field values, the reader accepts it), for the
 * queue's zero-call object screen. Returns the problem, or undefined.
 */
export function recordShapeProblem(raw: string, specPath: string, specContent: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return `the record is not valid JSON (${message(e)})`;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'the record is not a JSON object';
  const rec = parsed as Record<string, unknown>;
  const extra = Object.keys(rec).filter((k) => !DELEGATED_RECORD_KEYS.has(k));
  if (extra.length > 0) return `the record carries unknown key(s) ${extra.join(', ')}`;
  const read = readRecordStrict(raw, specPath);
  if (!read) return 'the record is malformed (rejected by readRecord)';
  if (read.specPath !== specPath) return `the record names specPath ${JSON.stringify(read.specPath)}, not ${specPath}`;
  if (read.migrated !== false) return 'the record is a migrated backfill';
  if (rec.approvedBy !== LANE_BOT_LOGIN) return `approvedBy is ${JSON.stringify(rec.approvedBy)}, not ${LANE_BOT_LOGIN}`;
  if (rec.actor !== LANE_BOT_LOGIN) return `actor is ${JSON.stringify(rec.actor)}, not ${LANE_BOT_LOGIN}`;
  if (typeof rec.basis !== 'string' || !DELEGATION_BASIS.test(rec.basis)) return `basis is ${JSON.stringify(rec.basis)}, not delegation:<id>`;
  if (rec.act !== 'spec-approval') return `act is ${JSON.stringify(rec.act)}, not spec-approval`;
  const tier = frontmatterField(specContent, 'tier');
  if (tier === undefined) return `${specPath} declares no tier`;
  if (rec.tier !== tier) return `the record says tier ${JSON.stringify(rec.tier)}, but ${specPath} declares ${tier}`;
  return undefined;
}

function guardItem7(input: LaneInput, ctx: LaneContext): GuardRefusal | undefined {
  const { specPath } = ctx.paths();
  const base = ctx.baseSpec();
  if (base === null) return refuse(`${specPath} is not on the base tip`);
  const shape = recordShapeProblem(ctx.recordRaw(), specPath, base);
  if (shape) return refuse(shape);

  // Witnesses from the judged BASE only, never the head (approval-actor.ts DelegationWitnesses).
  const delegationsText = readBlob(input.git, input.baseSha, '.minspec/delegations.json');
  const witnesses: DelegationWitnesses = {
    repo: input.repo,
    delegations: delegationsText === null ? undefined : parseDelegations(delegationsText),
    decisionStatus: (id) => {
      if (!/^DR-\d+$/.test(id)) return undefined;
      const t = readBlob(input.git, input.baseSha, `docs/decisions/${id}.md`);
      return t === null ? undefined : frontmatterField(t, 'status');
    },
    repeatFixShare: input.repeatFixShare ?? undefined,
    today: input.today,
    contentPullRequest: (rel) =>
      rel === specPath ? ctx.contentPr() : readContentPullRequest('', input.baseSha, rel, (args) => gitText(input.git, args)),
  };
  const judged = checkApprovalActor(ctx.record(), { path: specPath, content: base }, witnesses);
  const f = judged.failures[0];
  if (f) {
    const text = `${f.check}: ${f.detail}`;
    return f.check === 'witness-missing' ? errorOut(text) : refuse(text);
  }
  if (judged.cls?.kind !== 'delegated') return refuse(`the record classifies as ${String(judged.cls?.kind)}, not delegated`);
  return undefined;
}

function guardItem8(input: LaneInput, ctx: LaneContext): GuardRefusal | undefined {
  const { specPath } = ctx.paths();
  const base = ctx.baseSpec();
  if (base === null) return refuse(`${specPath} is not on the base tip`);
  const clarify = openClarifyDetail(base);
  if (clarify) return refuse(clarify);
  const notApprovable = input.specNotApprovable(input.baseSha, specPath, base);
  if (notApprovable) return refuse(notApprovable);
  return undefined;
}

function guardItem9(input: LaneInput, ctx: LaneContext): GuardRefusal | undefined {
  const { specPath } = ctx.paths();
  const rec = ctx.record();
  const contentPr = ctx.contentPr();
  if (contentPr === undefined) return errorOut(`the pull request that last changed ${specPath} could not be determined from git`);
  const review = input.contentReview(contentPr);
  if (review.evidence.pull.number !== contentPr) {
    return errorOut(`the evidence read is for #${review.evidence.pull.number}, not the content pull request #${contentPr}`);
  }
  if (!review.merged || !review.evidence.pull.merged) return refuse(`the content pull request #${contentPr} is not merged`);
  if (!SHA_RE.test(review.headSha) || review.evidence.pull.headSha !== review.headSha) {
    return errorOut(`the content pull request #${contentPr} head sha is unreadable or inconsistent`);
  }
  const pass = judgeHeadReviewPass(review.evidence, input.reviewer);
  if (!pass.ok) return refuse(`the verdict on #${contentPr} does not hold: ${pass.reason}: ${pass.detail}`);
  if (pass.url !== rec.verdictBy) return refuse(`the passing verdict is ${pass.url}, but the record cites ${String(rec.verdictBy)}`);
  const atHead = readBlob(input.git, review.headSha, specPath);
  if (atHead === null) return refuse(`${specPath} is not on the content pull request's head ${review.headSha}`);
  if (specHash(atHead) !== rec.specHash) return refuse(`specHash() of ${specPath} at #${contentPr}'s head is not the record's`);
  return undefined;
}

function guardItem10(input: LaneInput): GuardRefusal | undefined {
  const v = judgeChecks((input.merge as MergeFacts).checks);
  return v.state === 'green' ? undefined : refuse(`checks ${v.state}: ${v.reason}`);
}

function guardItem11(input: LaneInput, ctx: LaneContext): GuardRefusal | undefined {
  const merge = input.merge as MergeFacts;
  if (merge.rereadBaseSha !== input.baseSha) {
    return refuse(`the base moved since the judgement (${input.baseSha} -> ${merge.rereadBaseSha})`);
  }
  const args = laneMergeArgs({
    repo: input.repo,
    pr: input.pr.number,
    title: input.pr.title,
    headSha: input.pr.headSha,
    recordPath: ctx.paths().recordPath,
  });
  if (args.filter((a) => a.startsWith('sha=')).join() !== `sha=${input.pr.headSha}`) {
    return errorOut('the merge arguments do not pin the judged head');
  }
  return undefined;
}

/**
 * Every condition of DR-119 section 1, in order. Pinned by test: ids, order and phases.
 * Cheapest reads first; the run-level `repo` and item 1 open the table.
 */
export const LANE_GUARDS: readonly LaneGuard[] = Object.freeze([
  { id: 'repo', phase: 'screen', needs: ['repo'], check: guardRepo },
  { id: 'item-1', phase: 'screen', needs: ['git', 'baseSha'], check: guardItem1 },
  { id: 'item-2', phase: 'screen', needs: ['repo', 'pr', 'git', 'baseSha'], check: guardItem2 },
  { id: 'item-3', phase: 'screen', needs: ['pr', 'comments'], check: guardItem3 },
  { id: 'item-4', phase: 'screen', needs: ['pr', 'git', 'baseSha'], check: guardItem4 },
  { id: 'item-5', phase: 'screen', needs: ['pr', 'git', 'baseSha'], check: guardItem5 },
  { id: 'item-6', phase: 'screen', needs: ['pr', 'git', 'baseSha'], check: guardItem6 },
  { id: 'item-7', phase: 'screen', needs: ['repo', 'pr', 'git', 'baseSha', 'repeatFixShare', 'today'], check: guardItem7 },
  { id: 'item-8', phase: 'screen', needs: ['pr', 'git', 'baseSha', 'specNotApprovable'], check: guardItem8 },
  { id: 'item-9', phase: 'screen', needs: ['pr', 'git', 'baseSha', 'reviewer', 'contentReview'], check: guardItem9 },
  { id: 'item-10', phase: 'merge', needs: ['merge'], check: guardItem10 },
  { id: 'item-11', phase: 'merge', needs: ['repo', 'pr', 'baseSha', 'merge'], check: guardItem11 },
] satisfies LaneGuard[]);

/** The guards a candidate is screened with (no merge facts read yet). */
export const SCREEN_GUARDS: readonly LaneGuard[] = Object.freeze(LANE_GUARDS.filter((g) => g.phase === 'screen'));

/**
 * Judge one pull request against `guards` (default: every guard). Never throws: a guard that
 * throws, or a fact a guard needs that is missing, is a refusal with `error: true`.
 */
export function judgeLane(input: LaneInput, guards: readonly LaneGuard[] = LANE_GUARDS): LaneVerdict {
  try {
    if (!input || typeof input !== 'object') throw new Error('no input');
    const ctx = makeContext(input);
    for (const g of guards) {
      const missing = g.needs.filter((k) => input[k] === undefined);
      if (missing.length > 0) {
        return { decision: 'refused', guard: g.id, reason: `error: missing fact(s) ${missing.join(', ')}`, error: true };
      }
      let r: GuardRefusal | undefined;
      try {
        r = g.check(input, ctx);
      } catch (e) {
        return { decision: 'refused', guard: g.id, reason: `error: ${message(e)}`, error: true };
      }
      if (r !== undefined) return { decision: 'refused', guard: g.id, reason: r.reason, error: r.error === true };
    }
    const { recordPath, specPath } = ctx.paths();
    const verdictBy = ctx.record().verdictBy;
    if (typeof verdictBy !== 'string') throw new Error('the record has no verdictBy');
    return { decision: 'eligible', headSha: input.pr.headSha, baseSha: input.baseSha, recordPath, specPath, verdictBy };
  } catch (e) {
    return { decision: 'refused', guard: 'judge', reason: `error: ${message(e)}`, error: true };
  }
}

/**
 * The reviewer identity the lane trusts: this repository's (`REPOSITORY_REVIEWER_ENV`), with
 * any reviewer variable the environment sets winning outright, as the drain's entry points
 * resolve it since #4175. The workflow exports neither variable (design measured fact 5).
 */
export function laneReviewer(env: Readonly<Record<string, string | undefined>>): ReviewerResolution {
  return resolveReviewer(withRepositoryReviewer(env));
}

// ─── item 10 and D1 ─────────────────────────────────────────────────────────

const RUN_OK: ReadonlySet<string> = new Set(['success', 'skipped', 'neutral']);

/**
 * DR-119 section 1 item 10 and Clarify D1 (a). The required set uses
 * `failingRequiredChecks`' rule, unchanged and reused. Every other latest check-run must
 * have finished success, skipped or neutral, and every latest commit status be `success`.
 * Unfinished (or a required check absent) is `pending`; `pending` on a head committed more
 * than 45 minutes ago is `stale`. Zero checks is `failing`. Throws on malformed facts.
 */
export function judgeChecks(facts: ChecksFacts): ChecksVerdict {
  const now = Date.parse(facts.now);
  const headAt = Date.parse(facts.headCommittedAt);
  if (Number.isNaN(now) || Number.isNaN(headAt)) throw new Error('the head commit time or now is unreadable');
  if (facts.required.length === 0) throw new Error('no required checks given; cannot prove the head is green');
  if (facts.checkRuns.length === 0 && facts.statuses.length === 0) return { state: 'failing', reason: 'no checks on the head' };

  // The reused rule reads through a `gh` runner; hand it these facts in the API's page shape.
  const factsGh: Gh = (args) => {
    const route = args[args.length - 1] ?? '';
    if (/\/check-runs\?/.test(route)) return JSON.stringify([{ check_runs: facts.checkRuns }]);
    if (/\/statuses\?/.test(route)) return JSON.stringify([facts.statuses]);
    throw new Error(`judgeChecks: unexpected read ${route}`);
  };
  const failingRequired = failingRequiredChecks(factsGh, 'lane/checks', '0'.repeat(40), facts.required);

  const pending: string[] = [];
  const failing: string[] = [];
  for (const context of failingRequired) {
    const req = facts.required.find((r) => r.context === context) as RequiredCheck;
    const named = facts.checkRuns.filter((r) => r.name === context);
    const fromApp = named
      .filter((r) => req.integrationId === undefined || r.app?.id === req.integrationId)
      .sort((a, b) => b.id - a.id);
    const status = facts.statuses.find((s) => s.context === context);
    const newest = fromApp[0];
    if (newest !== undefined && newest.status !== 'completed') pending.push(`${context} (required) not finished`);
    else if (newest === undefined && status?.state === 'pending') pending.push(`${context} (required) pending`);
    else if (newest === undefined && status === undefined) {
      if (named.length > 0) failing.push(`${context} (required) only from the wrong App`);
      else pending.push(`${context} (required) absent`);
    } else failing.push(`${context} (required) ${String(newest?.conclusion ?? status?.state)}`);
  }

  // Every other latest check-run, by name and App (newest id wins).
  const latest = new Map<string, ApiCheckRun>();
  for (const r of facts.checkRuns) {
    const key = `${r.name}\0${String(r.app?.id)}`;
    const seen = latest.get(key);
    if (seen === undefined || r.id > seen.id) latest.set(key, r);
  }
  for (const r of latest.values()) {
    if (r.status !== 'completed') pending.push(`${r.name} ${r.status}`);
    else if (r.conclusion === null || !RUN_OK.has(r.conclusion)) failing.push(`${r.name} ${String(r.conclusion)}`);
  }
  // Every latest commit status (the listing is newest first).
  const seenContexts = new Set<string>();
  for (const s of facts.statuses) {
    if (seenContexts.has(s.context)) continue;
    seenContexts.add(s.context);
    if (s.state === 'pending') pending.push(`${s.context} pending`);
    else if (s.state !== 'success') failing.push(`${s.context} ${s.state}`);
  }

  if (failing.length > 0) return { state: 'failing', reason: [...new Set(failing)].join(', ') };
  if (pending.length > 0) {
    const reason = [...new Set(pending)].join(', ');
    if (now - headAt > IN_FLIGHT_CEILING_MS) return { state: 'stale', reason: `checks unfinished after 45 minutes: ${reason}` };
    return { state: 'pending', reason };
  }
  return { state: 'green' };
}

// ─── item 11 and FR-12: the merge call ──────────────────────────────────────

export interface MergeArgsInput {
  readonly repo: string;
  readonly pr: number;
  readonly title: string;
  readonly headSha: string;
  readonly recordPath: string;
}

/**
 * The lane's only merge call: squash, pinned with `sha=<judged head>`, the title carrying
 * `(#n)`, the message ending in the FR-12 trailer. Never `--admin`, never auto-merge.
 */
export function laneMergeArgs(p: MergeArgsInput): string[] {
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(p.repo)) throw new Error('repo has an unexpected shape');
  if (!Number.isInteger(p.pr) || p.pr <= 0) throw new Error('pull request number is not a positive integer');
  if (!SHA_RE.test(p.headSha)) throw new Error('head sha is not 40-hex');
  if (typeof p.title !== 'string' || p.title.trim() === '' || /[\r\n]/.test(p.title)) throw new Error('title is empty or multi-line');
  const body = [
    `Lands the delegated approval record ${p.recordPath}, judged by scripts/lib/delegated-approval-lane.ts (DR-119, SPEC-296).`,
    '',
    `${LANE_TRAILER}: ${p.headSha}`,
  ].join('\n');
  return [
    'api',
    '-X',
    'PUT',
    `repos/${p.repo}/pulls/${p.pr}/merge`,
    '-f',
    `sha=${p.headSha}`,
    '-f',
    'merge_method=squash',
    '-f',
    `commit_title=${p.title} (#${p.pr})`,
    '-f',
    `commit_message=${body}`,
  ];
}

// ─── FR-11: the squash landed what was judged ───────────────────────────────

export type SquashCheck = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** The squash commit's first parent is the judged base, and its change is exactly `paths`. Never throws. */
export function verifySquash(
  git: GitBytes,
  p: { readonly squashSha: string; readonly judgedBase: string; readonly paths: readonly string[] },
): SquashCheck {
  try {
    if (!SHA_RE.test(p.squashSha)) return { ok: false, reason: 'the merge response named no squash sha' };
    const line = gitText(git, ['rev-list', '--parents', '-n', '1', p.squashSha]).trim().split(' ');
    if (line[0] !== p.squashSha) return { ok: false, reason: `the squash ${p.squashSha} is not readable` };
    if (line[1] !== p.judgedBase) {
      return { ok: false, reason: `the squash ${p.squashSha} has first parent ${String(line[1])}, not the judged base ${p.judgedBase}` };
    }
    const changed = gitText(git, ['diff', '--name-only', '-z', '--no-renames', `${p.squashSha}^1`, p.squashSha])
      .split('\0')
      .filter(Boolean)
      .sort();
    const want = [...p.paths].sort();
    if (changed.length !== want.length || changed.some((c, i) => c !== want[i])) {
      return { ok: false, reason: `the squash ${p.squashSha} changes ${changed.join(', ')}, not exactly ${want.join(', ')}` };
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `the squash ${p.squashSha} could not be read: ${message(e)}` };
  }
}

// ─── FR-9: what an update-branch reply means ────────────────────────────────

export type UpdateClass =
  | 'accepted'
  | 'refused-permission'
  | 'conflict'
  | 'unauthorised'
  | 'server-error'
  | 'rate-limited'
  | 'unrecognised';

export interface UpdateResponse {
  readonly status: number;
  /** The response body's `message`, or the raw body. */
  readonly message: string;
}

/**
 * Classify an `update-branch` response by what it actually says (never predicted from a file
 * list). `red` is true for every class but `accepted`, `refused-permission` and `conflict`.
 * `allowlist` defaults to the shipped (empty) list; tests pass a synthetic one.
 */
export function classifyUpdateResponse(
  r: UpdateResponse,
  allowlist: readonly string[] = UPDATE_REFUSED_ALLOWLIST,
): { readonly kind: UpdateClass; readonly red: boolean; readonly reason: string } {
  const out = (kind: UpdateClass) => ({
    kind,
    red: !(kind === 'accepted' || kind === 'refused-permission' || kind === 'conflict'),
    reason: `update-branch ${r.status}: ${r.message}`,
  });
  const msg = typeof r.message === 'string' ? r.message : '';
  if (!Number.isInteger(r.status)) return out('unrecognised');
  if (r.status >= 200 && r.status < 300) return out('accepted');
  if (r.status === 401) return out('unauthorised');
  if (r.status >= 500) return out('server-error');
  if ((r.status === 403 || r.status === 429) && /rate limit/i.test(msg)) return out('rate-limited');
  if ((r.status === 409 || r.status === 422) && /merge conflict/i.test(msg)) return out('conflict');
  if ((r.status === 403 || r.status === 422) && allowlist.some((a) => a !== '' && msg.includes(a))) return out('refused-permission');
  return out('unrecognised');
}

// ─── FR-13: the tripwire count ──────────────────────────────────────────────

export interface UndoneApproval {
  /** The lane merge on `main`. */
  readonly merge: string;
  /** The first-parent commit that undid it. */
  readonly by: string;
  readonly specId: string;
}

export type TripwireCount =
  | { readonly ok: true; readonly count: number; readonly tripped: boolean; readonly undone: readonly UndoneApproval[] }
  | { readonly ok: false; readonly reason: string };

interface FirstParentCommit {
  readonly sha: string;
  readonly parents: readonly string[];
  readonly time: number;
  readonly subject: string;
  readonly message: string;
  readonly paths: readonly string[];
}

const REC_SEP = '\x1e';
const FIELD_SEP = '\x1f';

function readFirstParentHistory(git: GitBytes, baseSha: string): FirstParentCommit[] {
  const out = gitText(git, [
    '-c',
    'core.quotePath=false',
    'log',
    '--first-parent',
    '--diff-merges=first-parent',
    '--no-renames',
    '--name-only',
    `--format=${REC_SEP}%H${FIELD_SEP}%P${FIELD_SEP}%ct${FIELD_SEP}%s${FIELD_SEP}%B${FIELD_SEP}`,
    baseSha,
  ]);
  const commits: FirstParentCommit[] = [];
  for (const chunk of out.split(REC_SEP)) {
    if (chunk.trim() === '') continue;
    const f = chunk.split(FIELD_SEP);
    if (f.length !== 6) throw new Error('history: a commit record has an unexpected shape');
    const [sha, parents, ct, subject, body, names] = f;
    if (!SHA_RE.test(sha)) throw new Error(`history: unreadable sha ${JSON.stringify(sha)}`);
    const time = Number(ct);
    if (!Number.isInteger(time)) throw new Error(`history: unreadable commit time on ${sha}`);
    commits.push({
      sha,
      parents: parents.split(' ').filter(Boolean),
      time,
      subject,
      message: body,
      paths: names.split('\n').map((s) => s.trim()).filter(Boolean),
    });
  }
  return commits;
}

/** Is a valid approval for `specId` anywhere under `.minspec/approvals/` at `rev`? */
function hasValidApproval(git: GitBytes, rev: string, specId: string): boolean {
  const listed = gitText(git, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', rev, '--', `${APPROVALS_PREFIX}specs/`])
    .split('\0')
    .filter(Boolean);
  for (const recordPath of listed) {
    const m = recordPath.match(LANE_RECORD_RE);
    if (!m || m[1].match(SPEC_ID_RE)?.[1] !== specId) continue;
    const raw = readBlob(git, rev, recordPath);
    if (raw === null) continue;
    // `readRecord` returns undefined for a record that does not parse or has the wrong
    // shape: that is a FACT (not a valid approval), not an unreadable witness.
    const rec = readRecordStrict(raw, m[1]);
    if (!rec || rec.specPath !== m[1]) continue;
    const spec = readBlob(git, rev, m[1]);
    if (spec === null || specHash(spec) !== rec.specHash) continue;
    const status = frontmatterField(spec, 'status');
    if (status === undefined || BASE_STATUSES.has(status)) continue;
    return true;
  }
  return false;
}

/**
 * FR-13 over `main`'s first-parent history from `baseSha`. A lane merge is a first-parent
 * commit carrying the {@link LANE_TRAILER}. A later first-parent commit dated within the
 * 30-day window is a candidate undo when it reverts that merge or touches its record path;
 * it counts when, at that commit, no valid approval for the same spec id exists anywhere
 * under `.minspec/approvals/`. Each lane merge counts once. Never throws: a shallow or
 * unreadable history is `ok: false`, which the caller turns red.
 */
export function countUndoneLaneApprovals(git: GitBytes, baseSha: string, now: Date): TripwireCount {
  try {
    if (!SHA_RE.test(baseSha)) return { ok: false, reason: 'the base sha is unreadable' };
    const nowMs = now.getTime();
    if (Number.isNaN(nowMs)) return { ok: false, reason: 'now is unreadable' };
    if (gitText(git, ['rev-parse', '--is-shallow-repository']).trim() !== 'false') {
      return { ok: false, reason: 'the clone is shallow, so lane merges and their undos are invisible' };
    }
    const history = readFirstParentHistory(git, baseSha); // newest first
    const trailer = new RegExp(`^${LANE_TRAILER}: ([0-9a-f]{40})[ \\t]*$`, 'm');
    const windowStart = nowMs - TRIPWIRE_WINDOW_MS;
    const undone: UndoneApproval[] = [];
    history.forEach((lane, laneIdx) => {
      if (!trailer.test(lane.message)) return;
      const records = lane.paths.filter((p) => p.startsWith(APPROVALS_PREFIX));
      if (records.length !== 1) throw new Error(`lane merge ${lane.sha} changes ${records.length} approval records, not one`);
      const m = records[0].match(LANE_RECORD_RE);
      const specId = m?.[1].match(SPEC_ID_RE)?.[1];
      if (!m || !specId) throw new Error(`lane merge ${lane.sha} carries ${records[0]}, not a spec approval record`);
      const recordPath = records[0];
      for (let i = laneIdx - 1; i >= 0; i--) {
        const w = history[i];
        if (w.time * 1000 < windowStart) continue;
        const reverts = w.message.includes(`This reverts commit ${lane.sha}`) || w.subject === `Revert "${lane.subject}"`;
        if (!reverts && !w.paths.includes(recordPath)) continue;
        if (hasValidApproval(git, w.sha, specId)) continue;
        undone.push({ merge: lane.sha, by: w.sha, specId });
        return; // one approval counts once
      }
    });
    return { ok: true, count: undone.length, tripped: undone.length >= TRIPWIRE_UNDONE_MAX, undone };
  } catch (e) {
    return { ok: false, reason: `the history could not be read: ${message(e)}` };
  }
}
