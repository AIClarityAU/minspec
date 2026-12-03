/**
 * SPEC-134 FR-16 (stale, fresh or unknown) - T0 invariant tests for the pure function.
 *
 * INV-2: nothing that could not be read may come out as `fresh`. A known change is `stale`
 * even when something else could not be read, and the unread parts are listed with it.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { specHash } from '../src/canonical';
import {
  assessFreshness,
  type FreshnessFile,
  type FreshnessInput,
  type FreshnessTarget,
} from '../src/spec-freshness';

const BASELINE = { commit: 'a'.repeat(40), derived: true };
const file = (n: number, changed = false): FreshnessFile => ({ path: `src/f${n}.ts`, changed });
const target = (n: number, changed = false): FreshnessTarget => ({
  id: `SPEC-${n}`,
  atBaseline: `hash-${n}`,
  now: changed ? `hash-${n}-new` : `hash-${n}`,
});
const input = (over: Partial<FreshnessInput> = {}): FreshnessInput => ({
  baseline: BASELINE,
  files: [file(1), file(2)],
  targets: [target(1)],
  problems: [],
  ...over,
});
const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

describe('fresh needs every input read and unchanged', () => {
  for (const files of [0, 1, 7]) {
    for (const targets of [0, 1, 5]) {
      it(`${files} files and ${targets} targets, none changed, is fresh`, () => {
        const r = assessFreshness(
          input({ files: range(files).map((i) => file(i)), targets: range(targets).map((i) => target(i)) }),
        );
        expect(r).toEqual({ state: 'fresh', baseline: BASELINE });
      });
    }
  }
});

describe('a change is stale and is listed, wherever it sits in the list', () => {
  for (const n of [1, 2, 6]) {
    for (const at of range(n)) {
      it(`file ${at + 1} of ${n} changed`, () => {
        const r = assessFreshness(input({ files: range(n).map((i) => file(i, i === at)) }));
        expect(r).toMatchObject({ state: 'stale', changed: [{ kind: 'file', name: `src/f${at}.ts` }] });
      });
      it(`target ${at + 1} of ${n} has a different hash`, () => {
        const r = assessFreshness(input({ targets: range(n).map((i) => target(i, i === at)) }));
        expect(r).toMatchObject({ state: 'stale', changed: [{ kind: 'target', name: `SPEC-${at}` }] });
      });
    }
  }

  it('lists every changed file and target, and nothing else', () => {
    const r = assessFreshness(
      input({ files: [file(1, true), file(2), file(3, true)], targets: [target(1), target(2, true)] }),
    );
    expect(r.state === 'stale' && r.changed.map((c) => c.name)).toEqual(['src/f1.ts', 'src/f3.ts', 'SPEC-2']);
  });

  it('a target that did not exist at the baseline is a changed target', () => {
    const r = assessFreshness(input({ targets: [{ id: 'SPEC-9', atBaseline: null, now: 'h' }] }));
    expect(r).toMatchObject({ state: 'stale', changed: [{ kind: 'target', name: 'SPEC-9' }] });
  });

  it('with the approval hash, a body edit is a change and a lifecycle-only edit is not', () => {
    const doc = (status: string, body: string) => `---\nid: SPEC-26\nstatus: ${status}\n---\n\n${body}\n`;
    const at = (now: string) =>
      assessFreshness(
        input({
          targets: [{ id: 'SPEC-26', atBaseline: specHash(doc('planning', 'One.')), now: specHash(now) }],
        }),
      ).state;
    expect(at(doc('implementing', 'One.'))).toBe('fresh');
    expect(at(doc('planning', 'Two.'))).toBe('stale');
  });
});

describe('what could not be read is never fresh (INV-2)', () => {
  const REASONS = [
    'shallow clone',
    'the baseline commit is not present',
    'the spec is not tracked by git',
    'not checked yet',
  ];
  for (const reason of REASONS) {
    for (const baseline of [BASELINE, null]) {
      it(`"${reason}" with ${baseline ? 'a' : 'no'} baseline is unknown and says so`, () => {
        expect(assessFreshness(input({ baseline, problems: [reason] }))).toEqual({
          state: 'unknown',
          baseline,
          reason,
        });
      });
    }
  }

  for (const n of [1, 3]) {
    for (const at of range(n)) {
      it(`unreadable file and target at position ${at + 1} of ${n} are unknown, named with why`, () => {
        const files = range(n).map((i) => (i === at ? { path: 'sub/x.ts', unreadable: 'in a submodule' } : file(i)));
        const targets = range(n).map((i) => (i === at ? { id: 'SPEC-404', unreadable: 'no such id' } : target(i)));
        const f = assessFreshness(input({ files }));
        const t = assessFreshness(input({ targets }));
        expect(f).toMatchObject({ state: 'unknown', reason: 'sub/x.ts: in a submodule', baseline: BASELINE });
        expect(t).toMatchObject({ state: 'unknown', reason: 'SPEC-404: no such id', baseline: BASELINE });
      });
    }
  }

  it('every combination with something missing avoids fresh, and always gives a reason', () => {
    let checked = 0;
    for (const baseline of [BASELINE, null]) {
      for (const files of [null, [], [file(1)]]) {
        for (const targets of [null, [], [target(1)]]) {
          for (const problems of [[], ['shallow clone'], ['']]) {
            const missing = !baseline || !files || !targets || problems.length > 0;
            const r = assessFreshness({ baseline, files, targets, problems });
            expect(r.state === 'fresh').toBe(!missing);
            if (r.state === 'unknown') expect(r.reason.trim()).not.toBe('');
            checked++;
          }
        }
      }
    }
    expect(checked).toBe(54);
  });

  it('with no baseline a claimed change cannot be trusted: unknown, never stale', () => {
    const r = assessFreshness(input({ baseline: null, files: [file(1, true)], targets: [target(1, true)] }));
    expect(r).toMatchObject({ state: 'unknown', baseline: null });
  });

  it('a known change wins over an unreadable input, and the unread part is listed beside it', () => {
    const r = assessFreshness(
      input({
        files: [file(1, true), { path: 'sub/x.ts', unreadable: 'in a submodule' }],
        targets: null,
        problems: ['no depends_on statement'],
      }),
    );
    expect(r).toMatchObject({ state: 'stale', changed: [{ kind: 'file', name: 'src/f1.ts' }] });
    const unchecked = r.state === 'stale' ? r.unchecked : [];
    expect(unchecked).toContain('no depends_on statement');
    expect(unchecked).toContain('sub/x.ts: in a submodule');
    expect(unchecked).toHaveLength(3);
  });
});

describe('the baseline travels with the result', () => {
  for (const derived of [true, false]) {
    it(`derived: ${derived} is reported on fresh, stale and unknown`, () => {
      const baseline = { commit: 'b'.repeat(40), derived };
      const results = [
        assessFreshness(input({ baseline })),
        assessFreshness(input({ baseline, files: [file(1, true)] })),
        assessFreshness(input({ baseline, problems: ['why'] })),
      ];
      expect(results.map((r) => r.state)).toEqual(['fresh', 'stale', 'unknown']);
      for (const r of results) expect(r.baseline).toEqual(baseline);
    });
  }
});

describe('the module is pure (INV-9)', () => {
  it('imports nothing, so it cannot reach the filesystem, git, the network or vscode', () => {
    const src = readFileSync(join(__dirname, '..', 'src', 'spec-freshness.ts'), 'utf8');
    expect(src).toContain('export function assessFreshness');
    expect(src).not.toMatch(/^\s*import\s|\bimport\(|\brequire\(/m);
  });
});
