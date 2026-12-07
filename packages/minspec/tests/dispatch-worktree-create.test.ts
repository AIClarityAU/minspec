/**
 * SPEC-384 AC-1 (#3909): the dispatcher's REAL worktree-creation step, not a hand-typed
 * `git worktree add`. The holder check and the creation block are cut out of
 * scripts/dispatch-issue.sh as they are and run against real repositories in a tmpdir,
 * with the claim stubbed as won and no agent started.
 *
 * Without the holder check, the creation block dies with git's rc=128 "already used by
 * worktree" (the drain's #3909 failure). With it, a dead owner's dirty worktree is reused
 * with every byte kept, and with no holder the new/existing/track adds run as before.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { useShellTimeout } from './helpers/shell-timeout';

useShellTimeout();

const SCRIPTS = path.resolve(__dirname, '../../../scripts');
const BRANCH_LIB = path.join(SCRIPTS, 'lib/issue-branch.sh');
const WT_LIB = path.join(SCRIPTS, 'lib/agent-worktree.sh');
const src = fs.readFileSync(path.join(SCRIPTS, 'dispatch-issue.sh'), 'utf-8');
const BR = 'agent/issue-7';

function cut(fromNeedle: string, toNeedle: string): string {
  const from = src.indexOf(fromNeedle);
  const to = src.indexOf(toNeedle, from);
  expect(from, fromNeedle).toBeGreaterThan(-1);
  expect(to, toNeedle).toBeGreaterThan(from);
  return src.slice(from, to);
}
/** From the holder check to the point of no return (exclusive). */
const HOLDER_BLOCK = cut('HOLDER_WITNESS="claim"', '\nDISPATCH_CLAIMED=1\n');
/** From the point of no return through the worktree pin, up to the running label. */
const CREATE_BLOCK = cut('\nDISPATCH_CLAIMED=1\n', '# Label as running');

let tmp: string, origin: string, repo: string, base: string, holder: string, fresh: string;

function git(cwd: string, ...a: string[]): string {
  const r = spawnSync('git', a, { cwd, encoding: 'utf-8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
function commit(cwd: string, file: string) {
  fs.writeFileSync(path.join(cwd, file), file);
  git(cwd, 'add', file);
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', file);
}
/** Runs the cut blocks as dispatch-issue.sh does: set -euo pipefail, the claim won. */
function dispatch(blocks: string[], pre = '') {
  const script = [
    'set -euo pipefail',
    `source "${BRANCH_LIB}"`,
    `source "${WT_LIB}"`,
    `ISSUE=7 BRANCH=${BR} REPO_ROOT="${repo}" WORKTREE_BASE="${base}"`,
    'DISPATCH_CLAIMED=0',
    'exit_declined() { echo DECLINED; exit 75; }',
    // The session this run would be: a fresh claim-unique path (D11/INV-7).
    'lease_worktree_path() { printf \'%s/issue-%s-sid-333-444\' "$WORKTREE_BASE" "$1"; }',
    pre,
    ...blocks,
    'echo "CREATED WORKTREE=$WORKTREE PINNED=$AGENT_WORKTREE"',
  ].join('\n');
  return spawnSync('bash', ['-c', script], { encoding: 'utf-8', env: { ...process.env, MINSPEC_CLAIM_OFF: '0' } });
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-create-')));
  origin = path.join(tmp, 'origin.git');
  repo = path.join(tmp, 'repo');
  base = path.join(tmp, 'minspec-agent');
  fs.mkdirSync(base);
  holder = path.join(base, 'issue-7-sid-111-222');
  fresh = path.join(base, 'issue-7-sid-333-444');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  git(tmp, 'clone', '-q', origin, repo);
  git(repo, 'checkout', '-q', '-b', 'main');
  commit(repo, 'base');
  git(repo, 'push', '-q', 'origin', 'main');
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('AC-1: a dead owner\'s worktree still holds agent/issue-N', () => {
  beforeEach(() => {
    git(repo, 'worktree', 'add', '-q', '-b', BR, holder, 'origin/main');
    commit(holder, 'earlier-work');
    fs.writeFileSync(path.join(holder, 'earlier-work'), 'modified, unsaved');
    fs.writeFileSync(path.join(holder, 'untracked.txt'), 'untracked');
  });

  it('the creation step alone (no holder check) fails with git\'s rc=128, the #3909 failure', () => {
    const r = dispatch([CREATE_BLOCK], 'HOLDER_ACTION=none HOLDER_PATH=""');
    expect(r.status).toBe(128);
    expect(r.stderr).toContain(`'${BR}' is already used by worktree at '${holder}'`);
  });

  it('with the holder check, the dead owner\'s worktree is reused in place, every byte kept, nothing added', () => {
    const head = git(holder, 'rev-parse', 'HEAD');
    const r = dispatch([HOLDER_BLOCK, CREATE_BLOCK]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`CREATED WORKTREE=${holder} PINNED=${holder}`);
    expect(r.stdout).toMatch(/recovered/);
    expect(fs.existsSync(fresh), 'no second worktree was added').toBe(false);
    expect(git(holder, 'rev-parse', 'HEAD')).toBe(head);
    expect(fs.readFileSync(path.join(holder, 'earlier-work'), 'utf-8')).toBe('modified, unsaved');
    expect(fs.readFileSync(path.join(holder, 'untracked.txt'), 'utf-8')).toBe('untracked');
    expect(git(holder, 'branch', '--show-current')).toBe(BR);
  });

  it('a holder that cannot be reused declines before the point of no return, with no add', () => {
    git(repo, 'worktree', 'lock', holder);
    const r = dispatch([HOLDER_BLOCK, CREATE_BLOCK]);
    expect(r.status).toBe(75);
    expect(r.stdout).toMatch(/Standing down on #7 - deferred/);
    expect(r.stdout).not.toContain('CREATED');
    expect(fs.existsSync(fresh)).toBe(false);
    expect(fs.readFileSync(path.join(holder, 'earlier-work'), 'utf-8')).toBe('modified, unsaved');
  });

  it('a newer copy on origin that overlaps unsaved work declines, and the holder is untouched', () => {
    git(holder, 'push', '-q', 'origin', BR);
    const other = path.join(tmp, 'other');
    git(tmp, 'clone', '-q', '-b', BR, origin, other);
    fs.writeFileSync(path.join(other, 'earlier-work'), 'theirs');
    git(other, 'add', 'earlier-work');
    git(other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'newer');
    git(other, 'push', '-q', 'origin', BR);
    const head = git(holder, 'rev-parse', 'HEAD');
    const r = dispatch([HOLDER_BLOCK, CREATE_BLOCK]);
    expect(r.status, r.stderr).toBe(75);
    expect(r.stderr).toMatch(/would be overwritten/);
    expect(git(holder, 'rev-parse', 'HEAD')).toBe(head);
    expect(fs.readFileSync(path.join(holder, 'earlier-work'), 'utf-8')).toBe('modified, unsaved');
    expect(git(repo, 'stash', 'list')).toBe('');
  });
});

describe('AC-6: with no holder, the creation step runs as before', () => {
  it('new: the branch is made from origin/main at this session\'s path', () => {
    const r = dispatch([HOLDER_BLOCK, CREATE_BLOCK]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`CREATED WORKTREE=${fresh}`);
    expect(r.stdout).toContain(`Branch ${BR}: new`);
    expect(git(fresh, 'branch', '--show-current')).toBe(BR);
  });

  it('existing: a local branch no worktree holds is checked out, not recreated', () => {
    git(repo, 'branch', BR, 'origin/main');
    const r = dispatch([HOLDER_BLOCK, CREATE_BLOCK]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`Branch ${BR}: existing`);
    expect(git(fresh, 'branch', '--show-current')).toBe(BR);
  });

  it('track: a branch only origin has is checked out from origin\'s copy', () => {
    const other = path.join(tmp, 'other');
    git(tmp, 'clone', '-q', origin, other);
    git(other, 'checkout', '-q', '-b', BR);
    commit(other, 'remote-work');
    git(other, 'push', '-q', 'origin', BR);
    const r = dispatch([HOLDER_BLOCK, CREATE_BLOCK]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`Branch ${BR}: track`);
    expect(fs.existsSync(path.join(fresh, 'remote-work'))).toBe(true);
  });
});
