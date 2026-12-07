/**
 * T0 - the delegated-approval lane's SEAM in `scripts/alta-self-merge.ts` (SPEC-296 tasks.md
 * section 2, tasks 2.1 to 2.5; DR-119; issue #3379).
 *
 * Every fixture is a real throwaway git repository with a stub `gh` (helpers/lane-seam-fixture.ts).
 * No test reads live GitHub or writes to a real pull request.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { main, readPrFacts, runOne, type Gh, type MainOpts } from '../../../scripts/alta-self-merge';
import { LANE_TRAILER } from '../../../scripts/lib/delegated-approval-lane';
import {
  FIXED_NOW,
  FOUNDER_ENV,
  FOUNDER_PR,
  LaneWorld,
  REPO,
  contentPrOf,
  isLaneMerge,
  recordPathOf,
  specPathOf,
  type WorldOpts,
} from './helpers/lane-seam-fixture';
import { useShellTimeout } from './helpers/shell-timeout';

useShellTimeout();

const worlds: LaneWorld[] = [];
afterAll(() => {
  for (const w of worlds) w.cleanup();
});
afterEach(() => vi.restoreAllMocks());

const world = (opts?: WorldOpts): LaneWorld => {
  const w = new LaneWorld(opts);
  worlds.push(w);
  return w;
};

const notApprovableCalls: string[] = [];
const OPTS: MainOpts = {
  lane: true,
  now: () => FIXED_NOW,
  readShare: () => ({ share: 0.044 }),
  specNotApprovableAt: (root) => {
    notApprovableCalls.push(root);
    return undefined;
  },
};

interface Ran {
  readonly code: number;
  readonly lines: Record<string, unknown>[];
}

/** `opts: 'none'` calls `main` with no fifth argument at all (today's callers). */
function run(w: LaneWorld, argv: readonly string[], opts: MainOpts | 'none' = OPTS, env: NodeJS.ProcessEnv = FOUNDER_ENV): Ran {
  const out: string[] = [];
  const so = vi.spyOn(process.stdout, 'write').mockImplementation((s) => {
    out.push(String(s));
    return true;
  });
  const se = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const code = opts === 'none' ? main(argv, env, w.gh, w.git) : main(argv, env, w.gh, w.git, opts);
    return { code, lines: out.join('').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) };
  } finally {
    so.mockRestore();
    se.mockRestore();
  }
}

const laneLines = (r: Ran): Record<string, unknown>[] => r.lines.filter((l) => l.lane === true);
const QUEUE = ['--repo', REPO, '--queue', '--merge'];
const isList = (c: readonly string[]): boolean => c.some((a) => /\/pulls\?state=open/.test(a));
const callsFor = (w: LaneWorld, n: number): string[][] =>
  w.ghCalls().filter((c) => c.some((a) => new RegExp(`/(pulls|issues)/${n}(/|$)`).test(a)));

// ─── 2.1 authorType and author dispatch ─────────────────────────────────────

describe('task 2.1 (authorType and author dispatch)', () => {
  it('readPrFacts reads user.type when it is a string and leaves it undefined otherwise', () => {
    const pull = (user: unknown): Gh => (args) => {
      const r = args[1];
      if (r === `repos/${REPO}/pulls/9`) {
        return JSON.stringify({ title: 't', state: 'open', draft: false, merged: false, commits: 0, user, base: { ref: 'main', repo: { full_name: REPO } }, head: { sha: 'a'.repeat(40), repo: { full_name: REPO } }, labels: [] });
      }
      if (r === `repos/${REPO}`) return JSON.stringify({ default_branch: 'main' });
      return '[[]]';
    };
    expect(readPrFacts(pull({ login: 'minspec-sdd[bot]', type: 'Bot' }), REPO, 9).authorType).toBe('Bot');
    expect(readPrFacts(pull({ login: 'harvest316', type: 'User' }), REPO, 9).authorType).toBe('User');
    expect(readPrFacts(pull({ login: 'minspec-sdd[bot]' }), REPO, 9).authorType).toBeUndefined();
    expect(readPrFacts(pull({ login: 'minspec-sdd[bot]', type: 7 }), REPO, 9).authorType).toBeUndefined();
  });

  it('a Bot / minspec-sdd[bot] pull request reaches the lane, not the founder judge', () => {
    const w = world();
    w.addLanePr(201, 0);
    w.snapshot();
    const r = run(w, ['--repo', REPO, '--pr', '201']);
    expect(r.lines.find((l) => l.pr === 201 && l.lane === undefined)).toMatchObject({ decision: 'to-lane', error: false });
    // The founder path's own fetch (refs/alta/*) never ran for it.
    expect(w.calls.some((c) => c.kind === 'git' && c.args.some((a) => a.includes('refs/alta/')))).toBe(false);
    expect(w.ghCalls().some(isList)).toBe(true);
  });

  it('with the lane not enabled, a bot-typed pull request is an error, never the founder judge', () => {
    const w = world();
    w.addLanePr(201, 0);
    w.snapshot();
    const r = run(w, ['--repo', REPO, '--pr', '201'], 'none');
    expect(r.code).toBe(1);
    expect(r.lines[0]).toMatchObject({ pr: 201, decision: 'needs-founder', error: true });
    expect(w.ghCalls().some(isList)).toBe(false);
  });

  it('a founder PR, and a bot login with no type, reach the old judge with identical inputs, lane on or off', () => {
    const w = world();
    w.addFounderPr();
    // The existing fixture's shape: bot login, no `type`.
    w.addLanePr(8, 0, { type: undefined, labels: ['ai-review:pass'] });
    w.snapshot();
    const deps = { gh: w.gh, git: w.git, cfg: { founderLogins: ['harvest316'], founderEmails: [FOUNDER_ENV.ALTA_FOUNDER_EMAILS] }, merge: false, token: 'ghs_test' };
    for (const pr of [FOUNDER_PR, 8]) {
      w.reset();
      const off = runOne(REPO, pr, deps);
      const offCalls = w.ghCalls();
      w.reset();
      const on = runOne(REPO, pr, { ...deps, lane: { lane: 'on', baseSha: w.base0, defaultBranch: 'main', repeatFixShare: 0.04 } });
      expect(on).toEqual(off);
      expect(w.ghCalls()).toEqual(offCalls);
    }
    w.reset();
    expect(runOne(REPO, FOUNDER_PR, deps)).toMatchObject({ decision: 'eligible' });
    w.reset();
    expect(runOne(REPO, 8, deps)).toMatchObject({ decision: 'needs-founder', error: false });
  });
});

// ─── 2.2 run-level context and the fifth main parameter ─────────────────────

describe('task 2.2 (run-level context and the fifth main parameter)', () => {
  /** Today's (pre-SPEC-296) call sequence for an eligible, green founder PR #7 with --merge. */
  const todaysFounderCalls = (w: LaneWorld): string[][] => [
    ['api', `repos/${REPO}/pulls/${FOUNDER_PR}`],
    ['api', `repos/${REPO}`],
    ['api', '--paginate', '--slurp', `repos/${REPO}/pulls/${FOUNDER_PR}/commits?per_page=100`],
    ['api', `repos/${REPO}/rules/branches/main`],
    ['api', '--paginate', '--slurp', `repos/${REPO}/commits/${w.founderHead}/check-runs?per_page=100`],
    ['api', '--paginate', '--slurp', `repos/${REPO}/commits/${w.founderHead}/statuses?per_page=100`],
    ['api', `repos/${REPO}/git/ref/heads/main`],
    ['api', '-X', 'PUT', `repos/${REPO}/pulls/${FOUNDER_PR}/merge`, '-f', `sha=${w.founderHead}`, '-f', 'merge_method=squash', '-f', `commit_title=chore(approve): SPEC-950 approved (#${FOUNDER_PR})`],
  ];

  let w: LaneWorld;
  beforeAll(() => {
    w = world();
    w.addFounderPr();
    w.squashFor.set(FOUNDER_PR, w.founderBase); // the founder merge's response is not read
    w.snapshot();
  });

  it('main(..., { lane: false }) and main with no fifth argument make exactly today\'s calls', () => {
    w.reset();
    w.setMain(w.founderBase);
    const a = run(w, ['--repo', REPO, '--pr', String(FOUNDER_PR), '--merge'], { lane: false });
    const callsA = w.ghCalls();
    w.reset();
    w.setMain(w.founderBase);
    const b = run(w, ['--repo', REPO, '--pr', String(FOUNDER_PR), '--merge'], 'none');
    expect(a.code).toBe(0);
    expect(b).toEqual(a);
    expect(w.ghCalls()).toEqual(callsA);
    expect(callsA.slice(0, 8)).toEqual(todaysFounderCalls(w));
    expect(callsA).toHaveLength(9); // + the audit comment
    expect(callsA.some(isList)).toBe(false);
  });

  const founderOutcome = (r: Ran): Record<string, unknown> | undefined => r.lines.find((l) => l.pr === FOUNDER_PR);
  const shared = (r: Ran): unknown => ({ ...founderOutcome(r) });

  it('a founder outcome is identical with the lane on, off and tripped; tripped still merges it and exits 1', () => {
    w.reset();
    const off = run(w, ['--repo', REPO, '--pr', String(FOUNDER_PR), '--merge'], { lane: false });
    w.reset();
    const on = run(w, ['--repo', REPO, '--pr', String(FOUNDER_PR), '--merge']);
    w.reset();
    const tripped = run(w, ['--repo', REPO, '--pr', String(FOUNDER_PR), '--merge'], { ...OPTS, readShare: () => ({ share: 0.14 }) });
    expect(founderOutcome(off)).toMatchObject({ decision: 'merged', headSha: w.founderHead });
    expect(shared(on)).toEqual(shared(off));
    expect(shared(tripped)).toEqual(shared(off));
    expect(off.code).toBe(0);
    expect(on.code).toBe(0);
    expect(tripped.code).toBe(1);
    expect(tripped.lines[0]).toMatchObject({ lane: 'tripped', error: true, reason: expect.stringContaining('0.14') });
    expect(w.writes().filter((c) => c.args[3]?.endsWith('/merge'))).toHaveLength(1);
  });

  it('an unknown repeat-fix share trips the lane (red)', () => {
    w.reset();
    const r = run(w, QUEUE, { ...OPTS, readShare: () => ({ share: undefined, reason: 'no fix commits' }) });
    expect(r.code).toBe(1);
    expect(r.lines[0]).toMatchObject({ lane: 'tripped', reason: expect.stringContaining('unknown') });
    expect(w.ghCalls().some(isList)).toBe(false);
  });

  it('two undone lane approvals trip the lane: exit 1, and an eligible founder PR still merges', () => {
    const t = world({ undoneTwice: true });
    t.addFounderPr();
    t.squashFor.set(FOUNDER_PR, t.founderBase);
    t.snapshot();
    const r = run(t, ['--repo', REPO, '--pr', String(FOUNDER_PR), '--merge']);
    expect(r.code).toBe(1);
    expect(r.lines[0]).toMatchObject({ lane: 'tripped', reason: expect.stringContaining('2 lane-merged approvals were undone') });
    expect(r.lines.find((l) => l.pr === FOUNDER_PR)).toMatchObject({ decision: 'merged' });
    expect(t.ghCalls().some(isList)).toBe(false);
  });

  it('DR-119 deprecated on the base: merges nothing, exits 0, and names why', () => {
    const d = world({ dr119: 'deprecated' });
    d.addLanePr(201, 0);
    d.snapshot();
    const r = run(d, QUEUE);
    expect(r.code).toBe(0);
    expect(r.lines).toEqual([{ lane: 'off', reason: expect.stringContaining('deprecated'), error: false }]);
    expect(d.writes()).toHaveLength(0);
    expect(d.ghCalls().some(isList)).toBe(false);
  });

  it('DR-119 unreadable on the base: exits 1', () => {
    const d = world({ dr119: null });
    d.snapshot();
    const r = run(d, QUEUE);
    expect(r.code).toBe(1);
    expect(r.lines[0]).toMatchObject({ lane: 'error', error: true });
    expect(d.writes()).toHaveLength(0);
  });

  it('another repository runs no lane: memory-fabric and others are off by name, with no read', () => {
    for (const repo of ['AIClarityAU/memory-fabric', 'someone/else']) {
      w.reset();
      const r = run(w, ['--repo', repo, '--queue']);
      expect(r.code).toBe(0);
      expect(r.lines[0]).toMatchObject({ lane: 'off' });
      expect(w.calls).toHaveLength(0);
    }
  });

  it('--queue without the lane is an argument error; main([--repo R]) still exits 2', () => {
    w.reset();
    expect(run(w, ['--repo', REPO, '--queue'], { lane: false }).code).toBe(2);
    expect(run(w, ['--repo', REPO], OPTS).code).toBe(2);
    expect(run(w, ['--repo', REPO, '--queue', '--pr', '7'], OPTS).code).toBe(2);
  });
});

// ─── 2.3 the queue ──────────────────────────────────────────────────────────

describe('task 2.3 (the queue: list, one fetch, object screen, in flight, update)', () => {
  it('no candidate in flight and three behind: updates only the oldest', () => {
    const w = world();
    w.addLanePr(201, 0);
    w.addLanePr(202, 1);
    w.addLanePr(203, 2);
    w.advanceMain();
    w.snapshot();
    const r = run(w, QUEUE);
    expect(r.code).toBe(0);
    expect(laneLines(r)).toEqual([expect.objectContaining({ decision: 'updated', pr: 201 })]);
    const writes = w.writes();
    expect(writes).toHaveLength(1);
    expect(writes[0].args).toEqual(['api', '-X', 'PUT', `repos/${REPO}/pulls/201/update-branch`, '-f', `expected_head_sha=${w.approvalHeads.get(0)}`]);
    // FR-14: the run stopped at its first actionable candidate.
    expect(callsFor(w, 202)).toHaveLength(0);
    expect(callsFor(w, 203)).toHaveLength(0);
    // Every survivor's head came in ONE fetch.
    const headFetches = w.calls.filter((c) => c.kind === 'git' && c.args[0] === 'fetch' && c.args.some((a) => a.includes(':refs/lane/head/')));
    expect(headFetches).toHaveLength(1);
    expect(headFetches[0].args.filter((a) => a.includes(':refs/lane/head/'))).toHaveLength(3);
  });

  it('one up-to-date candidate in flight (a check unfinished) writes nothing', () => {
    const w = world();
    w.addLanePr(201, 0, { checkRuns: [{ id: 1, name: 'test', status: 'in_progress', conclusion: null, app: { id: 15368, slug: 'github-actions' } }] });
    w.addLanePr(202, 1);
    w.snapshot();
    const r = run(w, QUEUE);
    expect(r.code).toBe(0);
    expect(laneLines(r)).toEqual([expect.objectContaining({ decision: 'in-flight', pr: 201 })]);
    expect(w.writes()).toHaveLength(0);
    expect(callsFor(w, 202)).toHaveLength(0);
  });

  it('a required check absent is in flight, not failing', () => {
    const w = world();
    w.addLanePr(201, 0, { checkRuns: [{ id: 3, name: 'lint', status: 'completed', conclusion: 'success', app: { id: 15368, slug: 'github-actions' } }] });
    w.snapshot();
    const r = run(w, QUEUE);
    expect(laneLines(r)).toEqual([expect.objectContaining({ decision: 'in-flight', reason: expect.stringContaining('test (required) absent') })]);
  });

  it('D1: unfinished 44 minutes after its commit is in flight; 46 minutes is stale, skipped by name, and the next is updated', () => {
    const pending = [{ id: 1, name: 'test', status: 'queued', conclusion: null, app: { id: 15368, slug: 'github-actions' } }];
    const w = world();
    w.addLanePr(202, 1); // behind once main advances
    const tip = w.advanceMain();
    w.addLanePr(201, 0, { head: w.approveOn(0, tip), parent: tip, checkRuns: pending }); // up to date
    w.snapshot();
    const at = (min: number): MainOpts => ({ ...OPTS, now: () => new Date(Date.parse('2026-12-04T00:00:00Z') + min * 60_000) });
    const fresh = run(w, QUEUE, at(44));
    expect(laneLines(fresh)).toEqual([expect.objectContaining({ decision: 'in-flight', pr: 201 })]);
    expect(w.writes()).toHaveLength(0);
    w.reset();
    const stale = run(w, QUEUE, at(46));
    expect(stale.code).toBe(0);
    expect(laneLines(stale)).toEqual([
      expect.objectContaining({ decision: 'skipped', pr: 201, reason: expect.stringContaining('checks unfinished after 45 minutes') }),
      expect.objectContaining({ decision: 'updated', pr: 202 }),
    ]);
  });

  it('a finished green candidate is merged, and the next is updated in the same run', () => {
    const w = world();
    const a = w.addLanePr(201, 0);
    w.addLanePr(202, 1);
    w.snapshot();
    const sq = w.squash(0, 201, w.base0, a.head);
    w.squashFor.set(201, sq);
    w.snapshot();
    const r = run(w, QUEUE);
    expect(r.code).toBe(0);
    expect(laneLines(r)).toEqual([
      expect.objectContaining({ decision: 'merged', pr: 201, squashSha: sq, recordPath: recordPathOf(0) }),
      expect.objectContaining({ decision: 'updated', pr: 202, baseSha: sq }),
    ]);
    const writes = w.writes().map((c) => c.args);
    expect(writes).toHaveLength(3); // merge, audit comment, update
    expect(isLaneMerge(writes[0])).toBe(true);
    expect(writes[1][3]).toBe(`repos/${REPO}/issues/201/comments`);
    expect(writes[1].join(' ')).toContain(recordPathOf(0));
    expect(writes[1].join(' ')).toContain('minspec-sdd[bot]');
    expect(writes[2][3]).toBe(`repos/${REPO}/pulls/202/update-branch`);
    // specNotApprovable ran on a tree materialised at the judged base, and it was removed.
    expect(w.calls.some((c) => c.kind === 'git' && c.args[0] === 'worktree' && c.args[1] === 'add')).toBe(true);
    expect(w.calls.some((c) => c.kind === 'git' && c.args[0] === 'worktree' && c.args[1] === 'remove')).toBe(true);
  });

  it('a behind candidate that fails a condition is skipped by name and the next is taken', () => {
    const w = world();
    w.addLanePr(201, 0, { comments: [{ body: 'over to you <!-- minspec-shepherd-handoff -->' }] });
    w.addLanePr(202, 1);
    w.advanceMain();
    w.snapshot();
    const r = run(w, QUEUE);
    expect(r.code).toBe(0);
    expect(laneLines(r)).toEqual([
      expect.objectContaining({ decision: 'skipped', pr: 201, reason: expect.stringMatching(/^item-3: .*hands this PR to the founder/) }),
      expect.objectContaining({ decision: 'updated', pr: 202 }),
    ]);
    expect(w.writes().map((c) => c.args[3])).toEqual([`repos/${REPO}/pulls/202/update-branch`]);
  });

  it('a held up-to-date pull request with pending checks is not counted as in flight', () => {
    const w = world();
    w.addLanePr(201, 0, { labels: ['ai-review:pass', 'hold:human'], checkRuns: [{ id: 1, name: 'test', status: 'in_progress', conclusion: null, app: { id: 15368, slug: 'github-actions' } }] });
    const b = w.addLanePr(202, 1);
    w.squashFor.set(202, w.squash(1, 202, w.base0, b.head));
    w.snapshot();
    const r = run(w, QUEUE);
    expect(laneLines(r)).toEqual([expect.objectContaining({ decision: 'merged', pr: 202 })]);
    expect(callsFor(w, 201)).toHaveLength(0);
  });

  it('a bot pull request that is not an approval is dropped by the object screen with no API call', () => {
    const w = world();
    const code = w.commit(w.base0, { 'src/x.ts': 'export const x = 1;\n' }, 'feat: code');
    w.addLanePr(199, 0, { head: code });
    w.addLanePr(201, 0);
    w.advanceMain();
    w.snapshot();
    const r = run(w, QUEUE);
    expect(laneLines(r)).toEqual([expect.objectContaining({ decision: 'updated', pr: 201 })]);
    expect(callsFor(w, 199)).toHaveLength(0);
  });

  it('an approval-shaped pull request failing an object guard is skipped by name with no API call', () => {
    const w = world();
    const extra = w.commit(w.approvalHeads.get(0) as string, { 'notes.md': 'x\n' }, 'more');
    w.addLanePr(201, 0, { head: extra });
    w.addLanePr(202, 1);
    w.advanceMain();
    w.snapshot();
    const r = run(w, QUEUE);
    expect(laneLines(r)).toEqual([
      expect.objectContaining({ decision: 'skipped', pr: 201, reason: expect.stringMatching(/^item-4: /) }),
      expect.objectContaining({ decision: 'updated', pr: 202 }),
    ]);
    expect(callsFor(w, 201)).toHaveLength(0);
  });

  describe('AC-11 call counts (with a two-page list)', () => {
    const filler = (w: LaneWorld, count: number): void => {
      for (let n = 1000; n < 1000 + count; n++) w.addLanePr(n, 0, { type: 'User', login: 'harvest316', authorLogin: 'harvest316', headRef: `f/${n}` });
    };
    const twoPages = (w: LaneWorld): void => {
      // Page 1 holds 100 items; page 2 the rest.
      w.overrides.push((route) => {
        const m = route.match(/pulls\?state=open&sort=created&direction=asc&per_page=100&page=(\d+)$/);
        if (!m) return undefined;
        const all = (w as unknown as { pulls: { number: number }[] }).pulls;
        const page = Number(m[1]);
        const slice = all.slice((page - 1) * 100, page * 100);
        return JSON.stringify(slice.map((p) => (w as unknown as { pullJson(x: unknown): unknown }).pullJson(p)));
      });
    };

    it('no candidate: at most 4 core calls beyond the lane-off run', () => {
      const w = world();
      w.addFounderPr();
      filler(w, 120);
      twoPages(w);
      w.squashFor.set(FOUNDER_PR, w.founderBase);
      w.snapshot();
      const argv = ['--repo', REPO, '--pr', String(FOUNDER_PR), '--merge'];
      run(w, argv, { lane: false });
      const off = w.ghCalls().length;
      w.reset();
      const r = run(w, argv);
      expect(r.code).toBe(0);
      const on = w.ghCalls();
      expect(on.filter(isList)).toHaveLength(2);
      expect(on.length - off).toBeLessThanOrEqual(4);
    });

    it('one candidate judged to the merge: at most 40 core calls beyond the lane-off run', () => {
      const w = world();
      w.addFounderPr();
      filler(w, 120);
      const a = w.addLanePr(201, 0);
      twoPages(w);
      w.squashFor.set(FOUNDER_PR, w.founderBase);
      w.squashFor.set(201, w.squash(0, 201, w.base0, a.head));
      w.snapshot();
      const argv = ['--repo', REPO, '--pr', String(FOUNDER_PR), '--merge'];
      run(w, argv, { lane: false });
      const off = w.ghCalls().length;
      w.reset();
      const r = run(w, argv);
      expect(laneLines(r)).toEqual([expect.objectContaining({ decision: 'merged', pr: 201 })]);
      expect(w.ghCalls().length - off).toBeLessThanOrEqual(40);
    });
  });
});

// ─── 2.4 merge, verify, audit, and the merge race ───────────────────────────

describe('task 2.4 (merge, verify, audit, and the merge race)', () => {
  let w: LaneWorld;
  let head: string;
  let good: string;
  beforeAll(() => {
    w = world({ specs: [0] });
    head = w.addLanePr(201, 0).head;
    good = w.squash(0, 201, w.base0, head);
    w.snapshot();
  });
  const prep = (squash: string): void => {
    w.reset();
    w.squashFor.set(201, squash);
    w.overrides = [];
  };

  it('the merge call carries sha=<judged head>, squash, the (#n) title and the trailer; never --admin', () => {
    prep(good);
    const r = run(w, QUEUE);
    expect(r.code).toBe(0);
    const merge = w.writes().find((c) => c.args[3]?.endsWith('/merge'));
    expect(merge?.args).toContain(`sha=${head}`);
    expect(merge?.args).toContain('merge_method=squash');
    expect(merge?.args.find((a) => a.startsWith('commit_title='))).toMatch(/\(#201\)$/);
    expect(merge?.args.find((a) => a.startsWith('commit_message='))).toContain(`${LANE_TRAILER}: ${head}`);
    expect(merge?.args.join(' ')).not.toMatch(/--admin|auto.?merge/i);
  });

  it('a base that moved after judging makes no merge call (waiting, green)', () => {
    prep(good);
    w.overrides = [(route) => (route === `repos/${REPO}/git/ref/heads/main` ? JSON.stringify({ object: { sha: 'f'.repeat(40) } }) : undefined)];
    const r = run(w, QUEUE);
    expect(r.code).toBe(0);
    expect(laneLines(r)).toEqual([expect.objectContaining({ decision: 'waiting', reason: expect.stringContaining('item-11') })]);
    expect(w.writes()).toHaveLength(0);
  });

  it.each([
    ['the wrong first parent', 'parent'],
    ['a third path', 'third'],
  ])('a squash with %s is red and comments naming both shas', (_n, kind) => {
    const bad = kind === 'parent' ? w.squash(0, 201, w.base0, head, {}, w.contentHeads.get(contentPrOf(0))) : w.squash(0, 201, w.base0, head, { 'stray.md': 'x\n' });
    prep(bad);
    const r = run(w, QUEUE);
    expect(r.code).toBe(1);
    expect(laneLines(r)).toEqual([expect.objectContaining({ decision: 'error', squashSha: bad, error: true })]);
    const comments = w.writes().filter((c) => c.args[3]?.endsWith('/comments'));
    expect(comments).toHaveLength(1);
    expect(comments[0].args.join(' ')).toContain(bad);
    expect(comments[0].args.join(' ')).toContain(head);
  });

  it('a failed audit comment is red', () => {
    prep(good);
    w.overrides = [(route, args) => {
      if (route === `repos/${REPO}/issues/201/comments` && args.includes('POST')) throw new Error('HTTP 502');
      return undefined;
    }];
    const r = run(w, QUEUE);
    expect(r.code).toBe(1);
    expect(laneLines(r)).toEqual([expect.objectContaining({ decision: 'error', error: true })]);
  });

  it('a non-2xx merge whose re-read shows this lane\'s trailer and head is already-merged: green, no comment', () => {
    prep(good);
    w.overrides = [(route, args) => {
      if (route === `repos/${REPO}/pulls/201/merge`) {
        w.setMain(good);
        throw new Error('gh: Pull Request is not mergeable (HTTP 405)');
      }
      if (route === `repos/${REPO}/pulls/201` && !args.includes('-X') && w.calls.some((c) => c.args.some((a) => a.endsWith('/pulls/201/merge')))) {
        return JSON.stringify({ number: 201, merged: true, merge_commit_sha: good, head: { sha: head } });
      }
      return undefined;
    }];
    const r = run(w, QUEUE);
    expect(r.code).toBe(0);
    expect(laneLines(r)).toEqual([expect.objectContaining({ decision: 'already-merged', squashSha: good })]);
    expect(w.writes().filter((c) => c.args[3]?.endsWith('/comments'))).toHaveLength(0);
  });

  it('any other non-2xx merge is red', () => {
    prep(good);
    w.overrides = [(route) => {
      if (route === `repos/${REPO}/pulls/201/merge`) throw new Error('gh: Base branch was modified (HTTP 409)');
      return undefined;
    }];
    const r = run(w, QUEUE);
    expect(r.code).toBe(1);
    expect(laneLines(r)).toEqual([expect.objectContaining({ decision: 'error', reason: expect.stringContaining('409') })]);
    expect(w.writes().filter((c) => c.args[3]?.endsWith('/comments'))).toHaveLength(0);
  });

  it('a rehearsal (no --merge) reports would-merge and writes nothing', () => {
    prep(good);
    w.overrides = [(_r, args) => {
      if (args.includes('-X')) throw new Error('a write in a rehearsal');
      return undefined;
    }];
    const r = run(w, ['--repo', REPO, '--queue']);
    expect(r.code).toBe(0);
    expect(laneLines(r)).toEqual([expect.objectContaining({ decision: 'would-merge', pr: 201 })]);
    expect(w.writes()).toHaveLength(0);
  });
});

// ─── 2.5 update, refusal, close and pinned delete, the update race; AC-7 sweep ─

describe('task 2.5 (update, refusal, close and pinned delete, and the update race)', () => {
  let w: LaneWorld;
  beforeAll(() => {
    w = world();
    w.addLanePr(201, 0);
    w.addLanePr(202, 1);
    w.advanceMain();
    w.snapshot();
  });
  const refuse = (status: number, message: string, once = true): void => {
    let n = 0;
    w.overrides = [(route) => {
      if (route.endsWith('/update-branch') && (!once || n++ === 0)) {
        const e = new Error(`gh: ${message} (HTTP ${status})`) as Error & { stderr: string };
        e.stderr = `gh: ${message} (HTTP ${status})\n`;
        throw e;
      }
      return undefined;
    }];
  };
  const ALLOW: MainOpts = { ...OPTS, updateAllowlist: ['Resource not accessible by integration'] };

  it('an allowlisted refusal comments, closes, deletes the branch pinned to the judged head, and takes the next', () => {
    w.reset();
    refuse(403, 'Resource not accessible by integration');
    const r = run(w, QUEUE, ALLOW);
    expect(r.code).toBe(0);
    expect(laneLines(r)).toEqual([
      expect.objectContaining({ decision: 'closed', pr: 201 }),
      expect.objectContaining({ decision: 'updated', pr: 202 }),
    ]);
    const writes = w.writes().map((c) => c.args.slice(2, 4).join(' '));
    expect(writes).toEqual([
      `PUT repos/${REPO}/pulls/201/update-branch`,
      `POST repos/${REPO}/issues/201/comments`,
      `PATCH repos/${REPO}/pulls/201`,
      `DELETE repos/${REPO}/git/refs/heads/dlg-approve/spec-900`,
      `PUT repos/${REPO}/pulls/202/update-branch`,
    ]);
  });

  it('a branch ref that moved deletes nothing and is red', () => {
    w.reset();
    refuse(403, 'Resource not accessible by integration');
    w.overrides.push((route) => (route.endsWith('/git/ref/heads/dlg-approve/spec-900') ? JSON.stringify({ object: { sha: 'e'.repeat(40) } }) : undefined));
    const r = run(w, QUEUE, ALLOW);
    expect(r.code).toBe(1);
    expect(w.writes().some((c) => c.args.includes('DELETE'))).toBe(false);
    expect(w.writes().some((c) => c.args.some((a) => a.endsWith('/pulls/202/update-branch')))).toBe(false);
  });

  it('the shipped allowlist is empty: the same refusal closes nothing and is red', () => {
    w.reset();
    refuse(403, 'Resource not accessible by integration');
    const r = run(w, QUEUE);
    expect(r.code).toBe(1);
    expect(w.writes().map((c) => c.args[2])).toEqual(['PUT']);
  });

  it.each([
    [401, 'Bad credentials'],
    [502, 'Server Error'],
    [403, 'API rate limit exceeded for installation'],
    [422, 'Something nobody has seen before'],
  ])('a %i (%s) closes nothing and is red', (status, message) => {
    w.reset();
    refuse(status, message);
    const r = run(w, QUEUE, ALLOW);
    expect(r.code).toBe(1);
    expect(w.writes().map((c) => c.args[2])).toEqual(['PUT']);
  });

  it('a non-2xx whose re-read shows a new head containing the base is updated-elsewhere: green', () => {
    w.reset();
    const tip = w.remote['refs/heads/main'];
    const newHead = w.commit(tip, { [specPathOf(0)]: 'merged in\n' }, 'Merge main into dlg-approve/spec-900');
    refuse(422, 'expected head sha didn’t match current head ref');
    let reread = false;
    w.overrides.push((route, args) => {
      if (route === `repos/${REPO}/pulls/201` && !args.includes('-X') && w.calls.some((c) => c.args.some((a) => a.endsWith('/pulls/201/update-branch')))) {
        reread = true;
        w.remote['refs/pull/201/head'] = newHead;
        return JSON.stringify({ number: 201, head: { sha: newHead } });
      }
      return undefined;
    });
    const r = run(w, QUEUE);
    expect(reread).toBe(true);
    expect(r.code).toBe(0);
    expect(laneLines(r)).toEqual([expect.objectContaining({ decision: 'updated-elsewhere', pr: 201 })]);
  });

  it('a conflict is skipped by name and the next is taken', () => {
    w.reset();
    refuse(422, 'merge conflict between base and head');
    const r = run(w, QUEUE);
    expect(r.code).toBe(0);
    expect(laneLines(r)).toEqual([
      expect.objectContaining({ decision: 'skipped', pr: 201, reason: expect.stringContaining('merge conflict') }),
      expect.objectContaining({ decision: 'updated', pr: 202 }),
    ]);
  });

  it('an empty token refuses before any write (red)', () => {
    w.reset();
    w.overrides = [];
    const r = run(w, QUEUE, OPTS, { ...FOUNDER_ENV, GH_TOKEN: '' });
    expect(r.code).toBe(1);
    expect(w.writes()).toHaveLength(0);
  });
});

describe('AC-7 sweep: every lane read and write, failed in turn, exits non-zero and writes nothing after', () => {
  // The merge-then-update run touches every lane read and write but the refusal path's.
  const w = new LaneWorld();
  worlds.push(w);
  const a = w.addLanePr(201, 0);
  w.addLanePr(202, 1);
  w.squashFor.set(201, w.squash(0, 201, w.base0, a.head));
  w.snapshot();
  w.reset();
  const happy = run(w, QUEUE);
  const total = w.calls.length;
  const exempt = new Set(
    w.calls
      // Not reads the lane decides on, each swallowed by a section-1 dependency on purpose:
      // gatherReviewEvidence's /contents/ read feeds `artifactAtHead`, which item 9 never
      // reads (it reads the spec from the git object); content-pr.ts treats an unreadable
      // `git show` as "changed here", which can only name a DIFFERENT content PR, and item 9
      // then refuses unless that PR's own verdict and hash match the record.
      .filter((c) => (c.kind === 'gh' && c.args.some((x) => x.includes('/contents/'))) || (c.kind === 'git' && c.args[0] === 'show'))
      .map((c) => c.seq),
  );
  const cases = Array.from({ length: total }, (_, i) => i + 1).filter((k) => !exempt.has(k));

  it('the happy run merged and updated (so the sweep covers both)', () => {
    expect(happy.code).toBe(0);
    expect(laneLines(happy).map((l) => l.decision)).toEqual(['merged', 'updated']);
    expect(cases.length).toBeGreaterThan(40);
  });

  it.each(cases)('failing call %i', (k) => {
    w.reset();
    w.failAt = k;
    const r = run(w, QUEUE);
    const failed = w.calls.find((c) => c.seq === k);
    expect(failed, `call ${k} was reached`).toBeDefined();
    expect(r.code, `call ${k} (${failed?.kind} ${failed?.args.join(' ').slice(0, 120)}) must turn the run red`).toBe(1);
    expect(w.writes().filter((c) => c.seq > k)).toEqual([]);
  });
});
