/**
 * Fixture builder for the delegated-approval lane tests (SPEC-296).
 *
 * One real, throwaway git repository holds every head the tests judge: a `main` line with a
 * content pull request squashed in, and approval heads branched from it. Commits are made
 * through the working tree of that one repository, sequentially, so a suite builds it once.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { specHash } from '../../../shared/src/canonical';
import type { GitBytes } from '../../../../scripts/lib/alta-approval-only';

export const REPO = 'AIClarityAU/minspec';
export const BOT = 'minspec-sdd[bot]';
export const SPEC = 'specs/minspec/SPEC-900-fixture/requirements.md';
export const RECORD = `.minspec/approvals/${SPEC}.json`;
export const REVIEW_SLUG = 'aiclarity-minspec-review';
export const verdictUrl = (pr: number, id = 5): string => `https://github.com/${REPO}/pull/${pr}#issuecomment-${id}`;

export const DELEGATIONS = JSON.stringify(
  {
    version: 1,
    delegations: [
      {
        id: 'DLG-001',
        decision: 'DR-108',
        words: 'fixture words',
        said: '2026-10-17',
        source: 'fixture',
        repo: REPO,
        covers: ['spec-approval', 'engineering-dr-acceptance'],
        tiers: ['T1', 'T2', 'T3', 'T4'],
        reviewBy: '2027-01-17',
        tripwire: { metric: 'repeat-fix-share', max: 0.13 },
      },
    ],
  },
  null,
  2,
);

export const drText = (id: string, status: string): string =>
  ['---', `id: ${id}`, `status: ${status}`, 'date: 2026-10-30', '---', '', `# ${id}`, '', 'Decision text.', ''].join('\n');

export interface SpecOpts {
  readonly status?: string;
  readonly plan?: string;
  readonly body?: string;
  readonly tier?: string;
  readonly id?: string;
}

export const specText = (o: SpecOpts = {}): string =>
  [
    '---',
    `id: ${o.id ?? 'SPEC-900'}`,
    'type: requirements',
    `status: ${o.status ?? 'specifying'}`,
    `tier: ${o.tier ?? 'T3'}`,
    'phases:',
    '  specify: done',
    '  clarify: done',
    `  plan: ${o.plan ?? 'pending'}`,
    '---',
    '',
    `# ${o.id ?? 'SPEC-900'}`,
    '',
    o.body ?? 'The body the reviewer passed.',
    '',
  ].join('\n');

export const OPEN_CLARIFY_BODY = [
  'The body the reviewer passed.',
  '',
  '## Decisions needed (Clarify)',
  '',
  '**D1 - Pick one?**',
  '',
  '- (a) yes **(rec)**',
  '- (b) no',
].join('\n');

export const record = (content: string, over: Record<string, unknown> = {}, specPath = SPEC): string =>
  JSON.stringify(
    {
      specPath,
      specHash: specHash(content),
      approvedAt: '2026-12-03T10:00:00.000Z',
      approvedBy: BOT,
      tier: 'T3',
      migrated: false,
      baselineBlob: '',
      actor: BOT,
      basis: 'delegation:DLG-001',
      act: 'spec-approval',
      author: 'session:agent/spec-900',
      verdictBy: verdictUrl(100),
      ...over,
    },
    null,
    2,
  ) + '\n';

export type Changes = Readonly<Record<string, string | null>>;

export interface CommitOpts {
  /** Paths to commit with the executable bit (mode 100755). */
  readonly exec?: readonly string[];
  /** Committer and author date, ISO 8601. */
  readonly date?: string;
}

export class Repo {
  readonly dir: string;
  readonly git: GitBytes;

  constructor() {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-fixture-'));
    this.run(['init', '-q', '-b', 'main']);
    this.run(['config', 'user.name', 'fixture']);
    this.run(['config', 'user.email', 'fixture@example.invalid']);
    this.run(['config', 'commit.gpgsign', 'false']);
    this.git = (args) => execFileSync('git', args as string[], { cwd: this.dir, stdio: ['ignore', 'pipe', 'pipe'] });
  }

  run(args: readonly string[], env: NodeJS.ProcessEnv = {}): string {
    return execFileSync('git', args as string[], {
      cwd: this.dir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
  }

  /** Commit `changes` on top of `parent` (null = the first commit). Returns the new sha. */
  commit(parent: string | null, changes: Changes, msg: string, opts: CommitOpts = {}): string {
    if (parent !== null) this.run(['checkout', '-q', '-f', '--detach', parent]);
    for (const [rel, content] of Object.entries(changes)) {
      const abs = path.join(this.dir, rel);
      if (content === null) {
        this.run(['rm', '-q', '--', rel]);
        continue;
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
      this.run(['add', '--', rel]);
    }
    for (const rel of opts.exec ?? []) this.run(['update-index', '--chmod=+x', '--', rel]);
    const env = opts.date ? { GIT_AUTHOR_DATE: opts.date, GIT_COMMITTER_DATE: opts.date } : {};
    this.run(['commit', '-q', '--allow-empty', '-m', msg], env);
    return this.run(['rev-parse', 'HEAD']).trim();
  }

  /** A content pull request: its head commit off `parent`, and its squash on the main line. */
  landContent(parent: string, specContent: string, pr: number, extra: Changes = {}): { contentHead: string; base: string } {
    const contentHead = this.commit(parent, { [SPEC]: specContent, ...extra }, `write spec for #${pr}`);
    const base = this.commit(parent, { [SPEC]: specContent, ...extra }, `docs: write SPEC-900 (#${pr})`);
    return { contentHead, base };
  }

  cleanup(): void {
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
