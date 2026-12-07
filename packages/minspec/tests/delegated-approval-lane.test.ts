/**
 * T0 - the delegated-approval lane's pure judge (SPEC-296 tasks.md section 1, the pure
 * judge; DR-119 section 1 items 1 to 11; issue #3379).
 *
 * Every fixture is a real git repository (helpers/lane-fixture.ts) and plain facts; no test
 * reads live GitHub. Each failure fixture asserts the ONE guard that refuses it, and its
 * mutant (the shipped table without that guard, design E2) is judged too: where the guard is
 * the only defence the mutant is `eligible`; where a later guard also refuses (defence in
 * depth) the test names that guard, so a change to either is visible.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { specHash } from '../../shared/src/canonical';
import type { ReviewEvidence } from '../../../scripts/lib/delegated-approval';
import {
  HANDOFF_MARKER,
  IN_FLIGHT_CEILING_MS,
  LANE_GUARDS,
  LANE_TRAILER,
  SCREEN_GUARDS,
  UPDATE_REFUSED_ALLOWLIST,
  classifyUpdateResponse,
  judgeChecks,
  judgeLane,
  laneMergeArgs,
  laneReviewer,
  readBlob,
  readLaneRecordState,
  recordShapeProblem,
  verifySquash,
  type ApiCheckRun,
  type ChecksFacts,
  type ContentReview,
  type LaneGuard,
  type LaneGuardId,
  type LaneInput,
  type LanePr,
  type LaneVerdict,
} from '../../../scripts/lib/delegated-approval-lane';
import {
  BOT,
  DELEGATIONS,
  OPEN_CLARIFY_BODY,
  RECORD,
  REPO,
  REVIEW_SLUG,
  Repo,
  SPEC,
  drText,
  record,
  specText,
  verdictUrl,
} from './helpers/lane-fixture';
import { useShellTimeout } from './helpers/shell-timeout';

useShellTimeout();

// ─── the shared fixture repository ──────────────────────────────────────────

const FINAL = specText();
const FINAL_PLANNING = specText({ status: 'planning', plan: 'in-progress' });

interface Line {
  readonly base: string;
  readonly head: string;
  /** Content pull request number to its head sha. */
  readonly content: Readonly<Record<number, string>>;
}

let repo: Repo;
let seed: string;
let main: Line; // the eligible shape
const heads: Record<string, string> = {};
const lines: Record<string, Line> = {};

/** An approval head off `base`: the spec flipped to planning plus its record. */
const approve = (base: string, specContent: string, rec: string, extra: Record<string, string | null> = {}): string =>
  repo.commit(base, { [SPEC]: specContent, [RECORD]: rec, ...extra }, 'approve SPEC-900');

beforeAll(() => {
  repo = new Repo();
  seed = repo.commit(
    null,
    {
      '.minspec/delegations.json': DELEGATIONS,
      'docs/decisions/DR-108.md': drText('DR-108', 'accepted'),
      'docs/decisions/DR-119.md': drText('DR-119', 'accepted'),
      [SPEC]: specText({ body: 'A first draft.' }),
    },
    'seed',
  );
  const c100 = repo.landContent(seed, FINAL, 100);
  main = { base: c100.base, head: approve(c100.base, FINAL_PLANNING, record(FINAL)), content: { 100: c100.contentHead } };
  const B = main.base;

  // ── item 4 shapes
  heads.thirdPath = approve(B, FINAL_PLANNING, record(FINAL), { 'notes.md': 'extra\n' });
  heads.recordMismatch = repo.commit(
    B,
    { [SPEC]: FINAL_PLANNING, '.minspec/approvals/specs/minspec/SPEC-901-other/requirements.md.json': record(FINAL) },
    'approve the wrong record',
  );
  heads.nonRegular = repo.commit(B, { [SPEC]: FINAL_PLANNING, [RECORD]: record(FINAL) }, 'approve, exec bit', { exec: [SPEC] });
  const added = 'specs/minspec/SPEC-902-added/requirements.md';
  heads.specAdded = repo.commit(
    B,
    { [added]: specText({ id: 'SPEC-902', status: 'planning' }), [`.minspec/approvals/${added}.json`]: record(specText({ id: 'SPEC-902' }), {}, added) },
    'add a spec with its record',
  );

  // ── item 5 shapes
  const bodyChanged = specText({ status: 'planning', plan: 'in-progress', body: 'A sentence the reviewer never saw.' });
  heads.bodyChanged = approve(B, bodyChanged, record(bodyChanged));
  heads.headSpecifying = approve(B, specText({ status: 'specifying', plan: 'in-progress' }), record(FINAL));
  {
    // The base already at `planning` (a hash-neutral sweep, so #100 stays the content PR).
    const base = repo.commit(B, { [SPEC]: specText({ status: 'planning', plan: 'pending' }) }, 'chore: sweep status (#150)');
    lines.basePlanning = { base, head: approve(base, specText({ status: 'implementing', plan: 'done' }), record(FINAL)), content: main.content };
  }
  {
    // #3362: the approval rewrote a body `**Status:**` line, the record carries the base's hash.
    const withLine = specText({ body: '**Status:** Specifying\n\nThe body the reviewer passed.' });
    const c = repo.landContent(B, withLine, 120);
    const rewritten = specText({ status: 'planning', plan: 'in-progress', body: '**Status:** Planning\n\nThe body the reviewer passed.' });
    lines.bodyStatus = { base: c.base, head: approve(c.base, rewritten, record(withLine, { verdictBy: verdictUrl(120) })), content: { 120: c.contentHead } };
  }
  {
    // #3088 class: approved while behind, and `main` has since changed the text.
    const later = specText({ body: 'Text main changed after the approval was recorded.' });
    const c = repo.landContent(B, later, 130);
    lines.mainChanged = { base: c.base, head: main.head, content: { 100: main.content[100], 130: c.contentHead } };
  }
  {
    // Behind, but `main` moved only elsewhere: judged on its own change from the merge base.
    const base = repo.commit(B, { 'unrelated.md': 'elsewhere\n' }, 'docs: unrelated (#140)');
    lines.behindClean = { base, head: main.head, content: main.content };
  }

  // ── item 6: the record's hash is the content PR head's, not the base tip's
  {
    const t1 = specText({ body: 'Text as the content PR head had it.' });
    const t2 = specText({ body: 'Text as the squash landed it.' });
    const contentHead = repo.commit(B, { [SPEC]: t1 }, 'content head for #110');
    const base = repo.commit(B, { [SPEC]: t2 }, 'docs: revise SPEC-900 (#110)');
    const t2Planning = specText({ status: 'planning', plan: 'in-progress', body: 'Text as the squash landed it.' });
    lines.hashNotBase = { base, head: approve(base, t2Planning, record(t1, { verdictBy: verdictUrl(110) })), content: { 110: contentHead } };
  }

  // ── item 7 records
  const rec7: Record<string, Record<string, unknown>> = {
    unknownKey: { extra: 1 },
    approvedByHuman: { approvedBy: 'founder@example.invalid' },
    actorNotBot: { actor: 'someone-else' },
    basisFounder: { basis: 'founder' },
    actWrong: { act: 'engineering-dr-acceptance' },
    tierWrong: { tier: 'T2' },
    unknownDelegation: { basis: 'delegation:DLG-009' },
  };
  for (const [k, over] of Object.entries(rec7)) heads[k] = approve(B, FINAL_PLANNING, record(FINAL, over));
  {
    const legacy = JSON.parse(record(FINAL)) as Record<string, unknown>;
    for (const k of ['actor', 'basis', 'act', 'author', 'verdictBy']) delete legacy[k];
    heads.legacy = approve(B, FINAL_PLANNING, `${JSON.stringify(legacy, null, 2)}\n`);
  }
  {
    const base = repo.commit(B, { '.minspec/delegations.json': null }, 'chore: drop delegations (#160)');
    lines.noDelegations = { base, head: approve(base, FINAL_PLANNING, record(FINAL)), content: main.content };
  }

  // ── item 8: Clarify open on the base
  {
    const open = specText({ body: OPEN_CLARIFY_BODY });
    const c = repo.landContent(B, open, 170);
    const openPlanning = specText({ status: 'planning', plan: 'in-progress', body: OPEN_CLARIFY_BODY });
    lines.clarifyOpen = { base: c.base, head: approve(c.base, openPlanning, record(open, { verdictBy: verdictUrl(170) })), content: { 170: c.contentHead } };
  }

  // ── item 9: the spec last changed by a direct push (no `(#N)` subject)
  {
    const pushed = specText({ body: 'Pushed straight to main.' });
    const base = repo.commit(B, { [SPEC]: pushed }, 'direct push to main');
    const pushedPlanning = specText({ status: 'planning', plan: 'in-progress', body: 'Pushed straight to main.' });
    lines.noContentPr = { base, head: approve(base, pushedPlanning, record(pushed)), content: {} };
  }

  // ── item 1: DR-119 deprecated, or unreadable, on the base
  {
    const base = repo.commit(B, { 'docs/decisions/DR-119.md': drText('DR-119', 'deprecated') }, 'docs: deprecate DR-119 (#180)');
    lines.laneOff = { base, head: approve(base, FINAL_PLANNING, record(FINAL)), content: main.content };
    const broken = repo.commit(B, { 'docs/decisions/DR-119.md': '# DR-119\n\nNo frontmatter at all.\n' }, 'docs: break DR-119 (#181)');
    lines.laneBroken = { base: broken, head: approve(broken, FINAL_PLANNING, record(FINAL)), content: main.content };
  }
});

afterAll(() => repo?.cleanup());

// ─── facts ──────────────────────────────────────────────────────────────────

const lanePr = (headSha: string, over: Partial<LanePr> = {}): LanePr => ({
  number: 200,
  title: 'Approve SPEC-900',
  state: 'open',
  draft: false,
  merged: false,
  baseRef: 'main',
  defaultBranch: 'main',
  baseRepo: REPO,
  headRepo: REPO,
  authorLogin: BOT,
  authorType: 'Bot',
  headSha,
  headRef: 'dlg-approve/spec-900',
  labels: ['ai-review:pass'],
  commitCount: 1,
  commits: [{ sha: headSha, parentCount: 1, authorLogin: BOT }],
  ...over,
});

const evidence = (pr: number, headSha: string, over: { conclusion?: string; commentId?: number } = {}): ReviewEvidence => ({
  pull: { number: pr, merged: true, headSha, headRef: `agent/spec-900-${pr}`, authorLogin: BOT, files: [SPEC] },
  artifactAtHead: null,
  comments: [
    {
      id: over.commentId ?? 5,
      url: verdictUrl(pr, over.commentId ?? 5),
      login: `${REVIEW_SLUG}[bot]`,
      body: '## 🤖 AI review — `ai-review:pass`\n\nPasses.',
      createdAt: '2026-12-01T00:05:00Z',
    },
  ],
  checkRuns: [
    {
      name: 'ai-review',
      status: 'completed',
      conclusion: over.conclusion ?? 'success',
      appSlug: REVIEW_SLUG,
      headSha,
      completedAt: '2026-12-01T00:06:00Z',
    },
  ],
  workflowRuns: [
    {
      path: '.github/workflows/ai-review.yml',
      event: 'pull_request',
      status: 'completed',
      headSha,
      runStartedAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-01T00:10:00Z',
    },
  ],
});

const greenChecks = (over: Partial<ChecksFacts> = {}): ChecksFacts => ({
  required: [{ context: 'test', integrationId: 15368 }],
  checkRuns: [{ id: 1, name: 'test', status: 'completed', conclusion: 'success', app: { id: 15368, slug: 'github-actions' } }],
  statuses: [],
  headCommittedAt: '2026-12-04T00:00:00Z',
  now: '2026-12-04T00:10:00Z',
  ...over,
});

const notApprovableCalls: string[] = [];

const input = (line: Line, over: Partial<LaneInput> = {}): LaneInput => ({
  repo: REPO,
  pr: lanePr(line.head),
  baseSha: line.base,
  git: repo.git,
  comments: [],
  repeatFixShare: 0.044,
  today: '2026-12-04',
  reviewer: laneReviewer({}),
  specNotApprovable: (baseSha) => {
    notApprovableCalls.push(baseSha);
    return undefined;
  },
  contentReview: (n): ContentReview => {
    const head = line.content[n];
    if (head === undefined) throw new Error(`fixture has no content PR #${n}`);
    return { merged: true, headSha: head, evidence: evidence(n, head) };
  },
  merge: { checks: greenChecks(), rereadBaseSha: line.base },
  ...over,
});

const headOn = (key: string): Line => ({ base: main.base, head: heads[key], content: main.content });
const without = (id: LaneGuardId): LaneGuard[] => LANE_GUARDS.filter((g) => g.id !== id);

/** Every guard id some fixture in this file was refused by (the FR-15 coverage assertion). */
const hit = new Set<string>();

function expectRefused(v: LaneVerdict, guard: LaneGuardId, reason?: RegExp, error = false): void {
  expect(v).toMatchObject({ decision: 'refused', guard, error });
  if (reason && v.decision === 'refused') expect(v.reason).toMatch(reason);
  hit.add(guard);
}

/**
 * The T0 assertion and its mutant in one: the full table refuses `inp` at `guard`; the table
 * without `guard` gives `mutant` (`eligible`, or the later guard that also refuses).
 */
function refusesWithMutant(inp: LaneInput, guard: LaneGuardId, reason: RegExp, mutant: LaneGuardId | 'eligible', error = false): void {
  expectRefused(judgeLane(inp), guard, reason, error);
  const m = judgeLane(inp, without(guard));
  if (mutant === 'eligible') expect(m).toMatchObject({ decision: 'eligible' });
  else expect(m).toMatchObject({ decision: 'refused', guard: mutant });
}

// ─── 1.1 the table, the facts, never throwing ───────────────────────────────

describe('task 1.1 (facts types and the guard table)', () => {
  it('LANE_GUARDS ids, order and phases equal the design table', () => {
    expect(LANE_GUARDS.map((g) => [g.id, g.phase])).toEqual([
      ['repo', 'screen'],
      ['item-1', 'screen'],
      ['item-2', 'screen'],
      ['item-3', 'screen'],
      ['item-4', 'screen'],
      ['item-5', 'screen'],
      ['item-6', 'screen'],
      ['item-7', 'screen'],
      ['item-8', 'screen'],
      ['item-9', 'screen'],
      ['item-10', 'merge'],
      ['item-11', 'merge'],
    ]);
    expect(SCREEN_GUARDS.map((g) => g.id)).toEqual(LANE_GUARDS.filter((g) => g.phase === 'screen').map((g) => g.id));
  });

  it('the eligible shape is eligible, naming the record, the spec and the verdict', () => {
    expect(judgeLane(input(main))).toEqual({
      decision: 'eligible',
      headSha: main.head,
      baseSha: main.base,
      recordPath: RECORD,
      specPath: SPEC,
      verdictBy: verdictUrl(100),
    });
  });

  it('screening needs no merge facts', () => {
    expect(judgeLane(input(main, { merge: undefined }), SCREEN_GUARDS)).toMatchObject({ decision: 'eligible' });
  });

  it('a guard that throws is an error refusal, and judgeLane never throws', () => {
    const boom: LaneGuard = { id: 'item-4', phase: 'screen', needs: [], check: () => { throw new Error('kaboom'); } };
    expect(judgeLane(input(main), [boom])).toEqual({ decision: 'refused', guard: 'item-4', reason: 'error: kaboom', error: true });
    const badGit = input(main, { git: () => { throw new Error('git is gone'); } });
    expect(() => judgeLane(badGit)).not.toThrow();
    expect(judgeLane(badGit)).toMatchObject({ decision: 'refused', guard: 'item-1', error: true });
    expect(judgeLane(null as unknown as LaneInput)).toMatchObject({ decision: 'refused', guard: 'judge', error: true });
  });

  it.each(['repo', 'pr', 'baseSha', 'git', 'comments', 'repeatFixShare', 'today', 'reviewer', 'specNotApprovable', 'contentReview', 'merge'] as const)(
    'an input missing %s is an error refusal',
    (key) => {
      const inp = { ...input(main) } as Record<string, unknown>;
      delete inp[key];
      const v = judgeLane(inp as unknown as LaneInput);
      expect(v).toMatchObject({ decision: 'refused', error: true });
      if (v.decision === 'refused') expect(v.reason).toMatch(/^error: /);
    },
  );

  it('facts carry authorType as string | undefined, and undefined refuses', () => {
    expectRefused(judgeLane(input(main, { pr: lanePr(main.head, { authorType: undefined }) })), 'item-2', /author type is undefined/);
  });
});

// ─── 1.2 objects: items 4, 5 and 6 ──────────────────────────────────────────

describe('task 1.2 (object guards: items 4, 5 and 6)', () => {
  it('item 4: a third path refuses', () => {
    refusesWithMutant(input(headOn('thirdPath')), 'item-4', /3 entries/, 'eligible');
  });
  it('item 4: a record path that does not match the spec refuses', () => {
    refusesWithMutant(input(headOn('recordMismatch')), 'item-4', /SPEC-901.*SPEC-900/, 'item-5');
  });
  it('item 4: a non-regular mode refuses', () => {
    // Without item 4, readBlob itself refuses the non-regular entry, so item 5 errors.
    refusesWithMutant(input(headOn('nonRegular')), 'item-4', /not a regular file change/, 'item-5');
  });
  it('item 4: a spec added rather than modified refuses', () => {
    refusesWithMutant(input(headOn('specAdded')), 'item-4', /change type A/, 'item-5');
  });
  it('item 5: a body byte changed outside status:/phases: refuses', () => {
    refusesWithMutant(input(headOn('bodyChanged')), 'item-5', /more than the frontmatter status\/phases/, 'item-6');
  });
  it('item 5: base status planning refuses', () => {
    refusesWithMutant(input(lines.basePlanning), 'item-5', /base status is planning/, 'eligible');
  });
  it('item 5: head status specifying refuses', () => {
    refusesWithMutant(input(headOn('headSpecifying')), 'item-5', /head status is specifying/, 'eligible');
  });
  it('item 5 (#3362 class): a body **Status:** rewrite refuses; without item 5, item 6 names the head hash', () => {
    refusesWithMutant(input(lines.bodyStatus), 'item-5', /more than the frontmatter/, 'item-6');
    const m = judgeLane(input(lines.bodyStatus), without('item-5'));
    expect(m.decision === 'refused' && m.reason).toMatch(/on the head/);
  });
  it('item 6 (#3088 class): a record matching the head but not the base tip refuses (item 5 sees the text move first)', () => {
    refusesWithMutant(input(lines.mainChanged), 'item-5', /more than the frontmatter/, 'item-6');
    const m = judgeLane(input(lines.mainChanged), without('item-5'));
    expect(m.decision === 'refused' && m.reason).toMatch(/on the base tip/);
  });
  it('item 6: a record hash that is the content head\'s but not the base tip\'s refuses, and only item 6 catches it', () => {
    refusesWithMutant(input(lines.hashNotBase), 'item-6', /on the base tip/, 'eligible');
  });
  it('a behind head is judged on its change from the merge base', () => {
    expect(judgeLane(input(lines.behindClean), SCREEN_GUARDS)).toMatchObject({ decision: 'eligible', baseSha: lines.behindClean.base });
  });
});

// ─── 1.3 record, delegation, approvable: items 7 and 8 ──────────────────────

describe('task 1.3 (record, delegation and approvable: items 7 and 8)', () => {
  it.each([
    ['unknownKey', /unknown key\(s\) extra/, 'eligible'],
    ['approvedByHuman', /approvedBy/, 'eligible'],
    ['actorNotBot', /actor is "someone-else"/, 'eligible'],
    ['basisFounder', /basis is "founder"/, 'eligible'],
    ['actWrong', /act is "engineering-dr-acceptance"/, 'eligible'],
    ['tierWrong', /tier "T2".*declares T3/, 'eligible'],
    ['unknownDelegation', /basis-unknown-delegation/, 'eligible'],
    // A record with no actor fields classifies `founder-legacy` with no failures; it must refuse.
    ['legacy', /actor is undefined/, 'item-9'],
  ] as const)('item 7: %s refuses', (key, reason, mutant) => {
    refusesWithMutant(input(headOn(key)), 'item-7', reason, mutant);
  });

  it('item 7: checkApprovalActor runs against the base\'s delegations file; with none there it is an error', () => {
    refusesWithMutant(input(lines.noDelegations), 'item-7', /witness-missing: the delegation records could not be read/, 'eligible', true);
  });

  it('item 7: a repeat-fix share above the tripwire, or unknown, refuses', () => {
    refusesWithMutant(input(main, { repeatFixShare: 0.2 }), 'item-7', /delegation-tripwire-tripped/, 'eligible');
    refusesWithMutant(input(main, { repeatFixShare: null }), 'item-7', /delegation-tripwire-unknown/, 'eligible');
  });

  it('item 8 (#3087/#3091 class): Clarify open on the base refuses', () => {
    refusesWithMutant(input(lines.clarifyOpen), 'item-8', /open Clarify decision\(s\).*D1/, 'eligible');
  });

  it('item 8: specNotApprovable refusing refuses, and it is called with the judged base sha', () => {
    notApprovableCalls.length = 0;
    const inp = input(main, { specNotApprovable: (b) => { notApprovableCalls.push(b); return 'the spec is not complete: x'; } });
    refusesWithMutant(inp, 'item-8', /not complete/, 'eligible');
    expect(notApprovableCalls.length).toBeGreaterThan(0);
    expect(new Set(notApprovableCalls)).toEqual(new Set([main.base]));
  });
});

// ─── 1.4 author, commits, labels: items 2 and 3, and repo ───────────────────

describe('task 1.4 (author, commits, labels: items 2 and 3, and repo)', () => {
  const pr = (over: Partial<LanePr>) => input(main, { pr: lanePr(main.head, over) });
  it.each([
    ['type User with the bot login', { authorType: 'User' }, /author type is User/],
    ['type Bot with another login', { authorLogin: 'other-app[bot]' }, /author other-app\[bot\]/],
    ['draft', { draft: true }, /draft/],
    ['fork head', { headRepo: 'someone/minspec' }, /head is not in this repository/],
    ['non-default base', { baseRef: 'release' }, /targets release/],
    ['a non-merge commit by another login', { commits: [{ sha: 'a'.repeat(40), parentCount: 1, authorLogin: 'harvest316' }] }, /not attributed/],
    ['listing short of commits', { commitCount: 2 }, /incomplete \(1 of 2\)/],
  ] as const)('item 2: %s refuses', (_name, over, reason) => {
    refusesWithMutant(pr(over as Partial<LanePr>), 'item-2', reason, 'eligible');
  });

  it('item 2: a merge commit whose own change touches the spec refuses', () => {
    // The head itself, reported as a merge commit: its first-parent change is the spec and record.
    refusesWithMutant(pr({ commits: [{ sha: main.head, parentCount: 2, authorLogin: BOT }] }), 'item-2', /merge commit .* changes/, 'eligible');
  });

  it.each([
    ['ai-review:changes', ['ai-review:pass', 'ai-review:changes'], /ai-review:changes/],
    ['ai-review:blocked', ['ai-review:pass', 'ai-review:blocked'], /ai-review:blocked/],
    ['needs-human-review (D2 a)', ['ai-review:pass', 'needs-human-review'], /needs-human-review/],
    ['hold:human (#3085 class)', ['ai-review:pass', 'hold:human'], /hold:human/],
    ['no ai-review:pass', [], /no ai-review:pass/],
  ] as const)('item 3: %s refuses', (_name, labels, reason) => {
    refusesWithMutant(pr({ labels: [...labels] }), 'item-3', reason, 'eligible');
  });

  it('item 3: a hand-off comment refuses', () => {
    refusesWithMutant(input(main, { comments: [{ body: `Over to you.\n${HANDOFF_MARKER}` }] }), 'item-3', /hands this PR to the founder/, 'eligible');
  });

  it('repo: memory-fabric is refused by name; any other repo is refused', () => {
    const mf = 'AIClarityAU/memory-fabric';
    refusesWithMutant(input(main, { repo: mf, pr: lanePr(main.head, { baseRepo: mf, headRepo: mf }) }), 'repo', /never delegated/, 'item-7');
    refusesWithMutant(input(main, { repo: 'AIClarityAU/sealbox', pr: lanePr(main.head, { baseRepo: 'AIClarityAU/sealbox', headRepo: 'AIClarityAU/sealbox' }) }), 'repo', /only in AIClarityAU\/minspec/, 'item-7');
  });

  it('the branch name is never read: varying it changes nothing', () => {
    const a = judgeLane(pr({ headRef: 'dlg-approve/spec-900' }));
    const b = judgeLane(pr({ headRef: 'anything/at-all' }));
    const c = judgeLane(pr({ headRef: undefined }));
    expect(a).toMatchObject({ decision: 'eligible' });
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });
});

// ─── 1.5 the verdict, re-read: item 9 ───────────────────────────────────────

describe('task 1.5 (verdict re-read: item 9)', () => {
  it('content PR unknown: item 7 errors first on the missing witness, and item 9 errors without it', () => {
    refusesWithMutant(input(lines.noContentPr), 'item-7', /witness-missing/, 'item-9', true);
    expectRefused(judgeLane(input(lines.noContentPr), without('item-7')), 'item-9', /could not be determined/, true);
  });

  it('the content PR not merged refuses', () => {
    const inp = input(main, { contentReview: () => ({ merged: false, headSha: main.content[100], evidence: evidence(100, main.content[100]) }) });
    refusesWithMutant(inp, 'item-9', /#100 is not merged/, 'eligible');
  });

  it('judgeHeadReviewPass refusing refuses', () => {
    const h = main.content[100];
    const inp = input(main, { contentReview: () => ({ merged: true, headSha: h, evidence: evidence(100, h, { conclusion: 'failure' }) }) });
    refusesWithMutant(inp, 'item-9', /ai-review-check-not-success/, 'eligible');
  });

  it('the passing verdict URL not the record\'s verdictBy refuses', () => {
    const h = main.content[100];
    const inp = input(main, { contentReview: () => ({ merged: true, headSha: h, evidence: evidence(100, h, { commentId: 6 }) }) });
    refusesWithMutant(inp, 'item-9', /issuecomment-6, but the record cites .*issuecomment-5/, 'eligible');
  });

  it('the spec hash at the content PR head not the record\'s refuses', () => {
    const inp = input(main, { contentReview: () => ({ merged: true, headSha: seed, evidence: evidence(100, seed) }) });
    refusesWithMutant(inp, 'item-9', /at #100's head is not the record's/, 'eligible');
  });

  it('a throwing evidence read is an error refusal', () => {
    const inp = input(main, { contentReview: () => { throw new Error('HTTP 502'); } });
    refusesWithMutant(inp, 'item-9', /error: HTTP 502/, 'eligible', true);
  });

  it('the reviewer resolves from REPOSITORY_REVIEWER_ENV, and an environment that sets one wins', () => {
    expect(laneReviewer({}).allowlist).toEqual([`${REVIEW_SLUG}[bot]`]);
    const builder = laneReviewer({ AI_REVIEW_APP: 'builder' });
    expect(builder.allowlist).not.toContain(`${REVIEW_SLUG}[bot]`);
    expectRefused(judgeLane(input(main, { reviewer: builder })), 'item-9', /reviewer-identity-mismatch/);
  });
});

// ─── 1.6 judgeChecks: item 10 and D1 ────────────────────────────────────────

describe('task 1.6 (judgeChecks: item 10 and the D1 ceiling)', () => {
  const run = (over: Partial<ApiCheckRun>): ApiCheckRun => ({
    id: 10,
    name: 'docs-lane',
    status: 'completed',
    conclusion: 'success',
    app: { id: 15368, slug: 'github-actions' },
    ...over,
  });

  it('all green is green', () => {
    expect(judgeChecks(greenChecks())).toEqual({ state: 'green' });
  });
  it('a required check absent is pending', () => {
    expect(judgeChecks(greenChecks({ checkRuns: [run({})] }))).toMatchObject({ state: 'pending', reason: expect.stringMatching(/test \(required\) absent/) });
  });
  it('a required check from the wrong App is failing', () => {
    const wrong = greenChecks({ checkRuns: [run({ name: 'test', app: { id: 999, slug: 'impostor' } })] });
    expect(judgeChecks(wrong)).toMatchObject({ state: 'failing', reason: expect.stringMatching(/wrong App/) });
  });
  it('a non-required check failure is failing (#3357 class)', () => {
    const red = greenChecks({ checkRuns: [...greenChecks().checkRuns, run({ conclusion: 'failure' })] });
    expect(judgeChecks(red)).toMatchObject({ state: 'failing', reason: 'docs-lane failure' });
  });
  it('neutral and skipped pass', () => {
    const ok = greenChecks({ checkRuns: [...greenChecks().checkRuns, run({ conclusion: 'neutral' }), run({ id: 11, name: 'other', conclusion: 'skipped' })] });
    expect(judgeChecks(ok)).toEqual({ state: 'green' });
  });
  it('a pending status is pending', () => {
    const p = greenChecks({ statuses: [{ context: 'ready-to-merge', state: 'pending', creator: null }] });
    expect(judgeChecks(p)).toMatchObject({ state: 'pending' });
  });
  it('a failing status is failing, and only the newest status per context counts', () => {
    expect(judgeChecks(greenChecks({ statuses: [{ context: 'x', state: 'failure', creator: null }] }))).toMatchObject({ state: 'failing' });
    const newestOk = greenChecks({ statuses: [{ context: 'x', state: 'success', creator: null }, { context: 'x', state: 'failure', creator: null }] });
    expect(judgeChecks(newestOk)).toEqual({ state: 'green' });
  });
  it('zero checks refuses', () => {
    expect(judgeChecks(greenChecks({ checkRuns: [], statuses: [] }))).toEqual({ state: 'failing', reason: 'no checks on the head' });
  });
  it('pending with the head 44 minutes old is pending; 46 minutes old is stale', () => {
    const at = (min: number) =>
      greenChecks({
        checkRuns: [...greenChecks().checkRuns, run({ status: 'in_progress', conclusion: null })],
        now: new Date(Date.parse('2026-12-04T00:00:00Z') + min * 60_000).toISOString(),
      });
    expect(IN_FLIGHT_CEILING_MS).toBe(45 * 60_000);
    expect(judgeChecks(at(44))).toMatchObject({ state: 'pending' });
    expect(judgeChecks(at(46))).toMatchObject({ state: 'stale', reason: expect.stringMatching(/unfinished after 45 minutes/) });
  });
  it('unreadable times or no required set throw (the guard turns a throw into an error)', () => {
    expect(() => judgeChecks(greenChecks({ now: 'never' }))).toThrow();
    expect(() => judgeChecks(greenChecks({ required: [] }))).toThrow();
    expectRefused(judgeLane(input(main, { merge: { checks: greenChecks({ required: [] }), rereadBaseSha: main.base } })), 'item-10', /error: /, true);
  });
  it('item 10 refuses a red head; removing the guard lets it through (mutant)', () => {
    const red = greenChecks({ checkRuns: [run({ name: 'test', conclusion: 'failure' })] });
    refusesWithMutant(input(main, { merge: { checks: red, rereadBaseSha: main.base } }), 'item-10', /checks failing: test/, 'eligible');
  });
});

// ─── 1.7 run-level: item 1 and the merge pin, item 11 ───────────────────────

describe('task 1.7 (run-level guards: item 1 and the merge pin, item 11)', () => {
  it('DR-119 accepted passes; deprecated is lane off, not an error; unreadable frontmatter is an error', () => {
    expect(readLaneRecordState(repo.git, main.base)).toEqual({ lane: 'on' });
    expect(readLaneRecordState(repo.git, lines.laneOff.base)).toMatchObject({ lane: 'off', reason: expect.stringMatching(/deprecated/) });
    expect(readLaneRecordState(repo.git, lines.laneBroken.base)).toMatchObject({ lane: 'error' });
    expect(readLaneRecordState(repo.git, seed.replace(/^./, (c) => (c === 'f' ? 'e' : 'f')))).toMatchObject({ lane: 'error' });
  });

  it('item 1: deprecated refuses (not an error); unreadable refuses as an error; mutants go eligible', () => {
    refusesWithMutant(input(lines.laneOff), 'item-1', /deprecated/, 'eligible');
    refusesWithMutant(input(lines.laneBroken), 'item-1', /no readable status/, 'eligible', true);
  });

  it('item 11: a re-read base that differs from the judged base refuses; the mutant goes eligible', () => {
    refusesWithMutant(input(main, { merge: { checks: greenChecks(), rereadBaseSha: seed } }), 'item-11', /base moved/, 'eligible');
  });

  it('laneMergeArgs pins the judged head, squashes, titles with (#n), ends in the trailer, and never admin or auto-merge', () => {
    const args = laneMergeArgs({ repo: REPO, pr: 200, title: 'Approve SPEC-900', headSha: main.head, recordPath: RECORD });
    expect(args.slice(0, 4)).toEqual(['api', '-X', 'PUT', `repos/${REPO}/pulls/200/merge`]);
    expect(args.filter((a) => a.startsWith('sha='))).toEqual([`sha=${main.head}`]);
    expect(args).toContain('merge_method=squash');
    expect(args).toContain('commit_title=Approve SPEC-900 (#200)');
    const msg = args.find((a) => a.startsWith('commit_message=')) ?? '';
    expect(msg.trimEnd().split('\n').pop()).toBe(`${LANE_TRAILER}: ${main.head}`);
    expect(args.join(' ')).not.toMatch(/admin|auto[-_]?merge|force/i);
    expect(() => laneMergeArgs({ repo: REPO, pr: 200, title: 'x', headSha: 'short', recordPath: RECORD })).toThrow();
    expect(() => laneMergeArgs({ repo: REPO, pr: 0, title: 'x', headSha: main.head, recordPath: RECORD })).toThrow();
  });
});

// ─── 1.9 verifySquash and classifyUpdateResponse ────────────────────────────

describe('task 1.9 (verifySquash and classifyUpdateResponse)', () => {
  it('a squash of exactly the two paths on the judged base passes', () => {
    expect(verifySquash(repo.git, { squashSha: main.head, judgedBase: main.base, paths: [SPEC, RECORD] })).toEqual({ ok: true });
  });
  it('a wrong first parent fails', () => {
    expect(verifySquash(repo.git, { squashSha: main.head, judgedBase: seed, paths: [SPEC, RECORD] })).toMatchObject({ ok: false, reason: expect.stringMatching(/first parent/) });
  });
  it('a third path fails', () => {
    expect(verifySquash(repo.git, { squashSha: heads.thirdPath, judgedBase: main.base, paths: [SPEC, RECORD] })).toMatchObject({ ok: false, reason: expect.stringMatching(/not exactly/) });
  });
  it('an unreadable squash fails, never passes', () => {
    expect(verifySquash(repo.git, { squashSha: 'f'.repeat(40), judgedBase: main.base, paths: [SPEC, RECORD] })).toMatchObject({ ok: false });
    expect(verifySquash(repo.git, { squashSha: '', judgedBase: main.base, paths: [SPEC, RECORD] })).toMatchObject({ ok: false });
  });

  it('UPDATE_REFUSED_ALLOWLIST ships empty, so every 403/422 refusal is unrecognised (red)', () => {
    expect(UPDATE_REFUSED_ALLOWLIST).toEqual([]);
    for (const status of [403, 422]) {
      expect(classifyUpdateResponse({ status, message: 'Resource not accessible by integration' })).toMatchObject({ kind: 'unrecognised', red: true });
    }
  });
  it('a synthetic allowlist entry classifies refused-permission (not red)', () => {
    expect(classifyUpdateResponse({ status: 403, message: 'refusing to allow a GitHub App to update workflow x' }, ['refusing to allow a GitHub App'])).toMatchObject({
      kind: 'refused-permission',
      red: false,
    });
  });
  it.each([
    [401, 'Bad credentials', 'unauthorised'],
    [502, 'Bad gateway', 'server-error'],
    [403, 'API rate limit exceeded for installation', 'rate-limited'],
  ] as const)('%i %s is %s and red', (status, msg, kind) => {
    expect(classifyUpdateResponse({ status, message: msg }, ['rate limit', 'Bad'])).toMatchObject({ kind, red: true });
  });
  it('a conflict body is conflict (skipped by name, not red); 202 is accepted', () => {
    expect(classifyUpdateResponse({ status: 422, message: 'merge conflict between base and head' })).toMatchObject({ kind: 'conflict', red: false });
    expect(classifyUpdateResponse({ status: 202, message: 'Updating pull request branch.' })).toMatchObject({ kind: 'accepted', red: false });
  });
});

// ─── readers ────────────────────────────────────────────────────────────────

describe('readers never read "unreadable" as "absent"', () => {
  it('readBlob: absent is null; a missing revision throws; a non-regular file throws', () => {
    expect(readBlob(repo.git, main.base, 'no/such/file.md')).toBeNull();
    expect(readBlob(repo.git, main.base, SPEC)).toBe(FINAL);
    expect(() => readBlob(repo.git, 'f'.repeat(40), SPEC)).toThrow();
    expect(() => readBlob(repo.git, heads.nonRegular, SPEC)).toThrow(/not a regular file/);
  });
  it('recordShapeProblem passes the eligible record', () => {
    expect(recordShapeProblem(record(FINAL), SPEC, FINAL)).toBeUndefined();
    expect(recordShapeProblem('{', SPEC, FINAL)).toMatch(/not valid JSON/);
  });
  it('the fixture hash is the canonical one', () => {
    expect(JSON.parse(record(FINAL)).specHash).toBe(specHash(FINAL_PLANNING));
  });
});

// ─── 1.10 FR-15: DR-119's classes as one table ──────────────────────────────

describe('task 1.10 (FR-15 class fixtures)', () => {
  const hold = (line: Line, labels: string[] = ['ai-review:pass', 'hold:human']) => input(line, { pr: lanePr(line.head, { labels }) });
  const redTest = greenChecks({ checkRuns: [{ id: 1, name: 'test', status: 'completed', conclusion: 'failure', app: { id: 15368, slug: 'github-actions' } }] });

  it.each([
    // [class, input, guard, DR-119's reason, mutant without that guard]
    ['#3357 a failed test on the head', () => input(main, { merge: { checks: redTest, rereadBaseSha: main.base } }), 'item-10', /test/, 'eligible'],
    ['#3362 a body **Status:** rewrite breaks the record hash', () => input(lines.bodyStatus), 'item-5', /more than the frontmatter/, 'item-6'],
    ['#3085 hold:human alone', () => hold(main), 'item-3', /hold:human/, 'eligible'],
    ['#3087 hold:human, Clarify open on main', () => hold(lines.clarifyOpen), 'item-3', /hold:human/, 'item-8'],
    ['#3091 hold:human, Clarify open on main', () => hold(lines.clarifyOpen), 'item-3', /hold:human/, 'item-8'],
    ['#3089 hold, changes, Clarify open', () => hold(lines.clarifyOpen, ['ai-review:pass', 'ai-review:changes', 'hold:human']), 'item-3', /hold:human/, 'item-8'],
    ['#3088 hold:human, text main changed since', () => hold(lines.mainChanged), 'item-3', /hold:human/, 'item-5'],
    ['#3090 hold:human, text main changed since', () => hold(lines.mainChanged), 'item-3', /hold:human/, 'item-5'],
  ] as const)('%s', (_cls, make, guard, reason, mutant) => {
    refusesWithMutant(make(), guard, reason, mutant);
  });

  it('the 16 eligible shape is eligible', () => {
    expect(judgeLane(input(main))).toMatchObject({ decision: 'eligible' });
  });

  it('every guard id in LANE_GUARDS is hit by at least one fixture in this file', () => {
    // Runs last in file order: a new guard with no refusing fixture fails here.
    expect(LANE_GUARDS.map((g) => g.id).filter((id) => !hit.has(id))).toEqual([]);
  });
});
