/**
 * T0 - the delegated-approval lane's tripwire count (SPEC-296 FR-12, FR-13, AC-9; tasks.md
 * task 1.8). Every case is a real first-parent history built in a throwaway repository.
 *
 * A lane merge is a first-parent commit carrying the `Delegated-Approval-Lane:` trailer. It
 * is undone by a later commit in the 30-day window that reverts it or touches its record and
 * leaves no valid approval for that spec id anywhere under `.minspec/approvals/`.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { LANE_TRAILER, TRIPWIRE_UNDONE_MAX, countUndoneLaneApprovals } from '../../../scripts/lib/delegated-approval-lane';
import { Repo, record, specText } from './helpers/lane-fixture';
import { useShellTimeout } from './helpers/shell-timeout';

useShellTimeout();

const NOW = new Date('2026-12-04T12:00:00Z');
const LANE_DAY = '2026-11-20T10:00:00Z';
const RECENT = '2026-12-01T10:00:00Z';
const OLD_LANE = '2026-09-01T10:00:00Z';
const OLD = '2026-10-01T10:00:00Z'; // 64 days before NOW

const S = (n: number, project = 'minspec'): string => `specs/${project}/SPEC-${n}-fx/requirements.md`;
const R = (n: number, project = 'minspec'): string => `.minspec/approvals/${S(n, project)}.json`;
const draft = (n: number): string => specText({ id: `SPEC-${n}` });
const planning = (n: number): string => specText({ id: `SPEC-${n}`, status: 'planning', plan: 'in-progress' });
const rec = (n: number, over: Record<string, unknown> = {}, project = 'minspec'): string => record(draft(n), over, S(n, project));

const repos: Repo[] = [];
afterEach(() => {
  for (const r of repos.splice(0)) r.cleanup();
});

function start(): { repo: Repo; seed: string } {
  const repo = new Repo();
  repos.push(repo);
  const seed = repo.commit(null, { [S(900)]: draft(900), [S(901)]: draft(901) }, 'seed', { date: '2026-08-01T00:00:00Z' });
  return { repo, seed };
}

const laneSubject = (n: number): string => `Approve SPEC-${n} (#${n + 1000})`;

/** A lane merge on the main line: the spec flipped, its record added, and the trailer. */
function laneMerge(repo: Repo, parent: string, n: number, date = LANE_DAY): string {
  const msg = `${laneSubject(n)}\n\nLands the delegated approval record.\n\n${LANE_TRAILER}: ${'a'.repeat(40)}`;
  return repo.commit(parent, { [S(n)]: planning(n), [R(n)]: rec(n) }, msg, { date });
}

const count = (repo: Repo, base: string) => countUndoneLaneApprovals(repo.git, base, NOW);

describe('task 1.8 (tripwire count, AC-9)', () => {
  it('a delegated re-approval over a lane record counts 0', () => {
    const { repo, seed } = start();
    const l = laneMerge(repo, seed, 900);
    const w = repo.commit(l, { [R(900)]: rec(900, { approvedAt: '2026-12-01T00:00:00.000Z' }) }, 're-approve (#2001)', { date: RECENT });
    expect(count(repo, w)).toEqual({ ok: true, count: 0, tripped: false, undone: [] });
  });

  it('a founder re-approval over a lane record counts 0', () => {
    const { repo, seed } = start();
    const l = laneMerge(repo, seed, 900);
    const founder = JSON.parse(rec(900, { approvedBy: 'founder@example.invalid' })) as Record<string, unknown>;
    for (const k of ['actor', 'basis', 'act', 'author', 'verdictBy']) delete founder[k];
    const w = repo.commit(l, { [R(900)]: JSON.stringify(founder, null, 2) }, 'Approve SPEC-900 by hand (#2002)', { date: RECENT });
    expect(count(repo, w)).toMatchObject({ ok: true, count: 0 });
  });

  it('a layout move (record and spec together under the same spec id) counts 0', () => {
    const { repo, seed } = start();
    const l = laneMerge(repo, seed, 900);
    const w = repo.commit(
      l,
      { [S(900)]: null, [R(900)]: null, [S(900, 'core')]: planning(900), [R(900, 'core')]: rec(900, {}, 'core') },
      'chore: move specs (#2003)',
      { date: RECENT },
    );
    expect(count(repo, w)).toMatchObject({ ok: true, count: 0 });
  });

  it('a deletion counts 1, and one undone does not trip', () => {
    const { repo, seed } = start();
    const l = laneMerge(repo, seed, 900);
    const w = repo.commit(l, { [R(900)]: null }, 'chore: drop a record (#2004)', { date: RECENT });
    expect(count(repo, w)).toEqual({ ok: true, count: 1, tripped: false, undone: [{ merge: l, by: w, specId: 'SPEC-900' }] });
  });

  it('a revert that also deletes counts 1, not 2', () => {
    const { repo, seed } = start();
    const l = laneMerge(repo, seed, 900);
    const w = repo.commit(l, { [S(900)]: draft(900), [R(900)]: null }, `Revert "${laneSubject(900)}"\n\nThis reverts commit ${l}.`, { date: RECENT });
    expect(count(repo, w)).toMatchObject({ ok: true, count: 1, undone: [{ merge: l, by: w }] });
  });

  it('a revert named only by its subject, leaving the record but the spec back at specifying, counts 1', () => {
    const { repo, seed } = start();
    const l = laneMerge(repo, seed, 900);
    const w = repo.commit(l, { [S(900)]: draft(900) }, `Revert "${laneSubject(900)}"`, { date: RECENT });
    expect(count(repo, w)).toMatchObject({ ok: true, count: 1, undone: [{ merge: l, by: w }] });
  });

  it('a founder-merged record (no trailer) deleted counts 0', () => {
    const { repo, seed } = start();
    const f = repo.commit(seed, { [S(900)]: planning(900), [R(900)]: rec(900) }, laneSubject(900), { date: LANE_DAY });
    const w = repo.commit(f, { [R(900)]: null }, 'chore: drop a record (#2005)', { date: RECENT });
    expect(count(repo, w)).toMatchObject({ ok: true, count: 0 });
  });

  it(`two distinct undone approvals trip (max ${TRIPWIRE_UNDONE_MAX})`, () => {
    const { repo, seed } = start();
    const l1 = laneMerge(repo, seed, 900);
    const l2 = laneMerge(repo, l1, 901);
    const w = repo.commit(l2, { [R(900)]: null, [R(901)]: null }, 'chore: drop two records (#2006)', { date: RECENT });
    const c = count(repo, w);
    expect(c).toMatchObject({ ok: true, count: 2, tripped: true });
  });

  it('two undone older than 30 days do not count', () => {
    const { repo, seed } = start();
    const l1 = laneMerge(repo, seed, 900, OLD_LANE);
    const l2 = laneMerge(repo, l1, 901, OLD_LANE);
    const w = repo.commit(l2, { [R(900)]: null, [R(901)]: null }, 'chore: drop two records (#2007)', { date: OLD });
    expect(count(repo, w)).toMatchObject({ ok: true, count: 0, tripped: false });
  });

  it('a shallow clone is an error', () => {
    const { repo, seed } = start();
    const l = laneMerge(repo, seed, 900);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-shallow-'));
    try {
      execFileSync('git', ['clone', '-q', '--depth', '1', `file://${repo.dir}`, dir], { stdio: 'ignore' });
      const git = (args: readonly string[]) => execFileSync('git', args as string[], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
      expect(countUndoneLaneApprovals(git, l, NOW)).toMatchObject({ ok: false, reason: expect.stringMatching(/shallow/) });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an unreadable base is an error, never a zero', () => {
    const { repo } = start();
    expect(count(repo, 'f'.repeat(40))).toMatchObject({ ok: false });
    expect(count(repo, 'not-a-sha')).toMatchObject({ ok: false });
  });

  it('a spec removed with its record counts 1', () => {
    const { repo, seed } = start();
    const l = laneMerge(repo, seed, 900);
    const w = repo.commit(l, { [S(900)]: null, [R(900)]: null }, 'chore: remove SPEC-900 (#2008)', { date: RECENT });
    expect(count(repo, w)).toMatchObject({ ok: true, count: 1 });
  });

  it('a spec edited later without its record counts 0', () => {
    const { repo, seed } = start();
    const l = laneMerge(repo, seed, 900);
    const w = repo.commit(l, { [S(900)]: specText({ id: 'SPEC-900', status: 'specifying', body: 'Rewritten.' }) }, 'docs: edit (#2009)', { date: RECENT });
    expect(count(repo, w)).toMatchObject({ ok: true, count: 0 });
  });

  it('a record re-written so it no longer parses counts 1', () => {
    const { repo, seed } = start();
    const l = laneMerge(repo, seed, 900);
    const w = repo.commit(l, { [R(900)]: '{ not json' }, 'chore: corrupt (#2010)', { date: RECENT });
    expect(count(repo, w)).toMatchObject({ ok: true, count: 1 });
  });
});
