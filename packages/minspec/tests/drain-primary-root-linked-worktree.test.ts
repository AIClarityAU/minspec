/**
 * #4221 - a drain started from a linked worktree took that worktree as the primary
 * checkout. The primary is the repository's main worktree, by git's own records, and an
 * unreadable answer is unknown, never the current checkout.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { useShellTimeout } from './helpers/shell-timeout';
import { drainBaseEnv, useHostileAmbientDrainKnobs } from './helpers/drain-env';

useShellTimeout();
useHostileAmbientDrainKnobs();

const SCRIPTS = path.resolve(__dirname, '../../../scripts');

function env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = {
    ...drainBaseEnv(),
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@t',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t',
    ...extra,
  };
  if (!('MINSPEC_DRAIN_PRIMARY_ROOT' in extra)) delete e.MINSPEC_DRAIN_PRIMARY_ROOT;
  return e;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env: env() }).trim();
}

function copyScripts(checkout: string): void {
  fs.cpSync(SCRIPTS, path.join(checkout, 'scripts'), {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}vendor`),
  });
}

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'drain-primary-')));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** A clone parked off main with uncommitted work, plus a linked worktree of it. */
function repo(): { primary: string; linked: string } {
  const origin = path.join(root, 'origin.git');
  const primary = path.join(root, 'primary');
  const linked = path.join(root, 'linked');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, primary);
  fs.writeFileSync(path.join(primary, 'a.txt'), 'committed');
  git(primary, 'add', 'a.txt');
  git(primary, 'commit', '-q', '-m', 'c1');
  git(primary, 'push', '-q', 'origin', 'HEAD:main');
  git(primary, 'fetch', '-q', 'origin');
  git(primary, 'switch', '-q', '-c', 'parked');
  git(primary, 'worktree', 'add', '-q', '-b', 'feature', linked);
  copyScripts(primary);
  copyScripts(linked);
  fs.writeFileSync(path.join(primary, 'a.txt'), 'uncommitted work');
  return { primary, linked };
}

/** A bare repository with a linked worktree: git records no main worktree. */
function bareWithWorktree(): string {
  const { primary } = repo();
  const bare = path.join(root, 'bare.git');
  const linked = path.join(root, 'bare-linked');
  git(root, 'clone', '-q', '--bare', primary, bare);
  git(bare, 'worktree', 'add', '-q', '--detach', linked);
  copyScripts(linked);
  return linked;
}

function refresh(checkout: string, runDir: string) {
  const r = spawnSync('bash', [path.join(checkout, 'scripts/drain-inbox.sh'), '--refresh-run-dir'], {
    encoding: 'utf-8',
    env: env({ MINSPEC_DRAIN_RUN_DIR: runDir }),
  });
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function resolve(dir: string) {
  const r = spawnSync(
    'bash',
    ['-c', 'source "$1"; resolve_primary_root "$2"', 'h', path.join(SCRIPTS, 'lib/primary-root.sh'), dir],
    { encoding: 'utf-8', env: env() },
  );
  return { code: r.status, out: (r.stdout ?? '').trim() };
}

describe('the drain names the main worktree as the primary (#4221)', () => {
  it('started from a linked worktree, it never hard-resets the real primary given as run dir', () => {
    const { primary, linked } = repo();
    const r = refresh(linked, primary);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain('is inside the primary checkout');
    expect(fs.readFileSync(path.join(primary, 'a.txt'), 'utf-8')).toBe('uncommitted work');
  });

  it('with no main worktree to name, self-refresh is off and no run dir is created', () => {
    const linked = bareWithWorktree();
    const run = path.join(root, 'run');
    const r = refresh(linked, run);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toContain('the primary checkout is unknown');
    expect(r.out.trim().split('\n').pop()).toBe('in-place');
    expect(fs.existsSync(run)).toBe(false);
  });

  it('resolve_primary_root answers the main worktree from either checkout', () => {
    const { primary, linked } = repo();
    expect(resolve(primary)).toEqual({ code: 0, out: primary });
    expect(resolve(path.join(linked, 'scripts'))).toEqual({ code: 0, out: primary });
  });

  it('resolve_primary_root says unknown outside a repository and for a bare one', () => {
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain);
    expect(resolve(plain)).toEqual({ code: 1, out: '' });
    expect(resolve(bareWithWorktree())).toEqual({ code: 1, out: '' });
  });

  it('drain-service.sh run from a linked worktree passes the main worktree on', () => {
    const { primary, linked } = repo();
    const r = spawnSync(
      'bash',
      ['-c', 'source "$1"; printf %s "$PRIMARY"', 'h', path.join(linked, 'scripts/drain-service/drain-service.sh')],
      { encoding: 'utf-8', env: env() },
    );
    expect(r.stdout, r.stderr).toBe(primary);
  });
});
