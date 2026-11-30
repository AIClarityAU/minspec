/**
 * Command + status-bar unit tests for the signpost wiring.
 *
 *  - nextTaskCommand: null task → "clear" toast, no document open; non-null →
 *    open target + imperative toast; build/resolve throw → "clear" toast, NO
 *    showErrorMessage, no rethrow (INV-DEGRADE at the command boundary).
 *  - formatNextTaskText: clear vs. imperative rendering.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ─── mocks ───────────────────────────────────────────────────────────────────

const mockStatusBarItem = {
  text: '',
  tooltip: '',
  command: '',
  accessibilityInformation: undefined as unknown,
  show: vi.fn(),
  hide: vi.fn(),
  dispose: vi.fn(),
};

vi.mock('vscode', () => ({
  window: {
    showInformationMessage: vi.fn(),
    showErrorMessage: vi.fn(),
    setStatusBarMessage: vi.fn(),
    showTextDocument: vi.fn(() => Promise.resolve({})),
    createStatusBarItem: vi.fn(() => mockStatusBarItem),
  },
  workspace: {
    openTextDocument: vi.fn(() => Promise.resolve({})),
  },
  StatusBarAlignment: { Left: 1, Right: 2 },
}));

vi.mock('../src/lib/artifact-graph', () => ({
  buildArtifactGraph: vi.fn(() => ({ epics: [], specs: [], adrs: [] })),
  buildCheckedArtifactGraph: vi.fn(),
  buildArtifactGraphWithCheck: vi.fn(),
  artifactFileIndex: vi.fn(() => new Map<string, string>()),
}));

// Partial mock: stub resolveNextTask, but keep the real pure presentation
// helper (formatNextTaskLabel) so the signpost text reads the same wording the
// shared module defines (single source, #742/#48).
vi.mock('@aiclarity/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@aiclarity/shared')>()),
  resolveNextTask: vi.fn(),
}));

import * as vscode from 'vscode';
import { resolveNextTask, type NextTask } from '@aiclarity/shared';
import {
  artifactFileIndex,
  buildArtifactGraph,
  buildArtifactGraphWithCheck,
  buildCheckedArtifactGraph,
} from '../src/lib/artifact-graph';
import { computeNextTask, createNextTaskRefresh, nextTaskCommand } from '../src/commands/next-task';
import { formatNextTaskText } from '../src/views/status-bar';

const ROOT = '/tmp/ws';

function task(overrides: Partial<NextTask> = {}): NextTask {
  return {
    kind: 'spec-approve',
    targetId: 'SPEC-001',
    imperative: 'Approve SPEC-001',
    severityClass: 'pending',
    evidence: {
      severityClass: 'pending',
      rule: 'pending.spec-approve',
      explanation: 'SPEC-001 is unapproved',
      refs: ['SPEC-001'],
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(buildArtifactGraph).mockReturnValue({ epics: [], specs: [], adrs: [] });
  vi.mocked(buildCheckedArtifactGraph).mockResolvedValue({ epics: [], specs: [], adrs: [] });
  (artifactFileIndex as ReturnType<typeof vi.fn>).mockReturnValue(new Map<string, string>());
});

describe('nextTaskCommand', () => {
  it('no workspace → "No workspace folder open." info, no resolve', async () => {
    await nextTaskCommand('')();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('MinSpec: No workspace folder open.');
    expect(resolveNextTask).not.toHaveBeenCalled();
  });

  it('null task → clear toast, no document opened', async () => {
    (resolveNextTask as ReturnType<typeof vi.fn>).mockReturnValue(null);
    await nextTaskCommand(ROOT)();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "MinSpec: nothing to review — you're clear. ✓",
    );
    expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
  });

  it('non-null task → opens target file + shows imperative toast', async () => {
    (resolveNextTask as ReturnType<typeof vi.fn>).mockReturnValue(task());
    (artifactFileIndex as ReturnType<typeof vi.fn>).mockReturnValue(
      new Map([['SPEC-001', '/tmp/ws/specs/SPEC-001.md']]),
    );
    await nextTaskCommand(ROOT)();
    expect(vscode.workspace.openTextDocument).toHaveBeenCalledWith('/tmp/ws/specs/SPEC-001.md');
    expect(vscode.window.showTextDocument).toHaveBeenCalledWith(expect.anything(), {
      preview: true,
      preserveFocus: false,
    });
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('MinSpec: Approve SPEC-001');
  });

  it('target id with no resolvable file → shows imperative, skips open, no throw', async () => {
    (resolveNextTask as ReturnType<typeof vi.fn>).mockReturnValue(task({ targetId: 'SPEC-999' }));
    (artifactFileIndex as ReturnType<typeof vi.fn>).mockReturnValue(new Map<string, string>());
    await expect(nextTaskCommand(ROOT)()).resolves.toBeUndefined();
    expect(vscode.workspace.openTextDocument).not.toHaveBeenCalled();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith('MinSpec: Approve SPEC-001');
  });

  it('graph build throws → clear toast, NO error message, no rethrow', async () => {
    vi.mocked(buildCheckedArtifactGraph).mockRejectedValue(new Error('boom'));
    await expect(nextTaskCommand(ROOT)()).resolves.toBeUndefined();
    expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
      "MinSpec: nothing to review — you're clear. ✓",
    );
    expect(vscode.window.showErrorMessage).not.toHaveBeenCalled();
  });
});

describe('spec freshness (SPEC-134 FR-17)', () => {
  const resolve = vi.mocked(resolveNextTask);
  const named = (name: string) => task({ imperative: name });
  const flush = () => new Promise<void>((done) => setImmediate(done));
  const graphOf = (id: string) => ({ epics: [], adrs: [], specs: [], reviewPrs: [{ number: Number(id), labels: [] }] });

  /** Each scan's unchecked graph is numbered n, and its checked graph n00. */
  function scans() {
    const finish: { resolve: () => void; reject: () => void }[] = [];
    const checks: number[] = [];
    let n = 0;
    vi.mocked(buildArtifactGraphWithCheck).mockImplementation(() => {
      const id = ++n;
      return {
        graph: graphOf(`${id}`),
        check: () => {
          checks.push(id);
          return new Promise((done, fail) => {
            finish.push({ resolve: () => done(graphOf(`${id}00`)), reject: () => fail(new Error('git')) });
          });
        },
      };
    });
    resolve.mockImplementation((g) => named(`graph ${g.reviewPrs?.[0].number}`));
    const painted: (string | undefined)[] = [];
    const refresh = createNextTaskRefresh(ROOT, (t) => painted.push(t?.imperative));
    return { finish, checks, painted, refresh };
  }

  it('the command uses the checked graph, and the initial paint the unchecked one', async () => {
    resolve.mockReturnValue(null);
    await nextTaskCommand(ROOT)();
    expect(buildCheckedArtifactGraph).toHaveBeenCalledTimes(1);
    expect(buildArtifactGraph).not.toHaveBeenCalled();
    vi.clearAllMocks();
    computeNextTask(ROOT);
    expect(buildArtifactGraph).toHaveBeenCalledTimes(1);
    expect(buildCheckedArtifactGraph).not.toHaveBeenCalled();
    expect(buildArtifactGraphWithCheck).not.toHaveBeenCalled();
  });

  it('the command shows everything that changed, with no buttons on the message', async () => {
    const explanation = `Refresh SPEC-001. Changed: ${Array.from({ length: 20 }, (_, i) => `src/f${i}.ts`).join(', ')}`;
    const evidence = { ...task().evidence, rule: 'pending.freshness-stale', explanation };
    resolve.mockReturnValue(task({ kind: 'phase-action', evidence }));
    await nextTaskCommand(ROOT)();
    expect(vi.mocked(vscode.window.showInformationMessage).mock.calls).toEqual([[`MinSpec: ${explanation}`]]);
  });

  it('a refresh paints unchecked at once, then checked, from a single scan', async () => {
    const s = scans();
    s.refresh();
    expect(s.painted).toEqual(['graph 1']);
    s.finish[0].resolve();
    await flush();
    expect(s.painted).toEqual(['graph 1', 'graph 100']);
    expect(buildArtifactGraphWithCheck).toHaveBeenCalledTimes(1);
  });

  it('one check at a time: refreshes during it run only the newest, and drop the old result', async () => {
    const s = scans();
    for (let i = 0; i < 4; i++) s.refresh();
    expect(s.checks).toEqual([1]);
    s.finish[0].resolve();
    await flush();
    expect(s.checks).toEqual([1, 4]);
    expect(s.painted).not.toContain('graph 100');
    s.finish[1].resolve();
    await flush();
    expect(s.painted).toEqual(['graph 1', 'graph 2', 'graph 3', 'graph 4', 'graph 400']);
  });

  it('a failed check keeps the unchecked paint, never "clear", and the next refresh still checks', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const s = scans();
    s.refresh();
    s.finish[0].reject();
    await flush();
    expect(s.painted).toEqual(['graph 1']);
    expect(warn).toHaveBeenCalledTimes(1);
    s.refresh();
    s.finish[1].resolve();
    await flush();
    expect(s.painted).toEqual(['graph 1', 'graph 2', 'graph 200']);
    warn.mockRestore();
  });

  it('a scan that throws paints null, and an older check cannot paint over it', async () => {
    const s = scans();
    s.refresh();
    vi.mocked(buildArtifactGraphWithCheck).mockImplementationOnce(() => {
      throw new Error('boom');
    });
    s.refresh();
    s.finish[0].resolve();
    await flush();
    expect(s.painted).toEqual(['graph 1', undefined]);
  });
});

describe('formatNextTaskText', () => {
  it('null → clear', () => {
    expect(formatNextTaskText(null)).toBe('$(check) MinSpec: clear');
  });
  it('task → milestone (signpost) icon + shared "Next Task:" label + imperative', () => {
    // Wording after the icon/brand comes from @aiclarity/shared formatNextTaskLabel
    // so this reads identically to the planned DAG-viz node (#742/#48).
    expect(formatNextTaskText(task())).toBe('$(milestone) MinSpec Next Task: Approve SPEC-001');
  });
});
