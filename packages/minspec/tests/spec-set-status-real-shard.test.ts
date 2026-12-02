/**
 * SPEC-212 (#972) x SPEC-059 - real shards through BOTH status rules at once.
 *
 * `status.mirror-drift` derives a shard's status from its own `phases:` and an approval
 * record; `status.spec-set.lag` compares its literal with requirements.md's. Sharing the
 * record does not make them agree. These cases run the Validate Spec command on SPEC-022's
 * committed design.md / tasks.md and its committed approval record, copied into a temp
 * workspace. Only `vscode` is mocked: the record lookup and `validateSpec` are real.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('vscode', () => ({
  window: {
    showInformationMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    showQuickPick: vi.fn(),
  },
  workspace: {
    workspaceFolders: [],
    getWorkspaceFolder: vi.fn(),
    getConfiguration: vi.fn(() => ({ get: () => undefined })),
  },
  Uri: { file: (fsPath: string) => ({ fsPath }) },
}));

import * as vscode from 'vscode';
import { validateSpecCommand } from '../src/commands/validate';

const REPO = path.resolve(__dirname, '../../..');
const SET = 'specs/minspec/SPEC-022-approval-foundation';
const RECORD = `.minspec/approvals/${SET}/requirements.md.json`;
/** Message fragments unique to each rule. */
const DRIFT = 'disagrees with the derived status';
const LAG = 'the spec-set gives two answers';

describe('real SPEC-022 shards satisfy mirror-drift and spec-set agreement together', () => {
  let root: string;

  beforeEach(() => {
    vi.clearAllMocks();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-set-real-'));
    fs.cpSync(path.join(REPO, SET), path.join(root, SET), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(root, RECORD)), { recursive: true });
    fs.copyFileSync(path.join(REPO, RECORD), path.join(root, RECORD));
    vi.mocked(vscode.workspace.getWorkspaceFolder).mockReturnValue(
      { uri: { fsPath: root } } as ReturnType<typeof vscode.workspace.getWorkspaceFolder>,
    );
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Everything the Validate Spec command showed for one shard. */
  const validateShard = async (fileName: string): Promise<string> => {
    vi.mocked(vscode.window.showInformationMessage).mockClear();
    await validateSpecCommand({
      spec: { id: 'SPEC-022', filePath: path.join(root, SET, fileName) },
    } as Parameters<typeof validateSpecCommand>[0]);
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledTimes(1);
    return JSON.stringify(vi.mocked(vscode.window.showInformationMessage).mock.calls[0]);
  };

  const setStatus = (fileName: string, status: string): void => {
    const p = path.join(root, SET, fileName);
    const before = fs.readFileSync(p, 'utf8');
    const after = before.replace(/^status: .*$/m, `status: ${status}`);
    expect(after).not.toBe(before);
    fs.writeFileSync(p, after);
  };

  it.each(['design.md', 'tasks.md'])('%s draws neither rule as committed', async (fileName) => {
    const shown = await validateShard(fileName);
    expect(shown).not.toContain(DRIFT);
    expect(shown).not.toContain(LAG);
  });

  // Controls: both rules do run on these real shards, so the silence above means something.
  it.each(['design.md', 'tasks.md'])('%s set to planning draws mirror-drift only', async (fileName) => {
    setStatus(fileName, 'planning');
    const shown = await validateShard(fileName);
    expect(shown).toContain(DRIFT);
    expect(shown).not.toContain(LAG);
  });

  it.each(['design.md', 'tasks.md'])('%s set to specifying draws both rules', async (fileName) => {
    setStatus(fileName, 'specifying');
    const shown = await validateShard(fileName);
    expect(shown).toContain(DRIFT);
    expect(shown).toContain(LAG);
  });
});
