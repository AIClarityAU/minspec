/**
 * #445 — a bare `npx vitest run` with `packages/shared/out/` absent (or stale) ran
 * every subprocess-spawning test against a missing/old `@aiclarity/shared` build:
 * MODULE_NOT_FOUND in tsx children, masked in the parallel reporter by vitest's own
 * sourcemap-parse crash. #1530 covered `npm install` (prepare) and `npm test`
 * (pretest); nothing covered vitest launched directly.
 *
 * Fix: `scripts/ensure-shared-built.mjs`, wired as vitest `globalSetup`, rebuilds
 * shared before any worker starts when `out/index.js` is missing or older than its
 * sources, and fails loudly if that build fails.
 *
 * These tests run the real staleness check against a throwaway directory tree —
 * never the live `packages/shared/out`, which parallel test files load (#2244).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import setup, {
  ensureSharedBuilt,
  sharedBuildReason,
} from '../../../scripts/ensure-shared-built.mjs';

const repoRoot = path.resolve(__dirname, '..', '..', '..');

let root: string;

function write(rel: string, content: string, mtimeSec: number): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  fs.utimesSync(file, mtimeSec, mtimeSec);
}

const T_OLD = 1_000_000;
const T_BUILD = 2_000_000;
const T_NEW = 3_000_000;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ensure-shared-built-'));
  write('tsconfig.json', '{}', T_OLD);
  write('packages/shared/tsconfig.json', '{}', T_OLD);
  write('packages/shared/src/index.ts', 'export {};', T_OLD);
  write('packages/shared/src/contracts/nested.ts', 'export {};', T_OLD);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#445: sharedBuildReason() — when packages/shared/out must be (re)built', () => {
  it('reports a missing out/index.js', () => {
    expect(sharedBuildReason(root)).toMatch(/out\/index\.js is missing/);
  });

  it('is null when out/index.js is newer than every input', () => {
    write('packages/shared/out/index.js', '', T_BUILD);
    expect(sharedBuildReason(root)).toBeNull();
  });

  it('reports stale when a top-level source file is newer than the build', () => {
    write('packages/shared/out/index.js', '', T_BUILD);
    write('packages/shared/src/index.ts', 'export const x = 1;', T_NEW);
    expect(sharedBuildReason(root)).toMatch(/older than its sources/);
  });

  it('reports stale when a NESTED source file is newer (the walk recurses)', () => {
    write('packages/shared/out/index.js', '', T_BUILD);
    write('packages/shared/src/contracts/nested.ts', 'export const y = 2;', T_NEW);
    expect(sharedBuildReason(root)).toMatch(/older than its sources/);
  });

  it('reports stale when the shared tsconfig is newer', () => {
    write('packages/shared/out/index.js', '', T_BUILD);
    write('packages/shared/tsconfig.json', '{ }', T_NEW);
    expect(sharedBuildReason(root)).toMatch(/older than its sources/);
  });

  it('reports stale when the root tsconfig it extends is newer', () => {
    write('packages/shared/out/index.js', '', T_BUILD);
    write('tsconfig.json', '{ }', T_NEW);
    expect(sharedBuildReason(root)).toMatch(/older than its sources/);
  });

  it('ignores non-.ts files under src', () => {
    write('packages/shared/out/index.js', '', T_BUILD);
    write('packages/shared/src/README.md', 'notes', T_NEW);
    expect(sharedBuildReason(root)).toBeNull();
  });
});

describe('#445: ensureSharedBuilt() — builds only when needed, never silently fails', () => {
  const log = () => {};

  it('builds the shared workspace, from the repo root, when out/ is missing', () => {
    const exec = vi.fn();
    const reason = ensureSharedBuilt({ root, exec, log });
    expect(reason).toMatch(/missing/);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledWith(
      'npm',
      ['run', 'build', '--workspace=@aiclarity/shared'],
      expect.objectContaining({ cwd: root }),
    );
  });

  it('builds when out/ is stale', () => {
    write('packages/shared/out/index.js', '', T_BUILD);
    write('packages/shared/src/index.ts', 'export const x = 1;', T_NEW);
    const exec = vi.fn();
    expect(ensureSharedBuilt({ root, exec, log })).toMatch(/older than its sources/);
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('does nothing when out/ is current (the npm test path, after pretest built it)', () => {
    write('packages/shared/out/index.js', '', T_BUILD);
    const exec = vi.fn();
    expect(ensureSharedBuilt({ root, exec, log })).toBeNull();
    expect(exec).not.toHaveBeenCalled();
  });

  it('throws — naming the reason and the fix — when the build fails (invariant 2)', () => {
    const exec = vi.fn(() => {
      throw new Error('tsc exited 2');
    });
    expect(() => ensureSharedBuilt({ root, exec, log })).toThrow(
      /could not be built \(packages\/shared\/out\/index\.js is missing\)[\s\S]*npm run build --workspace=@aiclarity\/shared[\s\S]*tsc exited 2/,
    );
  });

  it('the default export is a callable globalSetup entry point', () => {
    expect(typeof setup).toBe('function');
  });
});

describe('#445: vitest.config.ts runs the guard before every vitest run', () => {
  it('registers scripts/ensure-shared-built.mjs as globalSetup', async () => {
    const { default: config } = await import('../../../vitest.config');
    const globalSetup = ([] as string[]).concat(config.test?.globalSetup ?? []);
    expect(globalSetup.map((p) => path.resolve(repoRoot, p))).toContain(
      path.join(repoRoot, 'scripts', 'ensure-shared-built.mjs'),
    );
  });

  it('the registered file exists at that path', () => {
    expect(fs.existsSync(path.join(repoRoot, 'scripts', 'ensure-shared-built.mjs'))).toBe(true);
  });
});
