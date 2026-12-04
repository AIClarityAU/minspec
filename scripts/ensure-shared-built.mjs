#!/usr/bin/env node
/**
 * ensure-shared-built.mjs — vitest `globalSetup` that guarantees `@aiclarity/shared`
 * is built (and current) before any test file runs (#445).
 *
 * ── Root cause (#445) ─────────────────────────────────────────────────────────
 * `@aiclarity/shared` resolves through its package.json `main` (`out/index.js`), which
 * only exists after `tsc`. Inside vitest's own module graph that does not matter — the
 * root `vitest.config.ts` aliases the package to its TypeScript source. But a large
 * set of test files spawn real subprocesses (the facts oracle CLI, the approval
 * CLIs, the core parity runners, …) and those children resolve the package with
 * Node's own loader, outside the alias. With `out/` absent they die with
 *
 *   Error: Cannot find module '.../node_modules/@aiclarity/shared/out/index.js'
 *
 * and, in the default parallel reporter, that error can be swallowed entirely by a
 * second crash in vitest's stack-trace sourcemap parser, leaving only an
 * "Unhandled Errors / not valid JSON" line and one test file silently not counted.
 *
 * #1530 closed the two npm lifecycle paths (`prepare` on install, `pretest` on
 * `npm test`). Nothing closed the path that does not go through npm at all: a bare
 * `npx vitest run` (the editor's test runner, a single-file re-run, CI's own
 * `npx vitest` steps) after `out/` was deleted or after `src/` was edited without a
 * rebuild — the latter is worse than a crash, because the subprocess tests then run
 * against STALE compiled code and can pass or fail on behaviour that no longer exists.
 *
 * ── Fix ───────────────────────────────────────────────────────────────────────
 * vitest runs `globalSetup` once, in the main process, before it starts any worker,
 * whichever way it was launched. Here we rebuild shared when `out/index.js` is
 * missing or older than any source input. Building BEFORE the workers start also
 * keeps clear of the #2244 race (a tsc rewrite of the live `out/` while a parallel
 * test's tsx child is loading it). When the build is already current — always the
 * case under `npm test`, whose `pretest` just built it — this is a few `stat` calls.
 *
 * A failed build throws: constitution invariant 2 (no silent gate) — running the
 * suite over a missing or stale `out/` is exactly the silent failure being removed.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Newest mtime (ms) among every `.ts` file under `dir`, recursively; 0 if none. */
function newestTsMtime(dir, fsImpl) {
  let newest = 0;
  for (const entry of fsImpl.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestTsMtime(full, fsImpl));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      newest = Math.max(newest, fsImpl.statSync(full).mtimeMs);
    }
  }
  return newest;
}

/**
 * Why `packages/shared/out` needs (re)building, or `null` when it is current.
 *
 * Inputs compared against `out/index.js`: every `.ts` under `packages/shared/src`
 * plus `packages/shared/tsconfig.json` and the root `tsconfig.json` it extends. tsc
 * (non-incremental) rewrites every emitted file on each build, so `out/index.js`'s
 * mtime is the build time of the whole output.
 */
export function sharedBuildReason(root = DEFAULT_ROOT, fsImpl = fs) {
  const sharedDir = path.join(root, 'packages', 'shared');
  const entry = path.join(sharedDir, 'out', 'index.js');
  if (!fsImpl.existsSync(entry)) {
    return `${path.relative(root, entry)} is missing`;
  }
  const builtAt = fsImpl.statSync(entry).mtimeMs;
  const inputs = [path.join(sharedDir, 'tsconfig.json'), path.join(root, 'tsconfig.json')];
  let newestInput = newestTsMtime(path.join(sharedDir, 'src'), fsImpl);
  for (const file of inputs) {
    if (fsImpl.existsSync(file)) newestInput = Math.max(newestInput, fsImpl.statSync(file).mtimeMs);
  }
  if (newestInput > builtAt) {
    return `${path.relative(root, entry)} is older than its sources`;
  }
  return null;
}

/**
 * Build `@aiclarity/shared` if it is missing or stale. Returns the reason it built,
 * or `null` if nothing needed doing. Throws, naming the reason and the fix, if the
 * build fails. `exec`, `fsImpl` and `log` are injectable for unit tests.
 */
export function ensureSharedBuilt({
  root = DEFAULT_ROOT,
  exec = execFileSync,
  fsImpl = fs,
  log = (msg) => console.log(msg),
} = {}) {
  const reason = sharedBuildReason(root, fsImpl);
  if (reason === null) return null;
  log(`[ensure-shared-built] ${reason} — building @aiclarity/shared before the test run (#445).`);
  try {
    exec('npm', ['run', 'build', '--workspace=@aiclarity/shared'], { cwd: root, stdio: 'inherit' });
  } catch (err) {
    throw new Error(
      `@aiclarity/shared could not be built (${reason}), so every test that spawns a ` +
        `subprocess importing it would fail with MODULE_NOT_FOUND or run stale code. ` +
        `Fix the build error above, then re-run: npm run build --workspace=@aiclarity/shared ` +
        `(cause: ${err instanceof Error ? err.message : String(err)})`,
    );
  }
  return reason;
}

/** vitest `globalSetup` entry point. */
export default function setup() {
  ensureSharedBuilt();
}
