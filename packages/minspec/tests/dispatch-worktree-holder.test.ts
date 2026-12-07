/**
 * #3909 / SPEC-384 - a re-dispatch of an issue whose earlier agent worktree still holds
 * agent/issue-N used to die at `git worktree add` with rc=128 ("'agent/issue-N' is already
 * used by worktree at '/tmp/minspec-agent/issue-N-<old sid>'"), every cycle, until an
 * outside sweep removed the registration. Seen on 2026-11-20 (#3909's body: #1014, #2036,
 * #2093) and again on 2026-11-27 (#3909's comment of that date: #1508, #1267, #1485).
 *
 * The cleanup in dispatch-issue.sh only ever looked at THIS session's claim-unique path, and
 * nothing asked git which worktree already had the branch checked out. These tests drive the
 * holder check in scripts/lib/issue-branch.sh against real git repos in a tmpdir, and pin
 * where dispatch-issue.sh calls it.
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
const DISPATCH = path.join(SCRIPTS, 'dispatch-issue.sh');
const BR = 'agent/issue-7';

let tmp: string, origin: string, repo: string, base: string, holder: string;

function git(cwd: string, ...a: string[]): string {
  const r = spawnSync('git', a, { cwd, encoding: 'utf-8' });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
function sh(script: string) {
  return spawnSync('bash', ['-c', `set -u; source "${BRANCH_LIB}"; source "${WT_LIB}"; ${script}`], {
    encoding: 'utf-8',
  });
}
function commit(cwd: string, file: string) {
  fs.writeFileSync(path.join(cwd, file), file);
  git(cwd, 'add', file);
  git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', file);
}
/** The holder check, as dispatch-issue.sh calls it. Returns [stdout fields, result]. */
function plan(witness = 'claim', issue = '7') {
  const r = sh(`issue_branch_holder_plan "${repo}" ${BR} "${base}" ${issue} ${witness}`);
  return { fields: r.stdout.replace(/\n$/, '').split('\t'), r };
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-holder-')));
  origin = path.join(tmp, 'origin.git');
  repo = path.join(tmp, 'repo');
  base = path.join(tmp, 'minspec-agent');
  fs.mkdirSync(base);
  holder = path.join(base, 'issue-7-sid-111-222');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  git(tmp, 'clone', '-q', origin, repo);
  git(repo, 'checkout', '-q', '-b', 'main');
  commit(repo, 'base');
  git(repo, 'push', '-q', 'origin', 'main');
  // The crashed/finished earlier dispatch: its worktree, holding the branch, with a commit.
  git(repo, 'worktree', 'add', '-q', '-b', BR, holder, 'origin/main');
  commit(holder, 'earlier-work');
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('T3 #3909: a registered worktree holding agent/issue-N', () => {
  it('reproduces the rc=128 the drain logged when a fresh worktree is added for the branch', () => {
    const r = spawnSync('git', ['-C', repo, 'worktree', 'add', path.join(base, 'issue-7-sid-333-444'), BR], {
      encoding: 'utf-8',
    });
    expect(r.status).toBe(128);
    expect(r.stderr).toContain(`'${BR}' is already used by worktree at '${holder}'`);
  });

  it('dead owner, folder present: the plan is to reuse that worktree in place (D1 a)', () => {
    const { fields, r } = plan();
    expect(r.status, r.stderr).toBe(0);
    expect(fields).toEqual(['reuse', holder]);
  });
});

describe('issue_branch_holder_plan: every other holder state', () => {
  it('no holder at all: none, so the dispatch behaves exactly as before (AC-6)', () => {
    git(repo, 'worktree', 'remove', holder);
    const { fields, r } = plan();
    expect(r.status, r.stderr).toBe(0);
    expect(fields).toEqual(['none']);
  });

  it('folder gone: prune that one registration, and only that one (AC-2, blast radius)', () => {
    const other = path.join(tmp, 'someone-elses-checkout');
    git(repo, 'worktree', 'add', '-q', '-b', 'other', other, 'origin/main');
    fs.rmSync(holder, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
    const { fields, r } = plan();
    expect(r.status, r.stderr).toBe(0);
    expect(fields).toEqual(['prune', holder]);
    // Planning removes nothing, and neither does the dispatcher yet (SPEC-384 task 2.4).
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(holder);
    // The targeted step task 3.2 will build reaches this one registration only.
    git(repo, 'worktree', 'remove', holder);
    const list = git(repo, 'worktree', 'list', '--porcelain');
    expect(list).not.toContain(holder);
    expect(list, 'another missing registration is not this dispatch\'s to drop').toContain(other);
    // The branch and its commit survive (AC-7), and a fresh worktree can now be added.
    git(repo, 'worktree', 'add', '-q', path.join(base, 'issue-7-sid-333-444'), BR);
    expect(fs.existsSync(path.join(base, 'issue-7-sid-333-444', 'earlier-work'))).toBe(true);
  });

  it('no claim witness (MINSPEC_CLAIM_OFF): liveness unknown, so defer and touch nothing (FR-5, AC-5)', () => {
    const { fields, r } = plan('none');
    expect(r.status, r.stderr).toBe(0);
    expect(fields[0]).toBe('defer');
    expect(fields[1]).toBe(holder);
    expect(fields[2]).toMatch(/liveness/);
    expect(fs.existsSync(path.join(holder, 'earlier-work'))).toBe(true);
  });

  it('a holder outside the dispatcher\'s worktree base is in flight, never touched (D3)', () => {
    const human = path.join(tmp, 'human-checkout');
    git(repo, 'worktree', 'remove', holder);
    git(repo, 'worktree', 'add', '-q', human, BR);
    const { fields } = plan();
    expect(fields.slice(0, 2)).toEqual(['defer', human]);
    expect(fields[2]).toMatch(/outside/);
  });

  it('a holder named like a dispatch worktree but outside the base is still deferred (D3)', () => {
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere);
    const lookalike = path.join(elsewhere, 'issue-7-sid-111-222');
    git(repo, 'worktree', 'remove', holder);
    git(repo, 'worktree', 'add', '-q', lookalike, BR);
    const { fields } = plan();
    expect(fields.slice(0, 2)).toEqual(['defer', lookalike]);
    expect(fields[2]).toMatch(/outside/);
  });

  it('a holder whose folder is gone but sits outside the base is deferred, not pruned', () => {
    const human = path.join(tmp, 'human-checkout');
    git(repo, 'worktree', 'remove', holder);
    git(repo, 'worktree', 'add', '-q', human, BR);
    fs.rmSync(human, { recursive: true, force: true });
    expect(plan().fields.slice(0, 2)).toEqual(['defer', human]);
  });

  it('a holder under the base named for another issue is deferred (issue-7 is not issue-77)', () => {
    const { fields } = plan('claim', '77');
    expect(fields[0]).toBe('defer');
  });

  it('a locked holder is deferred', () => {
    git(repo, 'worktree', 'lock', holder);
    const { fields } = plan();
    expect(fields.slice(0, 2)).toEqual(['defer', holder]);
    expect(fields[2]).toMatch(/locked/);
  });

  it('a holder whose .git file no longer names the repository\'s record is deferred (an agent could rewrite it)', () => {
    const evil = path.join(tmp, 'evil-gitdir');
    fs.mkdirSync(evil);
    fs.writeFileSync(path.join(holder, '.git'), `gitdir: ${evil}\n`);
    const { fields } = plan();
    expect(fields.slice(0, 2)).toEqual(['defer', holder]);
    expect(fields[2]).toMatch(/\.git/);
  });

  it('a worktree a gate held for a human (quarantine, workflow push) is deferred, never reused', () => {
    // #1485 on 2026-11-26: quarantined by the egress guard, but the label write failed, so
    // the issue stayed agent-ready. The marker in the worktree's git directory is the
    // second witness that keeps a reuse from running a new agent over held output.
    const gd = git(holder, 'rev-parse', '--absolute-git-dir');
    const m = sh(`issue_branch_mark_held "${gd}" "quarantined by the pre-publish egress guard (#358)"`);
    expect(m.status, m.stderr).toBe(0);
    expect(fs.existsSync(path.join(gd, 'minspec-held'))).toBe(true);
    expect(git(holder, 'status', '--porcelain'), 'the marker is outside the tree').toBe('');
    const { fields } = plan();
    expect(fields.slice(0, 2)).toEqual(['defer', holder]);
    expect(fields[2]).toBe('held for a human by an earlier dispatch: quarantined by the pre-publish egress guard (#358)');
  });

  it('issue_branch_mark_held with no git directory fails loudly', () => {
    const r = sh(`issue_branch_mark_held "" "x"`);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/no git directory/);
  });

  it('a git failure listing worktrees is an error, never "none" (invariant 2)', () => {
    const r = sh(`issue_branch_holder_plan "${path.join(tmp, 'not-a-repo')}" ${BR} "${base}" 7 claim`);
    expect(r.status).not.toBe(0);
    expect(r.stdout.trim()).toBe('');
    expect(r.stderr).toMatch(/could not list/);
  });
});

describe('issue_branch_set_aside_artifacts: reuse never discards, and never posts a stale summary', () => {
  it('moves the previous run\'s dispatcher files out of the tree and leaves every byte of work (AC-3)', () => {
    fs.writeFileSync(path.join(holder, 'earlier-work'), 'modified, uncommitted');
    fs.writeFileSync(path.join(holder, 'untracked.txt'), 'untracked');
    fs.writeFileSync(path.join(holder, '.agent-summary.md'), 'old summary');
    fs.writeFileSync(path.join(holder, '.review-signals.json'), '{"old":true}');
    fs.writeFileSync(path.join(holder, '.agent.log'), 'old log');
    const aside = path.join(tmp, 'aside');
    const r = sh(`issue_branch_set_aside_artifacts "${holder}" "${aside}"`);
    expect(r.status, r.stderr).toBe(0);
    const dest = r.stdout.trim();
    expect(dest.startsWith(`${aside}/issue-7-sid-111-222-`)).toBe(true);
    expect(fs.readFileSync(path.join(dest, '.agent-summary.md'), 'utf-8')).toBe('old summary');
    expect(fs.readFileSync(path.join(dest, '.review-signals.json'), 'utf-8')).toBe('{"old":true}');
    expect(fs.readFileSync(path.join(dest, '.agent.log'), 'utf-8')).toBe('old log');
    for (const f of ['.agent-summary.md', '.review-signals.json', '.agent.log']) {
      expect(fs.existsSync(path.join(holder, f)), f).toBe(false);
    }
    expect(fs.readFileSync(path.join(holder, 'earlier-work'), 'utf-8')).toBe('modified, uncommitted');
    expect(fs.readFileSync(path.join(holder, 'untracked.txt'), 'utf-8')).toBe('untracked');
    expect(git(holder, 'branch', '--show-current')).toBe(BR);
  });

  it('nothing to set aside is not an error', () => {
    const r = sh(`issue_branch_set_aside_artifacts "${holder}" "${path.join(tmp, 'aside')}"`);
    expect(r.status, r.stderr).toBe(0);
  });

  it('a destination that cannot be made fails loudly and moves nothing', () => {
    fs.writeFileSync(path.join(holder, '.agent-summary.md'), 'old summary');
    const blocker = path.join(tmp, 'aside-is-a-file');
    fs.writeFileSync(blocker, '');
    const r = sh(`issue_branch_set_aside_artifacts "${holder}" "${blocker}"`);
    expect(r.status).not.toBe(0);
    expect(fs.readFileSync(path.join(holder, '.agent-summary.md'), 'utf-8')).toBe('old summary');
  });
});

describe('dispatch-issue.sh wiring (#3909)', () => {
  const src = fs.readFileSync(DISPATCH, 'utf-8');
  const at = (needle: string) => {
    const i = src.indexOf(needle);
    expect(i, needle).toBeGreaterThan(-1);
    return i;
  };

  it('asks for the holder plan after the claim is won and before "started" is claimed', () => {
    const acquire = at('lease_acquire "$ISSUE"');
    const planCall = at('issue_branch_holder_plan "$REPO_ROOT" "$BRANCH" "$WORKTREE_BASE" "$ISSUE"');
    const claimed = at('\nDISPATCH_CLAIMED=1\n');
    expect(acquire).toBeLessThan(planCall);
    expect(planCall).toBeLessThan(claimed);
  });

  it('a failed holder check stops the dispatch; it is never swallowed', () => {
    const line = src.split('\n').find((l) => l.includes('issue_branch_holder_plan "$REPO_ROOT"'))!;
    expect(line).not.toMatch(/\|\|\s*true/);
    expect(line).toMatch(/\|\| \{|^\s*if ! /);
  });

  it('a deferred holder exits through exit_declined (not counted as a failed dispatch)', () => {
    const planCall = at('issue_branch_holder_plan "$REPO_ROOT"');
    const claimed = at('\nDISPATCH_CLAIMED=1\n');
    const block = src.slice(planCall, claimed);
    expect(block).toMatch(/defer\)[\s\S]*?exit_declined/);
  });

  it.each(['quarantine_publish', 'hold_specify_scope', 'hold_workflow_push'])(
    '%s records the hold in the worktree git directory, so no later dispatch reuses it',
    (fn) => {
      const start = at(`\n${fn}() {\n`);
      const body = src.slice(start, src.indexOf('\n}\n', start));
      expect(body).toContain('issue_branch_mark_held "$AGENT_WORKTREE_GIT_DIR" ');
    },
  );

  it('a reused holder becomes the worktree and is not added again', () => {
    expect(src).toContain('WORKTREE="$HOLDER_PATH"');
    const reuse = at('if [[ "$HOLDER_ACTION" == "reuse" ]]; then');
    const add = at('launcher_git -C "$REPO_ROOT" worktree add -b "$BRANCH" "$WORKTREE" origin/main');
    expect(reuse).toBeLessThan(add);
  });
});

/** Every file in a tree (not under .git), with its bytes: "every byte survives" made checkable. */
function treeBytes(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(root, p)] = fs.readFileSync(p, 'utf-8');
    }
  };
  walk(root);
  return out;
}

describe('SPEC-384 P5: "folder gone" is proven, never read off a failed lookup (FR-2, FR-5)', () => {
  it('an unsearchable parent folder is "cannot tell": defer, never prune, every registration kept', () => {
    fs.chmodSync(base, 0o000);
    try {
      const { fields, r } = plan();
      expect(r.status, r.stderr).toBe(0);
      expect(fields.slice(0, 2)).toEqual(['defer', holder]);
      expect(fields[2]).toMatch(/cannot tell/);
    } finally {
      fs.chmodSync(base, 0o755);
    }
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(holder);
    expect(fs.existsSync(path.join(holder, 'earlier-work'))).toBe(true);
  });

  it('the whole base gone, under a searchable folder: proven absent, so prune', () => {
    fs.rmSync(base, { recursive: true, force: true });
    expect(plan().fields).toEqual(['prune', holder]);
  });

  it('a dangling symlink where the holder was is present, not gone: defer', () => {
    fs.rmSync(holder, { recursive: true, force: true });
    fs.symlinkSync(path.join(tmp, 'nowhere'), holder);
    const { fields } = plan();
    expect(fields.slice(0, 2)).toEqual(['defer', holder]);
  });

  it('a folder that vanishes after git listed it (git did not call it prunable) is not pruned', () => {
    // The listing and the existence check are two reads; the folder goes between them.
    const r = sh(
      `git() { command git "$@"; local rc=$?; [[ "$*" == *"worktree list"* ]] && rm -rf "${holder}"; return $rc; }\n` +
        `issue_branch_holder_plan "${repo}" ${BR} "${base}" 7 claim`,
    );
    expect(r.status, r.stderr).toBe(0);
    const fields = r.stdout.trim().split('\t');
    expect(fields.slice(0, 2)).toEqual(['defer', holder]);
    expect(fields[2]).toMatch(/prunable/);
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain(holder);
  });

  it('a present folder whose .git file is gone (git calls it prunable) is not pruned', () => {
    fs.rmSync(path.join(holder, '.git'));
    const { fields } = plan();
    expect(fields.slice(0, 2)).toEqual(['defer', holder]);
    expect(fs.existsSync(path.join(holder, 'earlier-work'))).toBe(true);
  });
});

describe('SPEC-384 P4: a holder mid-rebase or mid-bisect is busy, even though git lists it detached (FR-6)', () => {
  /** A commit on main that conflicts with the holder's `earlier-work`, so a rebase stops. */
  function conflictOnMain() {
    fs.writeFileSync(path.join(repo, 'earlier-work'), 'main side');
    git(repo, 'add', 'earlier-work');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'conflict');
  }
  const stoppedRebase = (cwd: string, ...a: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'rebase', ...a, 'main'], { cwd, encoding: 'utf-8' });
    expect(r.status, 'the rebase stops on its conflict').not.toBe(0);
  };
  const addRefused = () => {
    const r = spawnSync('git', ['-C', repo, 'worktree', 'add', path.join(base, 'issue-7-sid-333-444'), BR], { encoding: 'utf-8' });
    expect(r.status, 'git itself refuses the add').toBe(128);
  };

  it.each([['rebase (merge backend)', []], ['rebase --apply', ['--apply']]])('%s in the holder: defer, rebase left running', (_n, flags) => {
    conflictOnMain();
    stoppedRebase(holder, ...(flags as string[]));
    addRefused();
    const { fields, r } = plan();
    expect(r.status, r.stderr).toBe(0);
    expect(fields.slice(0, 2)).toEqual(['defer', holder]);
    expect(fields[2]).toMatch(/rebase/);
    const gd = git(holder, 'rev-parse', '--absolute-git-dir');
    expect(fs.existsSync(path.join(gd, 'rebase-merge')) || fs.existsSync(path.join(gd, 'rebase-apply'))).toBe(true);
  });

  it('a bisect in the holder: defer, bisect left running', () => {
    git(holder, 'bisect', 'start');
    git(holder, 'bisect', 'bad');
    git(holder, 'bisect', 'good', 'main');
    addRefused();
    const { fields } = plan();
    expect(fields.slice(0, 2)).toEqual(['defer', holder]);
    expect(fields[2]).toMatch(/bisect/);
    expect(fs.existsSync(path.join(git(holder, 'rev-parse', '--absolute-git-dir'), 'BISECT_START'))).toBe(true);
  });

  it('a rebase of the branch in the primary checkout is seen too', () => {
    git(repo, 'worktree', 'remove', holder);
    conflictOnMain();
    git(repo, 'checkout', '-q', BR);
    stoppedRebase(repo);
    const { fields } = plan();
    expect(fields.slice(0, 2)).toEqual(['defer', repo]);
  });

  it('a bisect on ANOTHER issue\'s branch does not hold this one', () => {
    const other = path.join(base, 'issue-8-sid-1-2');
    git(repo, 'worktree', 'add', '-q', '-b', 'agent/issue-8', other, 'origin/main');
    commit(other, 'eight');
    git(other, 'bisect', 'start');
    git(other, 'bisect', 'bad');
    git(other, 'bisect', 'good', 'main');
    expect(plan().fields).toEqual(['reuse', holder]);
  });

  it('a git state file that cannot be read is an error, never a plan', () => {
    const gd = git(holder, 'rev-parse', '--absolute-git-dir');
    fs.mkdirSync(path.join(gd, 'rebase-merge'));
    fs.writeFileSync(path.join(gd, 'rebase-merge', 'head-name'), `refs/heads/${BR}\n`);
    fs.chmodSync(path.join(gd, 'rebase-merge', 'head-name'), 0o000);
    try {
      const { r } = plan();
      expect(r.status).not.toBe(0);
      expect(r.stdout.trim()).toBe('');
      expect(r.stderr).toMatch(/could not read/);
    } finally {
      fs.chmodSync(path.join(gd, 'rebase-merge', 'head-name'), 0o644);
    }
  });
});

describe('SPEC-384 P3, D3: only a real dispatch folder, by name and by real path, is reused (FR-5)', () => {
  function moveHolderTo(name: string) {
    git(repo, 'worktree', 'remove', holder);
    const p = path.join(base, name);
    git(repo, 'worktree', 'add', '-q', p, BR);
    return p;
  }

  it.each(['issue-7-foo', 'issue-7-my-override-session', 'issue-7-sid-12-x'])('%s has no parsable sid: defer', (name) => {
    const p = moveHolderTo(name);
    const { fields } = plan();
    expect(fields.slice(0, 2)).toEqual(['defer', p]);
    expect(fields[2]).toMatch(/session id/);
    expect(fs.existsSync(path.join(p, 'earlier-work'))).toBe(true);
  });

  it('a holder path that is a symlink to a folder outside the base: defer', () => {
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside);
    fs.renameSync(holder, path.join(outside, 'real'));
    fs.symlinkSync(path.join(outside, 'real'), holder);
    const { fields } = plan();
    expect(fields.slice(0, 2)).toEqual(['defer', holder]);
    expect(fields[2]).toMatch(/symlink/);
  });

  it('a base that is itself a symlink still reuses a valid holder', () => {
    git(repo, 'worktree', 'remove', holder);
    const linkBase = path.join(tmp, 'base-link');
    fs.symlinkSync(base, linkBase);
    const p = path.join(linkBase, 'issue-7-sid-111-222');
    git(repo, 'worktree', 'add', '-q', p, BR);
    const r = sh(`issue_branch_holder_plan "${repo}" ${BR} "${linkBase}" 7 claim`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim().split('\t')[0]).toBe('reuse');
  });

  it('an index.lock in the holder\'s git directory (a git process may be live): defer, lock kept', () => {
    const lock = path.join(git(holder, 'rev-parse', '--absolute-git-dir'), 'index.lock');
    fs.writeFileSync(lock, '');
    const { fields } = plan();
    expect(fields.slice(0, 2)).toEqual(['defer', holder]);
    expect(fields[2]).toMatch(/index\.lock/);
    expect(fs.existsSync(lock)).toBe(true);
  });
});

describe('issue_branch_reuse_prepare: a reused tree catches up before the claim point, or defers untouched (FR-3, FR-6, AC-3)', () => {
  let aside: string;
  beforeEach(() => {
    aside = path.join(tmp, 'aside');
    // The dead run left its branch pushed; origin then got a newer copy of it.
    git(holder, 'push', '-q', 'origin', BR);
  });

  /** A newer commit on origin's copy of the branch, then the fetch dispatch-issue.sh runs. */
  function upstream(files: Record<string, string>, force = false) {
    const other = path.join(tmp, 'other-clone');
    git(tmp, 'clone', '-q', '-b', BR, origin, other);
    for (const [f, c] of Object.entries(files)) {
      fs.writeFileSync(path.join(other, f), c);
      git(other, 'add', ...(force ? ['-f'] : []), f);
    }
    git(other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'newer');
    git(other, 'push', '-q', 'origin', BR);
    git(repo, 'fetch', '-q', 'origin', BR);
    return git(other, 'rev-parse', 'HEAD');
  }
  function prepare(before = '', afterPin = '') {
    return sh(
      `${before}\nagent_worktree_pin "${holder}" || exit 9\n${afterPin}\n` +
        `issue_branch_reuse_prepare "${repo}" ${BR} "${holder}" "${aside}"`,
    );
  }
  function snapshot() {
    return {
      head: git(holder, 'rev-parse', 'HEAD'),
      bytes: treeBytes(holder),
      stash: git(repo, 'stash', 'list'),
    };
  }
  function expectDeferredUntouched(r: ReturnType<typeof sh>, before: ReturnType<typeof snapshot>) {
    expect(r.status).not.toBe(0);
    expect(r.stdout.trim()).toBe('');
    expect(snapshot()).toEqual(before);
    expect(fs.existsSync(aside), 'no dispatcher file was moved').toBe(false);
  }

  it('a dirty tracked file the update changes: declined, every byte and the tip unchanged, no stash', () => {
    upstream({ 'earlier-work': 'theirs' });
    fs.writeFileSync(path.join(holder, 'earlier-work'), 'mine, unsaved');
    fs.writeFileSync(path.join(holder, '.agent-summary.md'), 'old summary');
    const before = snapshot();
    const r = prepare();
    expectDeferredUntouched(r, before);
    expect(r.stderr).toMatch(/would be overwritten/);
  });

  it('an untracked file the update adds: declined, untouched', () => {
    upstream({ 'later.txt': 'theirs' });
    fs.writeFileSync(path.join(holder, 'later.txt'), 'mine, untracked');
    const before = snapshot();
    expectDeferredUntouched(prepare(), before);
  });

  it('an IGNORED file the update would track: declined, never overwritten (git\'s default would)', () => {
    fs.writeFileSync(path.join(holder, '.gitignore'), '*.out\n');
    git(holder, 'add', '.gitignore');
    git(holder, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'ignore');
    git(holder, 'push', '-q', 'origin', BR);
    upstream({ 'gen.out': 'theirs' }, true);
    fs.writeFileSync(path.join(holder, 'gen.out'), 'mine, ignored');
    const before = snapshot();
    expectDeferredUntouched(prepare(), before);
    expect(fs.readFileSync(path.join(holder, 'gen.out'), 'utf-8')).toBe('mine, ignored');
  });

  it('merge.autoStash=true over a dirty file: declined, no stash, no conflict markers', () => {
    git(repo, 'config', 'merge.autoStash', 'true');
    upstream({ 'earlier-work': 'theirs' });
    fs.writeFileSync(path.join(holder, 'earlier-work'), 'mine, unsaved');
    const before = snapshot();
    expectDeferredUntouched(prepare(), before);
  });

  it('a stale index.lock: declined, lock and tree untouched', () => {
    upstream({ 'later.txt': 'theirs' });
    const lock = path.join(git(holder, 'rev-parse', '--absolute-git-dir'), 'index.lock');
    fs.writeFileSync(lock, '');
    const before = snapshot();
    expectDeferredUntouched(prepare(), before);
    expect(fs.existsSync(lock)).toBe(true);
  });

  it('a branch plan other than "existing": declined, untouched', () => {
    upstream({ 'later.txt': 'theirs' });
    const before = snapshot();
    const r = prepare(`issue_branch_plan() { echo "track refs/remotes/origin/${BR} -"; }`);
    expectDeferredUntouched(r, before);
    expect(r.stderr).toMatch(/track/);
  });

  it('a pin that is not the repository\'s record for the holder: declined, untouched', () => {
    const before = snapshot();
    const r = prepare('', `AGENT_WORKTREE_GIT_DIR="${path.join(tmp, 'elsewhere')}"`);
    expectDeferredUntouched(r, before);
  });

  it('a clean update fast-forwards, keeps dirty files it does not touch, and sets the old run\'s files aside', () => {
    const tip = upstream({ 'later.txt': 'theirs' });
    fs.writeFileSync(path.join(holder, 'earlier-work'), 'mine, unsaved');
    fs.writeFileSync(path.join(holder, 'scratch.txt'), 'untracked, mine');
    fs.writeFileSync(path.join(holder, '.agent-summary.md'), 'old summary');
    const r = prepare();
    expect(r.status, r.stderr).toBe(0);
    expect(git(holder, 'rev-parse', 'HEAD')).toBe(tip);
    expect(fs.readFileSync(path.join(holder, 'later.txt'), 'utf-8')).toBe('theirs');
    expect(fs.readFileSync(path.join(holder, 'earlier-work'), 'utf-8')).toBe('mine, unsaved');
    expect(fs.readFileSync(path.join(holder, 'scratch.txt'), 'utf-8')).toBe('untracked, mine');
    const dest = r.stdout.trim();
    expect(fs.readFileSync(path.join(dest, '.agent-summary.md'), 'utf-8')).toBe('old summary');
    expect(fs.existsSync(path.join(holder, '.agent-summary.md'))).toBe(false);
    expect(git(repo, 'stash', 'list')).toBe('');
  });

  it('nothing newer upstream: no merge at all, still reusable', () => {
    const before = git(holder, 'rev-parse', 'HEAD');
    const r = prepare();
    expect(r.status, r.stderr).toBe(0);
    expect(git(holder, 'rev-parse', 'HEAD')).toBe(before);
  });
});

describe('dispatch-issue.sh: the reuse path is settled before the point of no return (#3909)', () => {
  const src = fs.readFileSync(DISPATCH, 'utf-8');
  const claimed = src.indexOf('\nDISPATCH_CLAIMED=1\n');

  it('the fast-forward and set-aside run between the holder plan and DISPATCH_CLAIMED=1, and decline on refusal', () => {
    const planCall = src.indexOf('issue_branch_holder_plan "$REPO_ROOT"');
    const prep = src.indexOf('issue_branch_reuse_prepare "$REPO_ROOT" "$BRANCH" "$HOLDER_PATH"');
    expect(planCall).toBeGreaterThan(-1);
    expect(prep).toBeGreaterThan(planCall);
    expect(prep).toBeLessThan(claimed);
    expect(src.slice(prep, claimed)).toMatch(/exit_declined/);
  });

  it('nothing after DISPATCH_CLAIMED=1 fast-forwards or sets aside a reused tree', () => {
    const after = src.slice(claimed);
    expect(after).not.toMatch(/agent_worktree_git merge (--ff-only)?/);
    expect(after).not.toMatch(/issue_branch_set_aside_artifacts|issue_branch_reuse_prepare/);
  });

  it('the holder step removes and prunes nothing, and never says "pruned" (SPEC-384 task 2.4)', () => {
    const from = src.indexOf('case "$HOLDER_ACTION" in');
    expect(from).toBeGreaterThan(-1);
    const code = src.slice(from, claimed).replace(/^\s*#.*$/gm, '');
    expect(code).not.toMatch(/launcher_git[^\n]*worktree (remove|prune)|git [^\n]*worktree (remove|prune)/);
    expect(code).not.toMatch(/: pruned - /);
  });
});
