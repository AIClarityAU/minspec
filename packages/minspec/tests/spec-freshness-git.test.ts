/**
 * SPEC-134 FR-16 / FR-17 - the local git reader and its adapter, against real repositories.
 *
 * A `git` wrapper first on PATH logs every git process, so these tests see what really ran:
 * the process count, what was read in a partial clone, and that the unchecked graph starts
 * no git. Controls prove the log can record something.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resolveNextTask, resolvePipeline, type Freshness } from '@aiclarity/shared';
import { approveSpec } from '../src/lib/approval';
import { buildArtifactGraph, buildCheckedArtifactGraph } from '../src/lib/artifact-graph';
import { readSpecFreshness } from '../src/lib/spec-freshness-git';
import { useShellTimeout } from './helpers/shell-timeout';

useShellTimeout();

const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf-8' }).trim();
const ORIGINAL_PATH = process.env.PATH;
let tmp: string;
let log: string;
let root: string;

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'minspec-freshness-')));
  log = path.join(tmp, 'git.log');
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  // `before-status`, when a test writes it, runs just before git status does.
  const hook = path.join(tmp, 'before-status');
  fs.writeFileSync(
    path.join(bin, 'git'),
    `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in *" status "*) [ -f '${hook}' ] && sh '${hook}' ;; esac
exec '${REAL_GIT}' "$@"
`,
    { mode: 0o755 },
  );
  process.env.PATH = `${bin}${path.delimiter}${ORIGINAL_PATH}`;
});
afterAll(() => {
  process.env.PATH = ORIGINAL_PATH;
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  root = fs.mkdtempSync(path.join(tmp, 'repo-'));
  git('init', '-q', '-b', 'main');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

/** Test setup calls the real git directly, so it never appears in the log. */
function git(...args: string[]): string {
  return execFileSync(REAL_GIT, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd: root,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}
function commit(message: string): string {
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', message);
  return git('rev-parse', 'HEAD');
}
function write(rel: string, text: string): string {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
  return full;
}
async function logged<T>(work: () => Promise<T> | T): Promise<{ result: T; calls: string[] }> {
  fs.writeFileSync(log, '');
  const result = await work();
  return { result, calls: fs.readFileSync(log, 'utf-8').split('\n').filter(Boolean) };
}

const specPath = (id: string) => `specs/${id}/requirements.md`;
interface Doc {
  deps?: string;
  owned?: string;
  body?: string;
  phase?: string;
  implement?: string;
}
function spec(id: string, o: Doc = {}): string {
  return [
    '---',
    `id: ${id}`,
    'type: requirements',
    'tier: T3',
    'status: planning',
    ...[o.deps ?? 'depends_on: []', o.owned ?? 'affects: [src/a.ts]'].filter(Boolean),
    'phases:',
    '  specify: done',
    '  clarify: done',
    `  plan: ${o.phase ?? 'in-progress'}`,
    '  tasks: pending',
    `  implement: ${o.implement ?? 'pending'}`,
    '---',
    '',
    `# ${id}`,
    '',
    o.body ?? 'Body.',
    '',
  ].join('\n');
}
/** Write and approve a spec, so it derives `planning`. */
function planned(id: string, o: Doc = {}, rel = specPath(id)): void {
  fs.mkdirSync(path.join(root, '.minspec'), { recursive: true }); // opt in
  approveSpec(root, write(rel, spec(id, o)), 'T3', 't@example.com');
}
async function freshness(id = 'SPEC-001'): Promise<Freshness | undefined> {
  return (await buildCheckedArtifactGraph(root)).specs.find((s) => s.id === id)?.freshness;
}
const names = (f: Freshness | undefined) => (f?.state === 'stale' ? f.changed.map((c) => c.name) : f);
const reason = (f: Freshness | undefined) => (f?.state === 'unknown' ? f.reason : `not unknown: ${f?.state}`);

describe('changed files (FR-16)', () => {
  it('nothing changed is fresh, with a derived baseline at the commit that wrote the spec', async () => {
    write('src/a.ts', '1');
    planned('SPEC-001');
    const wrote = commit('spec');
    write('other.ts', 'x');
    commit('unrelated');
    expect(await freshness()).toEqual({ state: 'fresh', baseline: { commit: wrote, derived: true } });
  });

  for (const n of [1, 2, 5]) {
    it(`each of ${n} implements: or affects: files is seen when it changes`, async () => {
      const files = Array.from({ length: n }, (_, i) => `src/f${i}.ts`);
      files.forEach((f) => write(f, '1'));
      planned('SPEC-001', { owned: `implements: [${files[0]}]\naffects: [${files.slice(1).join(', ')}]` });
      commit('spec');
      for (const [i, f] of files.entries()) {
        write(f, '2');
        commit(`change ${f}`);
        expect(names(await freshness())).toEqual(files.slice(0, i + 1));
      }
    });
  }

  it('counts edits in the working tree: unstaged, staged, deleted and untracked', async () => {
    for (const f of ['a', 'b', 'c', 'same']) write(`src/${f}.ts`, '1');
    planned('SPEC-001', { owned: 'affects: [src/a.ts, src/b.ts, src/c.ts, src/new.ts, src/same.ts, src/later.ts]' });
    commit('spec');
    expect((await freshness())?.state).toBe('fresh');
    write('src/a.ts', '2');
    write('src/b.ts', '2');
    git('add', 'src/b.ts');
    fs.rmSync(path.join(root, 'src/c.ts'));
    write('src/new.ts', '1');
    expect(names(await freshness())).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/new.ts']);
  });

  it('a folder changes when a file inside it does, and not when a similar name does', async () => {
    write('src/lib/a.ts', '1');
    write('src/library.ts', '1');
    planned('SPEC-001', { owned: 'affects: [src/lib/]' });
    commit('spec');
    write('src/library.ts', '2');
    expect((await freshness())?.state).toBe('fresh');
    write('src/lib/deep/b.ts', '1');
    expect(names(await freshness())).toEqual(['src/lib/']);
    commit('committed');
    expect(names(await freshness())).toEqual(['src/lib/']);
  });

  it('works when the project is a folder inside the repository', async () => {
    const top = root;
    root = path.join(top, 'pkg');
    write('src/a.ts', '1');
    planned('SPEC-001', { deps: 'depends_on: [SPEC-002]' });
    write(specPath('SPEC-002'), spec('SPEC-002'));
    commit('spec');
    expect((await freshness())?.state).toBe('fresh');
    write('src/a.ts', '2');
    write(specPath('SPEC-002'), spec('SPEC-002', { body: 'New.' }));
    expect(names(await freshness())).toEqual(['src/a.ts', 'SPEC-002']);
    root = top;
  });
});

describe('changed targets (FR-16): the SPEC-135 on SPEC-026 case', () => {
  for (const n of [1, 3]) {
    it(`a changed target among ${n} is listed; a lifecycle-only edit is not`, async () => {
      const ids = Array.from({ length: n }, (_, i) => `SPEC-${100 + i}`);
      ids.forEach((id) => write(specPath(id), spec(id)));
      planned('SPEC-001', { deps: `depends_on: [${ids.join(', ')}]` });
      commit('specs');
      const last = ids[n - 1];
      write(specPath(last), spec(last, { implement: 'done' }));
      commit('lifecycle only');
      expect((await freshness())?.state).toBe('fresh');
      write(specPath(last), spec(last, { body: 'Different.' }));
      expect(names(await freshness())).toEqual([last]); // uncommitted
      commit('body');
      expect(names(await freshness())).toEqual([last]);
    });
  }

  it('an id that matches nothing, or matches two files, is unknown and named', async () => {
    planned('SPEC-001', { deps: 'depends_on: [SPEC-404, DR-007]' });
    for (const name of ['a', 'b']) write(`docs/decisions/DR-007-${name}.md`, '---\nid: DR-007\nstatus: accepted\n---\n');
    commit('spec');
    expect(reason(await freshness())).toContain('SPEC-404: no spec, decision record or epic has this id');
    expect(reason(await freshness())).toContain('DR-007: more than one file has this id');
  });
});

describe('the derived baseline (FR-15): the last commit that changed the canonical content', () => {
  beforeEach(() => {
    write('src/a.ts', '1');
    commit('start');
  });

  it('a lifecycle-only commit does not move it, and a body edit does', async () => {
    planned('SPEC-001');
    const wrote = commit('spec');
    write(specPath('SPEC-001'), spec('SPEC-001', { phase: 'done' }));
    commit('phases only');
    expect((await freshness())?.baseline?.commit).toBe(wrote);
    planned('SPEC-001', { body: 'Edited.' });
    const edited = commit('edit');
    expect((await freshness())?.baseline?.commit).toBe(edited);
  });

  for (const style of ['--no-ff', '--no-ff --no-commit']) {
    it(`sees a change on main that the spec's branch never had (merge ${style})`, async () => {
      git('checkout', '-q', '-b', 'side');
      planned('SPEC-001');
      const wrote = commit('spec on a branch');
      git('checkout', '-q', 'main');
      write('src/a.ts', '2');
      commit('changed on main after the branch point');
      git('merge', '-q', ...style.split(' '), '-m', 'merge', 'side');
      if (style.includes('--no-commit')) commit('merge');
      expect(git('rev-list', '--parents', '-n1', 'HEAD').split(' ')).toHaveLength(3);
      const f = await freshness();
      expect(f?.baseline?.commit).toBe(wrote);
      expect(names(f)).toEqual(['src/a.ts']);
    });
  }

  it('moving the spec does not move the baseline past a change, even with a lifecycle edit', async () => {
    write(specPath('SPEC-001'), spec('SPEC-001'));
    const wrote = commit('spec');
    write('src/a.ts', '2');
    commit('change');
    fs.rmSync(path.join(root, specPath('SPEC-001')));
    planned('SPEC-001', { phase: 'done' }, 'specs/moved/SPEC-001/requirements.md');
    commit('move');
    const f = await freshness();
    expect(f?.baseline?.commit).toBe(wrote);
    expect(names(f)).toEqual(['src/a.ts']);
  });

  it('a move that a merge hides is unknown, not a guess', async () => {
    write(specPath('SPEC-001'), spec('SPEC-001'));
    commit('spec');
    git('checkout', '-q', '-b', 'side');
    write(specPath('SPEC-001'), spec('SPEC-001', { body: 'Side.' }));
    commit('edit at the old path');
    git('checkout', '-q', 'main');
    const moved = 'specs/moved/SPEC-001/requirements.md';
    fs.mkdirSync(path.join(root, path.dirname(moved)), { recursive: true });
    git('mv', specPath('SPEC-001'), moved);
    commit('move');
    git('merge', '-q', '--no-ff', '--no-commit', '-s', 'ours', 'side');
    planned('SPEC-001', { body: 'Side.' }, moved);
    commit('merge');
    expect(reason(await freshness())).toContain('could not be followed through merge');
  });

  it('a new HEAD is read again, not served from the cached history', async () => {
    planned('SPEC-001');
    commit('spec');
    expect((await freshness())?.state).toBe('fresh');
    write('src/a.ts', '2');
    commit('change');
    expect(names(await freshness())).toEqual(['src/a.ts']);
  });
});

describe('what cannot be read is unknown, with its reason (INV-2)', () => {
  it('an untracked spec, and a spec whose text is not committed', async () => {
    commit('empty');
    planned('SPEC-001');
    expect(reason(await freshness())).toBe('the spec is not committed to git');
    commit('spec');
    planned('SPEC-001', { body: 'Not committed.' });
    expect(reason(await freshness())).toBe("the spec's current text is not committed to git");
  });

  it('no commits, and no repository', async () => {
    planned('SPEC-001');
    expect(reason(await freshness())).toBe('this repository has no commits');
    fs.rmSync(path.join(root, '.git'), { recursive: true });
    expect(reason(await freshness())).toBe('this folder is not in a git working tree');
  });

  it('a shallow clone', async () => {
    planned('SPEC-001');
    commit('spec');
    commit('second');
    const source = root;
    root = path.join(source, '..', `${path.basename(source)}-shallow`);
    execFileSync(REAL_GIT, ['clone', '-q', '--depth', '1', `file://${source}`, root], { stdio: 'ignore' });
    expect(reason(await freshness())).toContain('shallow clone');
    fs.rmSync(root, { recursive: true });
    root = source;
  });

  it('git missing, and a check that runs out of time', async () => {
    planned('SPEC-001');
    commit('spec');
    const saved = process.env.PATH;
    try {
      process.env.PATH = path.join(tmp, 'nothing-here');
      expect(reason(await freshness())).toBe('git could not be run');
    } finally {
      process.env.PATH = saved;
    }
    const request = {
      id: 'SPEC-001', specFile: path.join(root, specPath('SPEC-001')), files: [], targets: [], problems: [],
    };
    const result = await readSpecFreshness(root, [request], 1);
    expect(reason(result.get('SPEC-001'))).toContain('took longer than');
  });

  it('a commit that lands during the check, which would otherwise hide the edit it holds', async () => {
    write('src/a.ts', '1');
    planned('SPEC-001');
    commit('spec');
    write('src/a.ts', '2');
    const hook = path.join(tmp, 'before-status');
    const as = '-c user.name=t -c user.email=t@example.com';
    fs.writeFileSync(hook, `cd '${root}' && '${REAL_GIT}' ${as} commit -qam during\n`);
    try {
      expect(reason(await freshness())).toBe('the checked-out commit changed during the check');
    } finally {
      fs.rmSync(hook);
    }
    expect(names(await freshness())).toEqual(['src/a.ts']);
  });

  it('edits git is told to ignore, ignored files, separate repositories, patterns and outside paths', async () => {
    write('.gitignore', 'ignored.ts\n');
    write('src/a.ts', '1');
    planned('SPEC-001', { owned: 'affects: [src/a.ts, src/ignored.ts, nested/x.ts, src/*.ts, ../../out.ts]' });
    commit('spec');
    git('update-index', '--assume-unchanged', 'src/a.ts');
    write('src/a.ts', 'hidden edit');
    write('src/ignored.ts', '1');
    write('nested/x.ts', '1');
    execFileSync(REAL_GIT, ['init', '-q', path.join(root, 'nested')]);
    const why = reason(await freshness());
    expect(why).toContain('src/a.ts: git is set to ignore edits to it');
    expect(why).toContain('src/ignored.ts: not tracked by git');
    expect(why).toContain('nested/x.ts: inside a separate git repository');
    expect(why).toContain('src/*.ts: a pattern, not a path');
    expect(why).toContain('../../out.ts: not a path in this repository');
  });

  it('a submodule', async () => {
    planned('SPEC-001', { owned: 'affects: [sub/x.ts]' });
    const first = commit('spec');
    git('update-index', '--add', '--cacheinfo', `160000,${first},sub`);
    git('commit', '-q', '-m', 'submodule');
    expect(reason(await freshness())).toContain('sub/x.ts: in a submodule');
  });

  const UNREADABLE: Record<string, Doc> = {
    'a list over several lines': { owned: 'affects: [src/a.ts,\n  src/b.ts]' },
    'a block list broken by a comment': { owned: 'affects:\n  - src/a.ts\n  # why\n  - src/b.ts' },
    'a block list with no indent': { owned: 'affects:\n- src/a.ts' },
    'a path with a space': { owned: 'affects: ["my dir/a.ts"]' },
    'the same key twice': { owned: 'affects: [src/a.ts]\naffects: [src/b.ts]' },
    'neither implements: nor affects:': { owned: '' },
    'no depends_on:': { deps: '' },
    'a block-form depends_on:': { deps: 'depends_on:\n  - SPEC-002' },
    'a bare-word depends_on:': { deps: 'depends_on: none' },
  };
  for (const [label, doc] of Object.entries(UNREADABLE)) {
    it(`frontmatter with ${label} is never fresh`, async () => {
      write(specPath('SPEC-002'), spec('SPEC-002'));
      planned('SPEC-001', doc);
      commit('spec');
      const f = await freshness();
      expect(f?.state).toBe('unknown');
      expect(f?.baseline).not.toBeNull();
    });
  }

  it('control: the readable forms are fresh', async () => {
    for (const owned of [
      'affects: [src/a.ts, "src/b.ts"] # why',
      'affects:\n  - src/a.ts\n  - src/b.ts # why',
      'implements: none',
      'implements: []',
    ]) {
      planned('SPEC-001', { owned });
      commit(owned);
      expect(await freshness(), owned).toMatchObject({ state: 'fresh' });
    }
  });

  it('a known change wins over a missing depends_on:, which is listed as unchecked', async () => {
    write('src/a.ts', '1');
    planned('SPEC-001', { deps: '' });
    commit('spec');
    write('src/a.ts', '2');
    expect(await freshness()).toMatchObject({
      state: 'stale',
      changed: [{ kind: 'file', name: 'src/a.ts' }],
      unchecked: ['it has no depends_on: statement'],
    });
  });
});

describe('only local reads, and a fixed number of processes', () => {
  for (const [key, value] of [
    ['remote.origin.promisor', 'true'],
    ['remote.origin.partialclonefilter', 'blob:none'],
    ['extensions.partialClone', 'origin'],
  ]) {
    it(`a partial clone (${key}) reads config and nothing else`, async () => {
      planned('SPEC-001');
      commit('spec');
      git('config', key, value);
      const { result, calls } = await logged(() => freshness());
      expect(reason(result)).toContain('partial clone');
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain('config --get-regexp');
    });
  }

  it('the process count is the same for 1, 4 and 12 specs, and nothing uses the network', async () => {
    const counts: number[] = [];
    for (const n of [1, 4, 12]) {
      for (let i = 0; i < n; i++) {
        write(`src/${i}.ts`, '1');
        planned(`SPEC-${100 + i}`, {
          owned: `affects: [src/${i}.ts, src/x${i}.ts]`,
          deps: i > 0 ? 'depends_on: [SPEC-100]' : 'depends_on: []',
        });
        commit(`spec ${n}-${i}`);
      }
      const { result, calls } = await logged(() => buildCheckedArtifactGraph(root));
      const checked = result.specs.filter((s) => s.freshness?.state === 'fresh' || s.freshness?.state === 'stale');
      expect(checked).toHaveLength(n);
      // Compare subcommands: the config query's own pattern contains the word "remote".
      const subcommands = new Set(calls.map((c) => c.split(' ')[2]));
      expect([...subcommands].sort()).toEqual(
        ['cat-file', 'config', 'diff-tree', 'ls-files', 'rev-list', 'rev-parse', 'status'],
      );
      counts.push(calls.length);
    }
    expect(counts[0]).toBeGreaterThan(0);
    expect(new Set(counts).size).toBe(1);
  });

  it('does not write to the repository, even when the index is out of date', async () => {
    const file = write('src/a.ts', '1');
    planned('SPEC-001');
    commit('spec');
    fs.utimesSync(file, new Date(0), new Date(0));
    const index = path.join(root, '.git', 'index');
    const before = fs.readFileSync(index);
    expect((await freshness())?.state).toBe('fresh');
    expect(fs.readFileSync(index).equals(before)).toBe(true);
    git('status'); // control: this does rewrite the index
    expect(fs.readFileSync(index).equals(before)).toBe(false);
  });

  it('ignores GIT_DIR and GIT_INDEX_FILE left over from a git hook', async () => {
    planned('SPEC-001');
    commit('spec');
    process.env.GIT_DIR = '/nowhere';
    process.env.GIT_INDEX_FILE = '/nowhere/index';
    try {
      expect((await freshness())?.state).toBe('fresh');
    } finally {
      delete process.env.GIT_DIR;
      delete process.env.GIT_INDEX_FILE;
    }
  });
});

describe('the adapter (FR-17)', () => {
  it('the unchecked graph starts no git, and reads "not checked yet" even for a fresh spec', async () => {
    planned('SPEC-001');
    commit('spec');
    const unchecked = await logged(() => buildArtifactGraph(root));
    expect(unchecked.calls).toEqual([]);
    expect(unchecked.result.specs[0].freshness).toEqual({
      state: 'unknown',
      baseline: null,
      reason: 'not checked yet',
    });
    const control = await logged(() => freshness());
    expect(control.calls.length).toBeGreaterThan(0);
    expect(control.result?.state).toBe('fresh');
  });

  it('only a spec that derives planning is checked, and with none no git runs', async () => {
    write(specPath('SPEC-001'), spec('SPEC-001')); // literal status: planning, but unapproved
    planned('SPEC-002', { implement: 'in-progress' });
    commit('specs');
    const { result, calls } = await logged(() => buildCheckedArtifactGraph(root));
    expect(result.specs.map((s) => s.freshness)).toEqual([undefined, undefined]);
    expect(calls).toEqual([]);
  });

  it('end to end: the signpost says refresh and names the file, and only that', async () => {
    write('src/a.ts', '1');
    planned('SPEC-001', { phase: 'done' });
    commit('spec');
    expect(resolveNextTask(await buildCheckedArtifactGraph(root))?.imperative).toBe('Break SPEC-001 into tasks');
    write('src/a.ts', '2');
    commit('change');
    const pipeline = resolvePipeline(await buildCheckedArtifactGraph(root));
    expect(pipeline).toHaveLength(1);
    expect(pipeline[0]).toMatchObject({ kind: 'phase-action', targetId: 'SPEC-001' });
    expect(pipeline[0].imperative).toMatch(/^Refresh SPEC-001: `src\/a\.ts`/);
  });
});
