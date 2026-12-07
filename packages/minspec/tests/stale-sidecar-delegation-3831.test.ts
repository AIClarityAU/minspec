/**
 * #3831 - Rule 30 under a live delegation: "warn, re-approve" (founder, queue item b3831,
 * 2026-11-20). A stale SPEC approval is a WARNING, not a failure, only when a live
 * delegation read from the BASE covers a bot re-approval of the spec AND the change does
 * not touch the spec's approval record. Every other shape stays fatal, and anything
 * unreadable fails closed.
 *
 * The CLI cases build a real git repository (base commit + origin/main ref + a stale
 * working-tree edit) and run scripts/validate-frontmatter.ts as a subprocess. Every case
 * shares one fixture builder, and the covered case asserts exit 0, so the red cases
 * cannot be red for an unrelated reason. Two mutants prove the coverage and the
 * sidecar-untouched checks are each load-bearing.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyStaleDelegationCoverage, type StaleSidecar } from '../../../scripts/lib/stale-sidecar';
import { specHash } from '../../shared/src/canonical';
import { MINSPEC_GITIGNORE_ENTRIES } from '../src/lib/scaffold';
import { runTsxCli, REPO_ROOT } from './helpers/run-tsx-cli';

const SCRIPT = path.join(REPO_ROOT, 'scripts', 'validate-frontmatter.ts');
const SPEC = 'specs/x/SPEC-900-probe/requirements.md';
const SIDECAR = `.minspec/approvals/${SPEC}.json`;
const STALE_RE = /stale approval \(#1227\)/;
const FATAL_RE = /FAIL specs\/x\/SPEC-900-probe\/requirements\.md: stale approval/;

const body = (extra: string) =>
  `---\nid: SPEC-900\nstatus: planning\ntier: T3\n${extra}---\n\n# Probe\n\nOne sentence.\n\n## Acceptance Criteria\n\n- [ ] **Probe** - the probe holds. (FR-1)\n`;
const APPROVED = body('');
const EDITED = body('implements: [scripts/x.ts]\n');

const sidecarText = (content: string, approvedAt = '2026-01-01T00:00:00.000Z') =>
  JSON.stringify({
    specPath: SPEC,
    specHash: specHash(content),
    approvedAt,
    approvedBy: 'h@example.com',
    tier: 'T3',
    migrated: false,
    baselineBlob: '',
  });

const delegationsText = (reviewBy: string) =>
  JSON.stringify({
    version: 1,
    delegations: [
      {
        id: 'DLG-901',
        decision: 'DR-901',
        words: 'probe',
        said: '2026-01-01',
        source: 'test fixture',
        repo: 'AIClarityAU/minspec',
        covers: ['spec-approval'],
        tiers: ['T1', 'T2', 'T3', 'T4'],
        reviewBy,
        tripwire: { metric: 'repeat-fix-share', max: 0.13 },
      },
    ],
  });

interface Fixture {
  /** delegations.json on the base: text, or null for absent. */
  delegations?: string | null;
  /** Fix-commit subjects on the base history (drives the repeat-fix share). */
  fixes?: string[];
  /** The change also rewrites the approval record (still stale). */
  editSidecar?: boolean;
  /** Skip creating refs/remotes/origin/main (a shallow-CI-like clone with no base). */
  noBase?: boolean;
}

const DISTINCT_FIXES = Array.from({ length: 10 }, (_, i) => `fix(#${i + 1}): probe fix ${i + 1}`);

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('GIT_') || k === 'GITHUB_BASE_REF') continue;
    env[k] = v;
  }
  return env;
}

function git(dir: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=probe', '-c', 'user.email=probe@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd: dir, encoding: 'utf-8', env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

function build(f: Fixture): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-3831-'));
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['remote', 'add', 'origin', 'https://github.com/AIClarityAU/minspec.git']);
  write('.gitignore', `${MINSPEC_GITIGNORE_ENTRIES.join('\n')}\n`);
  write(SPEC, APPROVED);
  write(SIDECAR, sidecarText(APPROVED));
  const dlg = f.delegations === undefined ? delegationsText('2099-12-31') : f.delegations;
  if (dlg !== null) write('.minspec/delegations.json', dlg);
  // The delegation's decision record lives on the BASE only: it is removed from the working
  // tree below, so coverage can only have come from the base, never from the change.
  write('docs/decisions/DR-901.md', '---\nid: DR-901\nstatus: accepted\nkind: engineering\n---\n\n# DR-901\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'chore: base']);
  for (const s of f.fixes ?? DISTINCT_FIXES) git(dir, ['commit', '-q', '--allow-empty', '-m', s]);
  if (!f.noBase) git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  git(dir, ['checkout', '-q', '-b', 'edit']);
  fs.rmSync(path.join(dir, 'docs'), { recursive: true, force: true });
  // The change under validation: the approved spec is edited (a hashed field), so its record is stale.
  write(SPEC, EDITED);
  if (f.editSidecar) write(SIDECAR, sidecarText(APPROVED, '2026-02-02T00:00:00.000Z'));
  return dir;
}

function run(f: Fixture, script = SCRIPT): { status: number | null; out: string } {
  const dir = build(f);
  try {
    const r = runTsxCli(script, [], { cwd: dir, env: childEnv() });
    return { status: r.status, out: r.output };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function expectRan(out: string): void {
  expect(out, 'the validator must have actually run').toMatch(/validation error\(s\)|validation passed|non-fatal warning/);
  expect(out, 'Rule 30 must have seen the stale record').toMatch(STALE_RE);
}

describe('applyStaleDelegationCoverage (#3831, pure)', () => {
  const spec: StaleSidecar = { specPath: SPEC, kind: 'spec', recorded: 'a', current: 'b', fatal: true };
  const adr: StaleSidecar = { specPath: 'docs/decisions/DR-1.md', kind: 'adr', recorded: 'a', current: 'b', fatal: false };

  it('downgrades a covered spec finding', () => {
    const [j] = applyStaleDelegationCoverage([spec], () => ({ covered: true, detail: 'DLG-9' }));
    expect(j.fatal).toBe(false);
    expect(j.note).toContain('DLG-9');
  });
  it('keeps an uncovered spec finding fatal', () => {
    expect(applyStaleDelegationCoverage([spec], () => ({ covered: false, detail: 'no' }))[0].fatal).toBe(true);
  });
  it('a witness that throws is not covered (fail closed)', () => {
    const [j] = applyStaleDelegationCoverage([spec], () => {
      throw new Error('boom');
    });
    expect(j.fatal).toBe(true);
    expect(j.note).toContain('boom');
  });
  it('a truthy non-true answer is not covered', () => {
    const c = { covered: 'yes' as unknown as boolean, detail: 'x' };
    expect(applyStaleDelegationCoverage([spec], () => c)[0].fatal).toBe(true);
  });
  it('never asks the witness about a non-fatal finding', () => {
    let asked = 0;
    const [j] = applyStaleDelegationCoverage([adr], () => {
      asked++;
      return { covered: false, detail: 'x' };
    });
    expect(asked).toBe(0);
    expect(j.fatal).toBe(false);
    expect(j.note).toBeUndefined();
  });
});

describe('validate-frontmatter Rule 30 under a live delegation (#3831, CLI)', () => {
  it('(a) stale + covering live delegation + sidecar untouched: WARN, exit 0', () => {
    const { status, out } = run({});
    expectRan(out);
    expect(out).not.toMatch(FATAL_RE);
    expect(out).toMatch(/WARN specs\/x\/SPEC-900-probe\/requirements\.md: stale approval/);
    expect(out).toContain('covered by DLG-901');
    expect(status, out).toBe(0);
  });

  it('(b) stale with NO covering delegation (delegation for another repo): still fatal', () => {
    const other = delegationsText('2099-12-31').replace('AIClarityAU/minspec', 'AIClarityAU/elsewhere');
    const { status, out } = run({ delegations: other });
    expectRan(out);
    expect(out).toMatch(FATAL_RE);
    expect(out).toContain('no live delegation excuses it');
    expect(status).toBe(1);
  });

  it('(b2) stale with no delegations.json on the base: still fatal', () => {
    const { status, out } = run({ delegations: null });
    expectRan(out);
    expect(out).toMatch(FATAL_RE);
    expect(status).toBe(1);
  });

  it('(c) stale where the change also edits the approval record: still fatal', () => {
    const { status, out } = run({ editSidecar: true });
    expectRan(out);
    expect(out).toMatch(FATAL_RE);
    expect(out).toContain('also edits the approval record');
    expect(status).toBe(1);
  });

  it('(d1) delegation expired (reviewBy in the past): still fatal', () => {
    const { status, out } = run({ delegations: delegationsText('2020-01-01') });
    expectRan(out);
    expect(out).toMatch(FATAL_RE);
    expect(status).toBe(1);
  });

  it('(d2) delegation suspended (repeat-fix share over the tripwire): still fatal', () => {
    const { status, out } = run({ fixes: ['fix(#1): first', 'fix(#1): again', 'fix(#2): other'] });
    expectRan(out);
    expect(out).toMatch(FATAL_RE);
    expect(out).toContain('suspended');
    expect(status).toBe(1);
  });

  it('(e) unreadable delegations.json on the base: fatal (fail closed)', () => {
    const { status, out } = run({ delegations: '{ not json' });
    expectRan(out);
    expect(out).toMatch(FATAL_RE);
    expect(out).toContain('unreadable');
    expect(status).toBe(1);
  });

  it('(f) no base in the clone (shallow CI shape): fatal (fail closed)', () => {
    const { status, out } = run({ noBase: true });
    expectRan(out);
    expect(out).toMatch(FATAL_RE);
    expect(out).toContain('no merge-base');
    expect(status).toBe(1);
  });
});

describe('mutation controls (#3831): each check is load-bearing', () => {
  function replaceOnce(src: string, needle: string, repl: string): string {
    const n = src.split(needle).length - 1;
    if (n !== 1) throw new Error(`mutation needle occurs ${n} times, expected exactly 1: ${needle}`);
    return src.replace(needle, repl);
  }
  function withMutant<T>(mutate: (src: string) => string, fn: (script: string) => T): T {
    // Beside the original so its relative imports resolve; unique name, always removed.
    const mutant = path.join(REPO_ROOT, 'scripts', `.validate-frontmatter.mutant-3831-${process.pid}-${Date.now()}.ts`);
    fs.writeFileSync(mutant, mutate(fs.readFileSync(SCRIPT, 'utf-8')));
    try {
      return fn(mutant);
    } finally {
      fs.rmSync(mutant, { force: true });
    }
  }

  it('removing the delegation check turns (b) green, so (b) would catch it', () => {
    const other = delegationsText('2099-12-31').replace('AIClarityAU/minspec', 'AIClarityAU/elsewhere');
    const { out } = withMutant(
      (s) => replaceOnce(s, 'return { covered: v.covered === true, detail', 'return { covered: true, detail'),
      (m) => run({ delegations: other }, m),
    );
    expectRan(out);
    expect(out, 'mutant must downgrade the finding (test (b) asserts the opposite)').not.toMatch(FATAL_RE);
  });

  it('removing the sidecar-untouched check turns (c) green, so (c) would catch it', () => {
    const { out } = withMutant(
      (s) => replaceOnce(s, 'if (onDisk !== baseSidecar) {', 'if (false && onDisk !== baseSidecar) {'),
      (m) => run({ editSidecar: true }, m),
    );
    expectRan(out);
    expect(out, 'mutant must downgrade the finding (test (c) asserts the opposite)').not.toMatch(FATAL_RE);
  });
});
