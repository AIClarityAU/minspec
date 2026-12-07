/**
 * T0 - the command-line entry of `scripts/alta-self-merge.ts` runs the delegated-approval lane
 * (SPEC-296 tasks.md task 2.6; design E1, AC-12).
 *
 * The lane is switched on ONLY by the entry point passing `{ lane: true }` to `main`. A dropped
 * switch would leave the lane off in production with green runs, so this runs the script as a
 * real subprocess, with a stub `gh` first on PATH that logs its arguments and exits non-zero on
 * any write, in a fixture repository as cwd. The stub's answers are recorded from the same
 * scenario run in-process first, so the subprocess must make exactly those reads.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { main } from '../../../scripts/alta-self-merge';
import { LaneWorld, REPO } from './helpers/lane-seam-fixture';
import { useShellTimeout } from './helpers/shell-timeout';

useShellTimeout();

const ROOT = path.resolve(__dirname, '../../..');
const TSX = path.join(ROOT, 'node_modules/.bin/tsx');
const SCRIPT = path.join(ROOT, 'scripts/alta-self-merge.ts');

/** The fixture's delegation with a review date far ahead, so the test does not expire. */
const DELEGATIONS = JSON.stringify({
  version: 1,
  delegations: [
    {
      id: 'DLG-001',
      decision: 'DR-108',
      words: 'fixture words',
      said: '2026-10-17',
      source: 'fixture',
      repo: REPO,
      covers: ['spec-approval'],
      tiers: ['T1', 'T2', 'T3', 'T4'],
      reviewBy: '2099-12-31',
      tripwire: { metric: 'repeat-fix-share', max: 0.13 },
    },
  ],
});

const STUB_GH = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.GH_STUB_LOG, JSON.stringify(args) + '\\n');
if (args.includes('-X')) { process.stderr.write('stub gh: refusing a write\\n'); process.exit(1); }
const map = JSON.parse(fs.readFileSync(process.env.GH_STUB_MAP, 'utf-8'));
const key = JSON.stringify(args);
if (!(key in map)) { process.stderr.write('stub gh: unexpected call ' + key + '\\n'); process.exit(1); }
process.stdout.write(map[key]);
`;

const cleanEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  delete env.AI_REVIEW_APP;
  delete env.AI_REVIEW_BOT_LOGINS;
  return env;
};

describe('task 2.6 (entry point, --queue and rehearsal)', () => {
  let w: LaneWorld;
  let bin: string;
  let map: Record<string, string>;
  let inProcess: { code: number; out: string };

  beforeAll(() => {
    // Commit dates near the real clock: the subprocess reads its own `now`.
    w = new LaneWorld({ specs: [0], date: new Date(Date.now() - 86_400_000).toISOString(), delegations: DELEGATIONS });
    const code = w.commit(w.base0, { 'src/x.ts': 'export const x = 1;\n' }, 'feat: code');
    w.addLanePr(199, 0, { head: code });
    w.addLanePr(201, 0);
    w.advanceMain();
    w.snapshot();
    w.reset();

    // Record the reads the scenario makes, in-process, through the same main() in rehearsal.
    map = {};
    const recordingGh = (args: readonly string[]): string => {
      const out = w.gh(args);
      map[JSON.stringify(args)] = out;
      return out;
    };
    const lines: string[] = [];
    const so = vi.spyOn(process.stdout, 'write').mockImplementation((s) => {
      lines.push(String(s));
      return true;
    });
    try {
      inProcess = { code: main(['--repo', REPO, '--queue'], cleanEnv(), recordingGh, w.git, { lane: true }), out: lines.join('') };
    } finally {
      so.mockRestore();
    }

    // The fixture as a real remote of itself: the subprocess runs real `git fetch origin`.
    for (const [ref, sha] of Object.entries(w.remote)) w.repo.run(['update-ref', ref, sha]);
    w.repo.run(['remote', 'add', 'origin', w.repo.dir]);

    bin = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-entry-bin-'));
    fs.writeFileSync(path.join(bin, 'gh'), STUB_GH, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'map.json'), JSON.stringify(map));
  });

  afterAll(() => {
    w?.cleanup();
    if (bin) fs.rmSync(bin, { recursive: true, force: true });
  });

  const runEntry = (argv: readonly string[]): { status: number | null; stdout: string; log: string[][] } => {
    const log = path.join(bin, `log-${Math.random().toString(36).slice(2)}.jsonl`);
    fs.writeFileSync(log, '');
    const r = spawnSync(TSX, [SCRIPT, ...argv], {
      cwd: w.repo.dir,
      encoding: 'utf-8',
      env: { ...cleanEnv(), PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, GH_STUB_LOG: log, GH_STUB_MAP: path.join(bin, 'map.json'), GH_TOKEN: 'ghs_stub' },
      timeout: 120_000,
    });
    if (r.error) throw r.error;
    const calls = fs.readFileSync(log, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as string[]);
    return { status: r.status, stdout: r.stdout, log: calls };
  };

  it('the in-process rehearsal it is compared with would update #201 and write nothing', () => {
    expect(inProcess.code).toBe(0);
    expect(inProcess.out).toContain('"decision":"would-update"');
    expect(w.writes()).toHaveLength(0);
  });

  it('the entry point runs the lane: the pull-request list call is made (a dropped { lane: true } fails this)', () => {
    const r = runEntry(['--repo', REPO, '--queue']);
    expect(r.log.some((c) => c.some((a) => /\/pulls\?state=open&sort=created&direction=asc/.test(a)))).toBe(true);
    expect(r.status).toBe(0);
  });

  it('--queue with no --merge against a stub that refuses every write: exit 0, would-* lines, zero writes', () => {
    const r = runEntry(['--repo', REPO, '--queue']);
    expect(r.status).toBe(0);
    const lines = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({ lane: 'on' });
    expect(lines).toContainEqual(expect.objectContaining({ lane: true, decision: 'would-update', pr: 201 }));
    expect(r.log.filter((c) => c.includes('-X'))).toEqual([]);
    // The code pull request was dropped by the object screen: no API call names it.
    expect(r.log.filter((c) => c.some((a) => /\/(pulls|issues)\/199(\/|$)/.test(a)))).toEqual([]);
  });

  it('main([--repo, R]) still exits 2', () => {
    const se = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(main(['--repo', REPO], {}, () => '', () => Buffer.from(''), { lane: true })).toBe(2);
      expect(main(['--repo', REPO], {})).toBe(2);
    } finally {
      se.mockRestore();
    }
  });

  it('the subprocess exits 2 on missing arguments, through the same entry', () => {
    const r = spawnSync(TSX, [SCRIPT, '--repo', REPO], { cwd: w.repo.dir, encoding: 'utf-8', env: cleanEnv(), timeout: 120_000 });
    expect(r.status).toBe(2);
  });
});
