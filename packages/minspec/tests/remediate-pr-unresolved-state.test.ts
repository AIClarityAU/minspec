/**
 * T3 — an UNRESOLVED merge state is never read as healthy (#1705, invariant 2).
 *
 * Runs the real remediate-pr.sh (--dry-run) against a stub `gh` and a real, local,
 * throwaway git origin: no network, no claude. #1803 already gave UNKNOWN its own
 * classifier token; this file covers what was left — bounded re-polling, an unresolved
 * `mergeable` on its own, and the local-git second witness for BEHIND.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Each case builds a real git repo and runs the script; the 5s default is too tight.
vi.setConfig({ testTimeout: 60_000 });

const SCRIPTS = path.resolve(__dirname, '../../../scripts');
const SCRIPT = path.join(SCRIPTS, 'remediate-pr.sh');
const BRANCH = 'agent/issue-1705';

const tmps: string[] = [];
afterEach(() => {
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

type Read = [mergeable: string, mergeState: string];

/** Run the sweep; `reads[i]` answers the i-th `gh pr view`, the last one repeats. */
function sweep(reads: Read[], opts: { behind: boolean; pushBranch?: boolean }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unresolved-'));
  tmps.push(root);
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.invalid',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.invalid',
  };
  // A git hook running the suite exports these; they would redirect git at the real repo.
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, stdio: 'pipe' });

  git(root, 'init', '-q', '--bare', origin);
  git(root, 'init', '-q', work);
  git(work, 'remote', 'add', 'origin', origin);
  git(work, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  git(work, 'commit', '-q', '--allow-empty', '-m', 'pr work');
  if (opts.pushBranch !== false) git(work, 'push', '-q', 'origin', `HEAD:refs/heads/${BRANCH}`);
  if (opts.behind) {
    git(work, 'checkout', '-q', '--detach', 'HEAD~1');
    git(work, 'commit', '-q', '--allow-empty', '-m', 'main moved');
    git(work, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  }

  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  reads.forEach(([mergeable, mergeStateStatus], i) => {
    fs.writeFileSync(
      path.join(root, `read-${i + 1}.json`),
      JSON.stringify({
        number: 1,
        state: 'OPEN',
        isDraft: false,
        headRefName: BRANCH,
        headRepository: { name: 'minspec' },
        headRepositoryOwner: { login: 'AIClarityAU' },
        mergeable,
        mergeStateStatus,
        labels: [],
        statusCheckRollup: [],
        title: 't',
        author: { login: 'x' },
      }),
    );
  });
  fs.writeFileSync(
    path.join(bin, 'gh'),
    [
      '#!/usr/bin/env bash',
      `n=$(( $(cat "${root}/count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "${root}/count"`,
      `(( n > ${reads.length} )) && n=${reads.length}`,
      `cat "${root}/read-$n.json"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );

  const run = spawnSync('bash', [SCRIPT, '1', '--dry-run'], {
    cwd: work,
    encoding: 'utf-8',
    stdio: 'pipe',
    env: {
      ...env,
      PATH: `${bin}:${env.PATH}`,
      MINSPEC_CLAIM_OFF: '1',
      MINSPEC_REPO: 'AIClarityAU/minspec',
      MINSPEC_REMEDIATE_UNKNOWN_RETRY_SLEEP: '0',
    },
  });
  expect(run.status, run.stderr).toBe(0);
  const out = run.stdout + run.stderr;
  const action = /→ (\S+)$/m.exec(run.stdout)?.[1];
  return { out, action, reads: Number(fs.readFileSync(path.join(root, 'count'), 'utf-8')) };
}

const COLD: Read = ['UNKNOWN', 'UNKNOWN'];

describe('remediate-pr.sh: bounded poll until the merge state resolves (#1705)', () => {
  it('keeps re-reading past one cold retry and acts on the resolved state', () => {
    const r = sweep([COLD, COLD, ['MERGEABLE', 'BEHIND']], { behind: false });
    expect(r.action).toBe('rebase-only');
    expect(r.reads).toBe(3);
  });

  it('is bounded: a state that never resolves stops after 1 read + 3 re-polls', () => {
    const r = sweep([COLD], { behind: false });
    expect(r.reads).toBe(4);
    expect(r.action).toBe('retry-unknown');
  });

  it('does not re-poll a state that is already resolved', () => {
    const r = sweep([['MERGEABLE', 'CLEAN']], { behind: false });
    expect(r.reads).toBe(1);
    expect(r.action).toBe('skip-clean');
  });
});

describe('remediate-pr.sh: local git is a second witness for BEHIND (#1705)', () => {
  it('a never-resolving state on a branch missing origin/main → rebase-only', () => {
    expect(sweep([COLD], { behind: true }).action).toBe('rebase-only');
  });

  it('a branch that contains origin/main stays unresolved, never clean', () => {
    expect(sweep([COLD], { behind: false }).action).toBe('retry-unknown');
  });

  it('a witness that cannot be read says so and stays unresolved', () => {
    const r = sweep([COLD], { behind: true, pushBranch: false });
    expect(r.action).toBe('retry-unknown');
    expect(r.out).toContain('local BEHIND check could not run');
  });
});

describe('an unresolved `mergeable` alone is not a health claim (#1705)', () => {
  const classify = (mergeable: string, state: string) =>
    execFileSync('bash', [SCRIPT, '--classify', BRANCH, mergeable, state, '', 'no', 'no'], {
      encoding: 'utf-8',
    }).trim();

  it.each(['CLEAN', 'BLOCKED', 'UNSTABLE'])('mergeable=UNKNOWN state=%s → retry-unknown', (state) => {
    expect(classify('UNKNOWN', state)).toBe('retry-unknown');
  });

  it('a known BEHIND is still actionable', () => {
    expect(classify('UNKNOWN', 'BEHIND')).toBe('rebase-only');
  });
});
