/**
 * Presence SYNC-GATE — Bash ⇔ TypeScript parity + the gated fast-forward.
 *
 * Covers the sync-gate primitive (`isCheckoutOccupied` / `--checkout-occupied`) and
 * `sync_shared_checkouts`, NOT the whole FR-14 heartbeat/liveness surface (the
 * constant tie-back below is the only FR-3/FR-14 assertion here — a narrow slice, not
 * "FR-14 coverage"). Two obligations:
 *  1. PARITY: TS `isCheckoutOccupied` and the bash `drain-inbox.sh --checkout-occupied`
 *     seam MUST return the SAME occupied/dormant verdict on one shared golden-fixture
 *     set (live / stale-by-1s / dead-pid / empty-dir / corrupt-record /
 *     same-vs-different worktreeRoot / empty-allowlist), and BOTH must scan every
 *     worktree's OWN `.minspec/sessions/` (PR #846), not just the primary's. CI fails
 *     on drift.
 *  2. GATED-FF BEHAVIOUR: `sync_shared_checkouts` ff's a DORMANT, on-main, clean
 *     checkout to origin/main, and refuses (fetch-only) when the checkout is
 *     presence-OCCUPIED, dirty, off-main, or diverged. Rule #8: a live tree is never
 *     mutated.
 *
 * TOCTOU note: the gate is a point-in-time read taken just BEFORE the `merge --ff-only`.
 * A session that starts in the window between the occupancy check and the ff is not
 * seen by that pass. This residual race is bounded and self-correcting: the ff only
 * ever advances a CLEAN checkout by a true fast-forward (no commit/WIP loss), the
 * newly-started session re-derives its worktree from the moved HEAD, and the next
 * drain cycle re-reads presence. Closing it fully would need a cross-process lock on
 * the checkout; deliberately out of scope for the file-based heartbeat.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync, spawnSync } from 'child_process';

import { isCheckoutOccupied, STALE_SECS, type SessionPresenceRecord } from '../src/lib/presence';
import { useShellTimeout } from './helpers/shell-timeout';

useShellTimeout();

const DRAIN = path.resolve(__dirname, '../../../scripts/drain-inbox.sh');

function iso(offsetMs = 0): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

/** A pid that is (almost certainly) dead. */
function deadPid(): number {
  for (let p = 4_000_000; p < 4_000_050; p++) {
    try {
      process.kill(p, 0);
    } catch (e: any) {
      if (e?.code === 'ESRCH') return p;
    }
  }
  return 3_999_999;
}

function baseRecord(over: Partial<SessionPresenceRecord>): SessionPresenceRecord {
  return {
    sessionId: 'sid-' + Math.random().toString(36).slice(2),
    scope: 's',
    project: 'minspec',
    type: 'feat',
    branch: 'main',
    worktreeRoot: '/PLACEHOLDER',
    specIds: [],
    fileAllowlist: [],
    pid: process.pid,
    lastSeen: iso(),
    startedAt: iso(),
    ...over,
  };
}

/** Run the bash seam. Exit 0 → occupied, exit 1 → dormant. */
function bashOccupied(primaryRoot: string, candidate: string): boolean {
  const r = spawnSync('bash', [DRAIN, '--checkout-occupied', candidate], {
    encoding: 'utf-8',
    env: { ...process.env, MINSPEC_DRAIN_PRIMARY_ROOT: primaryRoot },
  });
  // stdout is "occupied"/"dormant"; status mirrors it (0/1).
  const out = String(r.stdout ?? '').trim();
  if (out === 'occupied') return true;
  if (out === 'dormant') return false;
  throw new Error(`unexpected --checkout-occupied output: "${out}" (status ${r.status}, stderr ${r.stderr})`);
}

// ── The shared golden-fixture set ────────────────────────────────────────────
// Each case builds a .minspec/sessions/ dir under `root` and asks: is `candidate`
// occupied? Both engines must agree.
interface Fixture {
  name: string;
  records: (root: string) => (SessionPresenceRecord | { __corrupt: string })[];
  candidate: (root: string) => string;
  expected: boolean; // true = occupied
}

const FIXTURES: Fixture[] = [
  {
    name: 'empty dir ⇒ occupied',
    records: () => [],
    candidate: (r) => r,
    expected: true,
  },
  {
    name: 'single live record claiming this root ⇒ occupied',
    records: (r) => [baseRecord({ worktreeRoot: r })],
    candidate: (r) => r,
    expected: true,
  },
  {
    name: 'live record elsewhere, none here ⇒ dormant',
    records: () => [baseRecord({ worktreeRoot: '/other/tree' })],
    candidate: (r) => r,
    expected: false,
  },
  {
    name: 'all records stale-by-1s ⇒ occupied (no demonstrable live session)',
    records: () => [
      baseRecord({ worktreeRoot: '/other/tree', lastSeen: iso(-(STALE_SECS + 1) * 1000) }),
    ],
    candidate: (r) => r,
    expected: true,
  },
  {
    name: 'live elsewhere + dead-pid claim here ⇒ dormant for this root',
    records: (r) => [
      baseRecord({ worktreeRoot: '/other/live' }),
      baseRecord({ worktreeRoot: r, pid: deadPid() }),
    ],
    candidate: (r) => r,
    expected: false,
  },
  {
    name: 'corrupt record ⇒ occupied (cannot attribute), even with a live peer elsewhere',
    records: (_r) => [baseRecord({ worktreeRoot: '/other' }), { __corrupt: '{ not json' }],
    candidate: (r) => r,
    expected: true,
  },
  {
    name: 'same worktreeRoot via trailing-slash candidate ⇒ occupied',
    records: (r) => [baseRecord({ worktreeRoot: r })],
    candidate: (r) => r + '/',
    expected: true,
  },
  {
    name: 'empty-allowlist live peer here still occupies (gate ignores allowlist)',
    records: (r) => [baseRecord({ worktreeRoot: r, fileAllowlist: [] })],
    candidate: (r) => r,
    expected: true,
  },
];

function buildFixture(fx: Fixture): { root: string; candidate: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-'));
  const sdir = path.join(root, '.minspec', 'sessions');
  fs.mkdirSync(sdir, { recursive: true });
  let i = 0;
  for (const rec of fx.records(root)) {
    if ('__corrupt' in rec) {
      fs.writeFileSync(path.join(sdir, `corrupt-${i++}.session.json`), rec.__corrupt);
    } else {
      fs.writeFileSync(path.join(sdir, `${rec.sessionId}.session.json`), JSON.stringify(rec, null, 2) + '\n');
    }
  }
  return { root, candidate: fx.candidate(root) };
}

describe('FR-14 parity: TS isCheckoutOccupied ≡ bash --checkout-occupied', () => {
  for (const fx of FIXTURES) {
    it(`${fx.name}`, () => {
      const { root, candidate } = buildFixture(fx);
      try {
        const ts = isCheckoutOccupied(root, candidate);
        const bash = bashOccupied(root, candidate);
        expect(ts, `TS verdict for "${fx.name}"`).toBe(fx.expected);
        expect(bash, `bash verdict for "${fx.name}"`).toBe(fx.expected);
        expect(ts, `TS≡bash for "${fx.name}"`).toBe(bash);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

describe('FR-3/FR-14 constant tie-back: bash mirrors presence.ts', () => {
  const src = fs.readFileSync(DRAIN, 'utf-8');
  it('declares PRESENCE_HEARTBEAT_SECS / PRESENCE_STALE_SECS with the MUST-equal tie-back', () => {
    expect(src).toMatch(/PRESENCE_HEARTBEAT_SECS=30/);
    expect(src).toMatch(/PRESENCE_STALE_SECS=120/);
    expect(src).toMatch(/MUST equal presence\.ts/);
  });
  it('the pairing (stale = 4 × heartbeat) is documented', () => {
    expect(src).toMatch(/4 × PRESENCE_HEARTBEAT_SECS|= 4 ×/);
  });
});

// ── Gated-ff behaviour (rule #8 / #168 / DR-051 §4a) ──────────────────────────

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim();
}

/**
 * Build: a bare origin at C2, a `primary` checkout that is the drain's root (holds
 * the presence dir) parked on a non-`main` `host` branch, and `sibling` (a linked
 * worktree ON `main`, stale at C1). Only ONE worktree of a repo can hold `main`, so
 * the primary is parked off-main — realistic (rule #8: sessions live in their own
 * worktrees) and it keeps the primary G1-skipped so the occupancy gate is what the
 * tests exercise on the sibling. The drain script is copied into primary/scripts so
 * PRIMARY_ROOT resolves to `primary` and `git worktree list` enumerates both.
 */
function buildRepo(root: string): { primary: string; sibling: string; c1: string; c2: string } {
  const origin = path.join(root, 'origin.git');
  const primary = path.join(root, 'primary');
  fs.mkdirSync(origin);
  git(origin, 'init', '--bare', '-b', 'main');
  git(root, 'clone', origin, primary);
  // Mirror the real repo: .minspec/sessions/ is gitignored, so a live session's
  // presence file NEVER dirties its worktree. This is what makes the #846 scenario
  // possible — a live but CLEAN on-main sibling that G2 (content-clean) waves through,
  // leaving occupancy (G3) as the ONLY guard against ff'ing a live tree.
  fs.writeFileSync(path.join(primary, '.gitignore'), '.minspec/sessions/\n');
  fs.writeFileSync(path.join(primary, 'a.txt'), 'c1');
  git(primary, 'add', '.');
  git(primary, 'commit', '-m', 'c1');
  git(primary, 'push', 'origin', 'main');
  const c1 = git(primary, 'rev-parse', 'HEAD');

  // sibling linked worktree on main, at C1 (created BEFORE primary leaves main).
  const sibling = path.join(root, 'sibling');
  git(primary, 'checkout', '-b', 'host'); // park primary off main so sibling can hold main
  git(primary, 'worktree', 'add', sibling, 'main');

  // origin advances to C2 (a second clone), leaving primary + sibling stale.
  const other = path.join(root, 'other');
  git(root, 'clone', origin, other);
  fs.writeFileSync(path.join(other, 'b.txt'), 'c2');
  git(other, 'add', '.');
  git(other, 'commit', '-m', 'c2');
  git(other, 'push', 'origin', 'main');
  const c2 = git(other, 'rev-parse', 'HEAD');
  expect(c2).not.toBe(c1);

  // Refresh primary's remote-tracking ref so origin/main is known locally, and copy
  // the drain script in so SCRIPT_DIR→PRIMARY_ROOT == primary.
  git(primary, 'fetch', 'origin', 'main');
  fs.mkdirSync(path.join(primary, 'scripts'), { recursive: true });
  fs.copyFileSync(DRAIN, path.join(primary, 'scripts', 'drain-inbox.sh'));
  // `drain-inbox.sh` sources scripts/lib/gh-bot.sh at load (#1352 — its reconciler
  // writes must carry the bot identity). A fixture that copies the script without
  // its lib/ is not a faithful primary checkout: the script dies at line 1 and every
  // parity case fails for a reason that has nothing to do with presence. Mirror the
  // real dependency rather than making the source conditional, which would let a
  // missing helper silently downgrade an agent write to the human's identity.
  fs.cpSync(path.join(path.dirname(DRAIN), 'lib'), path.join(primary, 'scripts', 'lib'), {
    recursive: true,
  });
  return { primary, sibling, c1, c2 };
}

/**
 * Write a live presence record into `sessionsRoot`'s OWN `.minspec/sessions/`, tagged
 * with `worktreeRoot`. In production a session ALWAYS writes into its own worktree
 * (`sessionsRoot === worktreeRoot`); the gate must therefore read every worktree's own
 * dir, not just the primary's (PR #846). Passing a `worktreeRoot` that differs from
 * `sessionsRoot` reproduces the OLD masking bug on purpose and should not be needed.
 */
function writeLiveClaim(sessionsRoot: string, worktreeRoot: string): void {
  const sdir = path.join(sessionsRoot, '.minspec', 'sessions');
  fs.mkdirSync(sdir, { recursive: true });
  const rec = baseRecord({ worktreeRoot });
  fs.writeFileSync(path.join(sdir, `${rec.sessionId}.session.json`), JSON.stringify(rec, null, 2) + '\n');
}

/** Run one `--sync-checkouts` pass. Presence dir lives under `primary`. */
function runSync(primary: string, extraEnv: Record<string, string> = {}): void {
  execFileSync('bash', [path.join(primary, 'scripts', 'drain-inbox.sh'), '--sync-checkouts'], {
    encoding: 'utf-8',
    // Disable the run-dir self-refresh machinery — not under test here.
    env: { ...process.env, MINSPEC_DRAIN_SELF_REFRESH: '0', MINSPEC_DRAIN_RUN_DIR: path.join(primary, '..', 'norun'), ...extraEnv },
  });
}

describe('sync_shared_checkouts: gated fast-forward (rule #8 / #168)', () => {
  it('ff\'s a DORMANT, on-main, clean SIBLING worktree to origin/main; leaves the OCCUPIED primary alone', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gatedff-'));
    try {
      const { primary, sibling, c1, c2 } = buildRepo(root);
      // The launching session occupies the PRIMARY (its own checkout). The sibling
      // is dormant (no live claim). Expect: sibling ff→C2, primary stays at C1.
      writeLiveClaim(primary, primary);
      runSync(primary);
      expect(git(sibling, 'rev-parse', 'HEAD'), 'dormant sibling should ff to C2').toBe(c2);
      expect(git(primary, 'rev-parse', 'HEAD'), 'occupied primary must NOT be ff\'d').toBe(c1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to ff a sibling that a LIVE session claims (occupied ⇒ fetch-only)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gatedff-occ-'));
    try {
      const { primary, sibling, c1 } = buildRepo(root);
      // A live claim on BOTH checkouts ⇒ both occupied ⇒ neither ff'd. Each session
      // records into ITS OWN worktree's sessions dir (the real write path) — the
      // sibling's record lives in sibling/.minspec/sessions/, NOT the primary's.
      writeLiveClaim(primary, primary);
      writeLiveClaim(sibling, sibling);
      runSync(primary);
      expect(git(sibling, 'rev-parse', 'HEAD'), 'occupied sibling must stay stale').toBe(c1);
      expect(git(primary, 'rev-parse', 'HEAD')).toBe(c1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('OCCUPIES an on-main sibling whose LIVE record lives in the SIBLING\'s OWN sessions dir (PR #846 — per-worktree read)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gatedff-perwt-'));
    try {
      const { primary, sibling, c1 } = buildRepo(root);
      // The launcher is live on the primary, so the gate is NOT merely the "nobody
      // live" fail-safe: presence IS demonstrably running. A SECOND live session runs
      // in the on-main sibling and, as in production, records itself into the SIBLING's
      // OWN .minspec/sessions/ — never the primary's. A primary-only read (pre-#846)
      // would see no claim on the sibling, call it DORMANT, and ff a LIVE clean tree —
      // the exact rule-#8/#168 corruption DR-065 says is impossible.
      writeLiveClaim(primary, primary);
      writeLiveClaim(sibling, sibling);
      runSync(primary);
      expect(git(sibling, 'rev-parse', 'HEAD'), 'live on-main sibling must NOT be ff\'d').toBe(c1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to ff a DIRTY dormant sibling (G2: content-clean required)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gatedff-dirty-'));
    try {
      const { primary, sibling, c1 } = buildRepo(root);
      writeLiveClaim(primary, primary); // primary occupied; sibling dormant but dirty
      fs.writeFileSync(path.join(sibling, 'dirty.txt'), 'uncommitted');
      runSync(primary);
      expect(git(sibling, 'rev-parse', 'HEAD'), 'dirty sibling must not be ff\'d').toBe(c1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to ff a dormant sibling that is OFF the default branch (G1)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gatedff-branch-'));
    try {
      const { primary, sibling, c1 } = buildRepo(root);
      writeLiveClaim(primary, primary);
      git(sibling, 'checkout', '-b', 'feature'); // off main
      runSync(primary);
      expect(git(sibling, 'rev-parse', 'HEAD'), 'off-main sibling must not be ff\'d').toBe(c1);
      expect(git(sibling, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feature');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  describe('parked primary is reported loudly (#1901)', () => {
    const syncStderr = (primary: string, extraEnv: Record<string, string> = {}): string => {
      const res = spawnSync('bash', [path.join(primary, 'scripts', 'drain-inbox.sh'), '--sync-checkouts'], {
        encoding: 'utf-8',
        env: { ...process.env, MINSPEC_DRAIN_SELF_REFRESH: '0', MINSPEC_DRAIN_RUN_DIR: path.join(primary, '..', 'norun'), ...extraEnv },
      });
      expect(res.status, res.stderr).toBe(0); // a crashed pass must not read as "silent"
      return res.stderr;
    };

    /** Commit `files` (null deletes one) on origin's main, as another session's merge would. */
    const advanceMain = (root: string, files: Record<string, string | null>): void => {
      const other = path.join(root, 'other');
      for (const [name, body] of Object.entries(files)) {
        if (body === null) fs.rmSync(path.join(other, name));
        else fs.writeFileSync(path.join(other, name), body);
      }
      git(other, 'add', '-A');
      git(other, 'commit', '-q', '-m', 'main moves on');
      git(other, 'push', '-q', 'origin', 'main');
    };

    const commitOnHost = (primary: string, name: string, body: string): void => {
      fs.writeFileSync(path.join(primary, name), body);
      git(primary, 'add', name);
      git(primary, 'commit', '-q', '-m', `host: ${name}`);
    };

    const withRepo = (check: (root: string, primary: string, sibling: string) => void): void => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parked-'));
      try {
        const { primary, sibling } = buildRepo(root);
        check(root, primary, sibling);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    };

    it('names the branch, the recovery command, and stranded=no for a branch with no unique content', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parked-clean-'));
      try {
        const { primary } = buildRepo(root); // primary is parked on 'host' at C1 (behind origin/main)
        const out = syncStderr(primary);
        expect(out).toContain('PARKED PRIMARY');
        expect(out).toContain("'host'");
        expect(out).toContain('Stranded work: no');
        expect(out).toContain(`switch main`);
        expect(git(primary, 'rev-parse', '--abbrev-ref', 'HEAD'), 'report-only: HEAD not moved').toBe('host');
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('reports stranded=yes when the parked branch holds content absent from origin/main', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parked-stranded-'));
      try {
        const { primary } = buildRepo(root);
        fs.writeFileSync(path.join(primary, 'unique.txt'), 'only here\n');
        git(primary, 'add', 'unique.txt');
        git(primary, 'commit', '-m', 'unique');
        expect(syncStderr(primary)).toContain('Stranded work: yes');
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('stranded=no when main EDITED a file after the fork and the branch has no work of its own', () => {
      withRepo((root, primary) => {
        advanceMain(root, { 'a.txt': 'rewritten on main' });
        const out = syncStderr(primary);
        expect(out).toContain('Stranded work: no');
        expect(out).toContain('(0 commit(s) ahead');
      });
    });

    it('stranded=no for a squash-merged branch, even after main moved on', () => {
      withRepo((root, primary) => {
        commitOnHost(primary, 'x.txt', 'one\n');
        commitOnHost(primary, 'x.txt', 'one\ntwo\n');
        advanceMain(root, { 'x.txt': 'one\ntwo\n' }); // both commits, landed as one
        advanceMain(root, { 'a.txt': 'rewritten on main' });
        const out = syncStderr(primary);
        expect(out).toContain('Stranded work: no');
        expect(out).toContain('(2 commit(s) ahead');
      });
    });

    it('stranded=yes when the only work on the branch is a deletion', () => {
      withRepo((_root, primary) => {
        git(primary, 'rm', '-q', 'a.txt');
        git(primary, 'commit', '-q', '-m', 'delete a.txt');
        expect(syncStderr(primary)).toContain('Stranded work: yes');
      });
    });

    it('stranded=unknown, never no, when the branch conflicts with main', () => {
      withRepo((root, primary) => {
        commitOnHost(primary, 'a.txt', 'host version');
        advanceMain(root, { 'a.txt': 'main version' });
        expect(syncStderr(primary)).toContain('Stranded work: unknown');
      });
    });

    it('stranded=unknown, never no, when git cannot compare the two histories', () => {
      withRepo((_root, primary) => {
        git(primary, 'checkout', '-q', '--orphan', 'unrelated');
        git(primary, 'commit', '-q', '-m', 'unrelated root');
        expect(syncStderr(primary)).toContain('Stranded work: unknown');
      });
    });

    // git before 2.38 has no `merge-tree --write-tree` and exits 128. The exit-0-and-silent
    // case is a git that answers nothing: no answer must never compare equal to "same tree".
    it.each([
      ['refuses merge-tree --write-tree, as git before 2.38 does', 'merge-tree', 128],
      ['prints nothing for merge-tree but exits 0', 'merge-tree', 0],
      ['cannot read the tree of origin/main', 'origin/main^{tree}', 128],
    ])('stranded=unknown, never no, when git %s', (_why, refusedArg, status) => {
      withRepo((root, primary) => {
        const realGit = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
        const bin = path.join(root, 'bin');
        const calls = path.join(root, 'refused.log');
        fs.mkdirSync(bin);
        fs.writeFileSync(
          path.join(bin, 'git'),
          `#!/usr/bin/env bash\nfor a in "$@"; do\n  if [[ "$a" == '${refusedArg}' ]]; then echo x >> '${calls}'; exit ${status}; fi\ndone\nexec '${realGit}' "$@"\n`,
          { mode: 0o755 },
        );
        expect(syncStderr(primary), 'control: the real git says no').toContain('Stranded work: no');
        const out = syncStderr(primary, { PATH: `${bin}:${process.env.PATH ?? ''}` });
        expect(fs.existsSync(calls), 'control: the refused call was made').toBe(true);
        expect(out).toContain('Stranded work: unknown');
      });
    });

    it('only reports: no ref, index or file of the parked primary changes, whatever the answer', () => {
      withRepo((root, primary) => {
        const state = (): string[] => [
          git(primary, 'for-each-ref'),
          fs.readFileSync(path.join(primary, '.git', 'HEAD'), 'utf-8'),
          fs.readFileSync(path.join(primary, '.git', 'index')).toString('base64'),
          fs.readFileSync(path.join(primary, 'a.txt'), 'utf-8'),
          git(primary, '--no-optional-locks', 'status', '--porcelain'),
        ];
        const unchangedWhile = (answer: string): void => {
          git(primary, 'fetch', '-q', 'origin', 'main'); // the pass fetches too; do it first
          const before = state();
          expect(syncStderr(primary)).toContain(`Stranded work: ${answer}`);
          expect(state()).toEqual(before);
        };
        unchangedWhile('no');
        commitOnHost(primary, 'a.txt', 'host version');
        fs.writeFileSync(path.join(primary, 'a.txt'), 'uncommitted edit');
        unchangedWhile('yes');
        advanceMain(root, { 'a.txt': 'main version' });
        unchangedWhile('unknown');
      });
    });

    it('says that the answer covers committed work only', () => {
      withRepo((_root, primary) => {
        fs.writeFileSync(path.join(primary, 'a.txt'), 'uncommitted edit');
        expect(syncStderr(primary)).toMatch(/Stranded work: no \(.*committed work only/);
      });
    });

    it('an unreadable HEAD is reported as unknown; only a real detached HEAD says detached', () => {
      withRepo((_root, primary) => {
        git(primary, 'checkout', '-q', '--detach');
        expect(syncStderr(primary)).toContain("'(detached)'");
        git(primary, 'checkout', '-q', '--orphan', 'unborn'); // no commit: rev-parse HEAD fails
        const out = syncStderr(primary);
        expect(out).toContain("'(unknown)'");
        expect(out).toContain('Stranded work: unknown');
      });
    });

    /** Run the script copy from a linked feature worktree, with no MINSPEC_DRAIN_PRIMARY_ROOT override (the session-start path). */
    const syncFromLinkedWorktree = (root: string, primary: string): { out: string; feature: string } => {
      const feature = path.join(root, 'feature-wt');
      git(primary, 'worktree', 'add', '-q', '-b', 'feature-x', feature, 'host');
      fs.mkdirSync(path.join(feature, 'scripts'), { recursive: true });
      fs.copyFileSync(DRAIN, path.join(feature, 'scripts', 'drain-inbox.sh'));
      fs.cpSync(path.join(path.dirname(DRAIN), 'lib'), path.join(feature, 'scripts', 'lib'), { recursive: true });
      const env = { ...process.env } as Record<string, string | undefined>;
      delete env.MINSPEC_DRAIN_PRIMARY_ROOT;
      const res = spawnSync('bash', [path.join(feature, 'scripts', 'drain-inbox.sh'), '--sync-checkouts'], {
        encoding: 'utf-8',
        env: { ...env, MINSPEC_DRAIN_SELF_REFRESH: '0', MINSPEC_DRAIN_RUN_DIR: path.join(root, 'norun') },
      });
      expect(res.status, res.stderr).toBe(0);
      return { out: res.stderr, feature };
    };

    it('run from a linked worktree: reports the real primary, never the worktree it runs from', () => {
      withRepo((root, primary) => {
        const { out, feature } = syncFromLinkedWorktree(root, primary);
        expect(out).toContain(`PARKED PRIMARY ${primary} `);
        expect(out).not.toContain(`'${feature}'`);
        expect(out).not.toContain(`PARKED PRIMARY ${feature}`);
      });
    });

    it('run from a linked worktree: silent when the primary is on the default branch', () => {
      withRepo((root, primary, sibling) => {
        git(primary, 'worktree', 'remove', sibling);
        git(primary, 'switch', '-q', 'main');
        const { out } = syncFromLinkedWorktree(root, primary);
        expect(out).not.toContain('PARKED PRIMARY');
      });
    });

    it('is silent when the primary is on the default branch', () => {
      withRepo((_root, primary, sibling) => {
        expect(syncStderr(primary), 'control: parked, so reported').toContain('PARKED PRIMARY');
        // The sibling holds `main`, and one branch belongs in one worktree. git 2.43 lets
        // `checkout -B main` break that rule and git 2.56 refuses it, so free the branch first.
        git(primary, 'worktree', 'remove', sibling);
        git(primary, 'switch', '-q', 'main');
        expect(git(primary, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
        expect(syncStderr(primary)).not.toContain('PARKED PRIMARY');
      });
    });
  });

  describe('a guard that holds back a stale checkout says so (#4234)', () => {
    const withStale = (check: (primary: string, sibling: string, c1: string) => void): void => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'staleskip-'));
      try {
        const { primary, sibling, c1 } = buildRepo(root);
        check(primary, sibling, c1);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    };

    const skipLines = (primary: string, checkout: string): string[] => {
      const res = spawnSync('bash', [path.join(primary, 'scripts', 'drain-inbox.sh'), '--sync-checkouts'], {
        encoding: 'utf-8',
        env: { ...process.env, MINSPEC_DRAIN_SELF_REFRESH: '0', MINSPEC_DRAIN_RUN_DIR: path.join(primary, '..', 'norun') },
      });
      expect(res.status, res.stderr).toBe(0);
      return res.stderr.split('\n').filter((l) => l.includes(`SKIPPED stale checkout ${checkout} `));
    };

    const onlyRecord = (checkout: string): string => {
      const sdir = path.join(checkout, '.minspec', 'sessions');
      const names = fs.readdirSync(sdir);
      expect(names).toHaveLength(1);
      return path.join(sdir, names[0]);
    };

    it('G3: names the live session record that claims it, and leaves the checkout where it is', () => {
      withStale((primary, sibling, c1) => {
        writeLiveClaim(sibling, sibling);
        const lines = skipLines(primary, sibling);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('behind origin/main by 1 commit(s)');
        expect(lines[0]).toContain('G3: claimed by 1 live session record(s)');
        expect(lines[0]).toContain(onlyRecord(sibling));
        expect(git(sibling, 'rev-parse', 'HEAD')).toBe(c1);
      });
    });

    it('G3: says why when no record claims it but dormancy cannot be proved', () => {
      withStale((primary, sibling) => {
        expect(skipLines(primary, sibling)[0]).toContain('G3: no session record in any worktree');
        const sdir = path.join(primary, '.minspec', 'sessions');
        fs.mkdirSync(sdir, { recursive: true });
        fs.writeFileSync(path.join(sdir, 'bad.session.json'), '{ not json');
        expect(skipLines(primary, sibling)[0]).toContain(
          `G3: malformed session record ${path.join(sdir, 'bad.session.json')}`,
        );
      });
    });

    it('G1: names the branch of an off-main checkout', () => {
      withStale((primary, sibling) => {
        git(sibling, 'checkout', '-q', '-b', 'feature');
        const lines = skipLines(primary, sibling);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('G1: not on main (HEAD: feature)');
      });
    });

    it('G2: names an uncommitted path', () => {
      withStale((primary, sibling) => {
        fs.writeFileSync(path.join(sibling, 'dirty.txt'), 'uncommitted');
        const lines = skipLines(primary, sibling);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('G2: uncommitted changes, first: ?? dirty.txt');
      });
    });

    it('G4: reports local commits, and does not move the checkout', () => {
      withStale((primary, sibling) => {
        writeLiveClaim(primary, primary);
        fs.writeFileSync(path.join(sibling, 'local.txt'), 'local');
        git(sibling, 'add', 'local.txt');
        git(sibling, 'commit', '-q', '-m', 'local');
        const head = git(sibling, 'rev-parse', 'HEAD');
        const lines = skipLines(primary, sibling);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('G4: HEAD has local commits');
        expect(git(sibling, 'rev-parse', 'HEAD')).toBe(head);
      });
    });

    it('is silent for a held checkout that is not behind', () => {
      withStale((primary, sibling) => {
        git(sibling, 'merge', '-q', '--ff-only', 'origin/main');
        writeLiveClaim(sibling, sibling);
        expect(skipLines(primary, sibling)).toEqual([]);
      });
    });
  });

  it('kill-switch MINSPEC_DRAIN_GATED_FF=0 disables all ff (dormant sibling stays stale)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gatedff-killswitch-'));
    try {
      const { primary, sibling, c1 } = buildRepo(root);
      writeLiveClaim(primary, primary);
      runSync(primary, { MINSPEC_DRAIN_GATED_FF: '0' });
      expect(git(sibling, 'rev-parse', 'HEAD'), 'kill-switch ⇒ no ff').toBe(c1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('with NO live session anywhere (all-empty presence), nothing is ff\'d (fail-safe)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gatedff-nolive-'));
    try {
      const { primary, sibling, c1 } = buildRepo(root);
      // No presence dir at all ⇒ every checkout is "occupied" (fail-safe) ⇒ no ff.
      runSync(primary);
      expect(git(sibling, 'rev-parse', 'HEAD'), 'no live session ⇒ fail-safe, no ff').toBe(c1);
      expect(git(primary, 'rev-parse', 'HEAD')).toBe(c1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

// ── TS isCheckoutOccupied: per-worktree sessions aggregation (PR #846) ─────────
// The bash gated-ff tests above prove the SHELL reader; these prove the TS reader
// scans every worktree's OWN sessions dir too (bash⇔TS parity of the fix). A session
// records into ITS OWN worktree, so a primary-rooted read must still discover it.
describe('isCheckoutOccupied: per-worktree sessions aggregation (PR #846)', () => {
  it('a live record in the SIBLING\'s OWN dir OCCUPIES the sibling (read rooted at primary)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-perwt-'));
    try {
      const { primary, sibling } = buildRepo(root);
      writeLiveClaim(primary, primary); // launcher live on primary — defeats the fail-safe path
      writeLiveClaim(sibling, sibling); // sibling session in ITS OWN dir (real write path)
      // Pre-#846 this read only saw primary/.minspec/sessions/ and called the sibling
      // DORMANT; it must now aggregate the sibling's own dir and report OCCUPIED.
      expect(isCheckoutOccupied(primary, sibling)).toBe(true);
      expect(isCheckoutOccupied(primary, primary)).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('still reports a sibling DORMANT when only the launcher (on primary) is live', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-perwt-dormant-'));
    try {
      const { primary, sibling } = buildRepo(root);
      writeLiveClaim(primary, primary);
      expect(isCheckoutOccupied(primary, sibling)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
