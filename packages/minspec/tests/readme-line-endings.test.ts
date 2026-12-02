/**
 * #2466 - files MinSpec creates are LF, and the listing says what that costs.
 *
 * LF is deliberate (SPEC-095 FR-5): it is what git stores and it keeps the output
 * independent of the machine. The cost is that git refuses such a file where
 * `core.autocrlf` and `core.safecrlf` are both on, so the README has to say so.
 * This ties each half of that statement to behaviour: what the creators write,
 * what real git does with it, and that the workaround the README names works.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { createAdr } from '../src/lib/adr-manager';
import { createEpic } from '../src/lib/epic-manager';
import { useShellTimeout } from './helpers/shell-timeout';

useShellTimeout();

const README = fs.readFileSync(path.resolve(__dirname, '..', 'README.md'), 'utf-8');

describe('line endings of files MinSpec creates (#2466)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('README states the LF choice, the refusal and the workaround', () => {
    const paragraph = README.split('\n').find((l) => l.startsWith('**Line endings.**'));
    expect(paragraph).toBeDefined();
    expect(paragraph).toContain('written with LF line endings');
    expect(paragraph).toContain('core.autocrlf=true');
    expect(paragraph).toContain('core.safecrlf=true');
    expect(paragraph).toContain('fatal: LF would be replaced by CRLF');
    expect(paragraph).toContain('git config core.safecrlf warn');
  });

  it('git refuses a new decision record and epic under safecrlf=true, and warns under warn', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'minspec-eol-'));
    dirs.push(root);
    // The user's and the machine's git config must not decide the outcome.
    const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env });
    git('init', '-q');
    git('config', 'core.autocrlf', 'true');

    const files = [createAdr(root, 'Line endings').filePath, createEpic(root, 'Line endings').filePath];

    for (const file of files) {
      expect(fs.readFileSync(file, 'utf-8')).not.toContain('\r');
      const add = () =>
        spawnSync('git', ['add', '--', path.relative(root, file)], { cwd: root, env, encoding: 'utf-8' });

      git('config', 'core.safecrlf', 'true');
      const refused = add();
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain('LF would be replaced by CRLF');

      git('config', 'core.safecrlf', 'warn');
      const accepted = add();
      expect(accepted.status).toBe(0);
      expect(accepted.stderr).toContain('LF will be replaced by CRLF');
    }
  });
});
