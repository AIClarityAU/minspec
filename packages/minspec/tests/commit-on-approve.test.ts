/**
 * commit-on-approve.ts — T3 regression (issue #577).
 *
 * Root cause: `applyStatus` (commands/adr.ts) flips a DR's frontmatter to a
 * terminal status BEFORE the accept commit runs. If the DR was created but
 * never committed, the accept commit stages it as a brand-new ADDED file
 * already claiming e.g. `accepted` — which the DR-029 born-proposed
 * pre-commit gate (`.githooks/pre-commit`) correctly rejects (a DR must be
 * born `proposed`/`draft`; acceptance is a separate, later act).
 *
 * The DR-029 born-status gate was removed from this repo's `.githooks/pre-commit`
 * (founder decision minoff1211, 2026-12-11), so the two cases that asserted the
 * gate's own refusal are gone. The remaining cases still drive the REAL hooks
 * (now secret scan + no commit on main), on a feature branch, and pin the commit
 * shape `commitBornIfUntracked` produces: an Add followed by a Modify.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: vi.fn(() => ({
      get: vi.fn((key: string, def?: unknown) => {
        if (key === 'commitOnApprove') return true;
        // These tests are about COMMITTING. Pin push off so they neither hit the
        // network nor need the notification surface; the push path has its own
        // unit tests (approve-push.test.ts) and wiring test (approve-push-wiring).
        if (key === 'pushOnApprove') return 'never';
        return def;
      }),
    })),
  },
}));

import { commitBornIfUntracked, commitApprovalIfEnabled } from '../src/commands/commit-on-approve';
import { useShellTimeout } from './helpers/shell-timeout';

// This suite drives real `git` through the local `git()` helper below - 11 invocations,
// each a genuine child process. Measured in isolation on an idle machine it runs 4.4-5.8s
// against vitest's 5s default, so it has no headroom at all and times out under ordinary
// full-suite parallelism (observed twice at load averages 20.9 AND 3.1 - it is the margin,
// not the load).
//
// It slipped past shell-timeout-coverage.test.ts because that guard counts LITERAL
// `execFileSync|spawnSync|execSync` call sites: funnelling every spawn through one wrapper
// scores 1 against a threshold of 5. The better-factored the suite, the more invisible it
// is to the guard. Class fix tracked at #1385; this is the instance that was reddening PRs.
useShellTimeout();

const REAL_HOOKS_DIR = path.resolve(__dirname, '../../../.githooks');

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'minspec-adr-accept-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function git(args: string[], cwd = tmp): string {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
}

function initRepoWithRealHook(dir: string): void {
  git(['init', '-b', 'feature'], dir);
  git(['config', 'user.email', 'test@minspec.test'], dir);
  git(['config', 'user.name', 'MinSpec Test'], dir);
  git(['config', 'core.hooksPath', REAL_HOOKS_DIR], dir);
}

function write(rel: string, content: string): string {
  const abs = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf-8');
  return abs;
}

/** Name-status of a single commit's changes, root-commit-safe (--root). */
function nameStatusOfCommit(rev = 'HEAD'): string[] {
  return git(['diff-tree', '--no-commit-id', '--name-status', '-r', '--root', rev])
    .trim()
    .split('\n')
    .filter(Boolean);
}

const proposedBody = (id: string) => `---\nid: ${id}\nstatus: proposed\n---\n\n# ${id}\n`;
const acceptedBody = (id: string) => `---\nid: ${id}\nstatus: accepted\n---\n\n# ${id}\n`;

describe('accepting a never-committed DR (#577) — born commit then accept commit', () => {
  it('commitBornIfUntracked + the normal accept commit both land through the real hooks', async () => {
    initRepoWithRealHook(tmp);
    const dr = write('docs/decisions/DR-901.md', proposedBody('DR-901'));

    // Step 1 (the fix): born commit BEFORE the flip, capturing pre-flip content.
    const born = await commitBornIfUntracked(tmp, dr, 'chore(adr): add DR-901');
    expect(born?.outcome).toBe('committed');
    expect(nameStatusOfCommit()).toEqual(['A\tdocs/decisions/DR-901.md']);

    // Step 2: the real applyStatus flip, then the normal accept commit — now a
    // Modify, which DR-029 never gates.
    fs.writeFileSync(dr, acceptedBody('DR-901'));
    const { result } = await commitApprovalIfEnabled(tmp, [dr], 'chore(accept): DR-901 -> accepted');
    expect(result?.outcome).toBe('committed');
    expect(nameStatusOfCommit()).toEqual(['M\tdocs/decisions/DR-901.md']);
  });

  it('is a no-op once the DR already has a HEAD version (normal accept path unaffected)', async () => {
    initRepoWithRealHook(tmp);
    const dr = write('docs/decisions/DR-902.md', proposedBody('DR-902'));
    git(['add', '-A']);
    git(['commit', '-m', 'init: add DR-902 proposed']);

    const born = await commitBornIfUntracked(tmp, dr, 'chore(adr): add DR-902');
    expect(born).toBeUndefined(); // already tracked — nothing to split

    fs.writeFileSync(dr, acceptedBody('DR-902'));
    const { result } = await commitApprovalIfEnabled(tmp, [dr], 'chore(accept): DR-902 -> accepted');
    expect(result?.outcome).toBe('committed');
    expect(nameStatusOfCommit()).toEqual(['M\tdocs/decisions/DR-902.md']);
  });

});
