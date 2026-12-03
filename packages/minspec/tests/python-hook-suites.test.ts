// #1092 / #1158 — the stdlib-unittest suites (spec gate incl. auto-approval
// breach detection, canonical hashing, the session-title hook, ...) were run
// by no workflow, so a regression in a merge-gating hook shipped green. CI
// runs `npx vitest`, so running them from here puts them under the existing
// required check without touching CI config.
//
// Two discovery trees: `unittest discover` takes exactly ONE start directory,
// and the suites live in scripts/hooks AND .claude/hooks. Each tree is listed
// explicitly (never a repo-root walk, which would descend into node_modules
// and packages/minspec/.vscode-test). .claude/hooks/test_session_title.py
// cannot move next to the others: it binds session-title.{py,sh} via
// os.path.dirname(__file__).
//
// Fails CLOSED (invariant 2): a missing python3, a missing tree, zero
// discovered suites, or a suite that runs zero cases is a red test — never a
// silent skip. The zero-case check matters because `unittest` exits 5 on
// "NO TESTS RAN" only from Python 3.12; older interpreters exit 0.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(__dirname, '../../..');

const trees: ReadonlyArray<{ dir: string; required: readonly string[] }> = [
  { dir: 'scripts/hooks', required: ['test_spec_gate.py', 'test_canonical.py'] },
  { dir: '.claude/hooks', required: ['test_session_title.py'] },
];

const suites = trees.flatMap(({ dir }) => {
  const abs = resolve(repoRoot, dir);
  // A missing tree yields no rows here; the per-tree discovery test below
  // turns that into a red result rather than a silently shorter list.
  if (!existsSync(abs)) return [];
  return readdirSync(abs)
    .filter((f) => /^test_.*\.py$/.test(f))
    .map((file) => ({ dir, file, label: `${dir}/${file}` }));
});

/** Parse unittest's "Ran N tests" line; null when absent. */
function ranCount(output: string): number | null {
  const m = /^Ran (\d+) tests? in /m.exec(output);
  return m ? Number(m[1]) : null;
}

describe('python hook unittest suites (#1092, #1158)', () => {
  it.each(trees)('discovers the known suites in $dir', ({ dir, required }) => {
    expect(existsSync(resolve(repoRoot, dir)), `${dir} must exist`).toBe(true);
    const found = suites.filter((s) => s.dir === dir).map((s) => s.file);
    expect(found).toEqual(expect.arrayContaining([...required]));
  });

  it('ranCount reads the unittest summary and reports absence as null', () => {
    expect(ranCount('....\n----\nRan 14 tests in 0.8s\n\nOK\n')).toBe(14);
    expect(ranCount('.\n----\nRan 1 test in 0.0s\n\nOK\n')).toBe(1);
    expect(ranCount('----\nRan 0 tests in 0.000s\n\nNO TESTS RAN\n')).toBe(0);
    expect(ranCount('Traceback (most recent call last):\n')).toBeNull();
  });

  it.each(suites)('$label passes and runs at least one case', ({ dir, file }) => {
    const abs = resolve(repoRoot, dir);
    const r = spawnSync('python3', ['-B', '-m', 'unittest', 'discover', '-s', abs, '-p', file], {
      cwd: abs,
      encoding: 'utf8',
    });
    expect(r.error, 'python3 must be available').toBeUndefined();
    const out = `${r.stdout}\n${r.stderr}`;
    expect(r.status, out).toBe(0);
    const ran = ranCount(r.stderr);
    expect(ran, `no "Ran N tests" summary — discovery may have matched nothing:\n${out}`).not.toBeNull();
    expect(ran ?? 0, `suite ran zero cases:\n${out}`).toBeGreaterThan(0);
  }, 60_000);
});
