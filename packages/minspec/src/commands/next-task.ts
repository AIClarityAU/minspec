/**
 * `minspec.nextTask` — the signpost command (SPEC-012 / DR-019).
 *
 * Computes the single next HUMAN review task by feeding the real workspace
 * through the Tier-0 resolver (`resolveNextTask` from `@aiclarity/shared`),
 * reveals the target artifact, and surfaces the imperative as a NON-MODAL toast
 * over the visible artifact (HITL UX rule). When the queue is clear it says so
 * cheerfully; it NEVER crashes the thread — a missing workspace, an empty repo,
 * or a graph-build failure all degrade to the friendly "clear" message
 * (INV-DEGRADE).
 */

import * as vscode from 'vscode';
import {
  formatImperativeForSignpost,
  isFreshnessTask,
  resolveNextTask,
  type ArtifactGraph,
  type NextTask,
  type ReviewPrNode,
} from '@aiclarity/shared';
import {
  artifactFileIndex,
  buildArtifactGraph,
  buildArtifactGraphWithCheck,
  buildCheckedArtifactGraph,
} from '../lib/artifact-graph';

const CLEAR_MESSAGE = "MinSpec: nothing to review — you're clear. ✓";

/**
 * Compute the next task for a workspace, or null. Pure-ish wrapper: degrades a
 * build/resolve failure to `null` (treated as "clear") rather than throwing, so
 * every caller (command + status bar) shares one fail-safe path.
 */
export function computeNextTask(
  workspaceRoot: string,
  reviewPrs?: ReviewPrNode[],
): NextTask | null {
  try {
    const graph = buildArtifactGraph(workspaceRoot);
    return resolveNextTask(reviewPrs ? { ...graph, reviewPrs } : graph);
  } catch {
    return null;
  }
}

/**
 * The debounced status-bar refresh (SPEC-134 FR-17). Each call paints the unchecked graph at
 * once, where freshness reads "not checked yet". It then checks freshness against local git
 * in the background and paints again. Activation never calls it.
 *
 * One check runs at a time, always on the newest scan, and an overtaken result is never
 * painted. If a check fails, the unchecked paint stays, so a failure never shows as "clear".
 */
export function createNextTaskRefresh(
  workspaceRoot: string,
  paint: (task: NextTask | null) => void,
): () => void {
  let latest = 0;
  let waiting: { id: number; check: () => Promise<ArtifactGraph> } | undefined;
  let running = false;

  const runChecks = async (): Promise<void> => {
    running = true;
    while (waiting) {
      const { id, check } = waiting;
      waiting = undefined;
      try {
        const task = resolveNextTask(await check());
        if (id === latest) paint(task);
      } catch (err) {
        console.warn(`[minspec] spec freshness was not checked: ${String(err)}`);
      }
    }
    running = false;
  };

  return () => {
    const id = ++latest;
    waiting = undefined;
    try {
      const { graph, check } = buildArtifactGraphWithCheck(workspaceRoot);
      paint(resolveNextTask(graph));
      waiting = { id, check };
    } catch {
      paint(null); // the same fail-safe as computeNextTask
      return;
    }
    if (!running) void runChecks();
  };
}

/**
 * Build the `minspec.nextTask` handler bound to a workspace root.
 */
export function nextTaskCommand(workspaceRoot: string): () => Promise<void> {
  return async (): Promise<void> => {
    if (!workspaceRoot) {
      vscode.window.showInformationMessage('MinSpec: No workspace folder open.');
      return;
    }

    let task: NextTask | null;
    try {
      const graph = buildCheckedArtifactGraph(workspaceRoot);
      vscode.window.setStatusBarMessage('MinSpec: finding the next task…', graph);
      task = resolveNextTask(await graph);
    } catch {
      // Degrade: a malformed/partial workspace must never crash the signpost.
      vscode.window.showInformationMessage(CLEAR_MESSAGE);
      return;
    }

    if (task === null) {
      vscode.window.showInformationMessage(CLEAR_MESSAGE);
      return;
    }

    // Reveal the target artifact so the toast lands over the thing to act on.
    // A corruption node may point at a dangling id with no file — skip the open
    // in that case (still show the imperative; never throw).
    let filePath: string | undefined;
    try {
      filePath = artifactFileIndex(workspaceRoot).get(task.targetId);
    } catch {
      filePath = undefined;
    }
    if (filePath) {
      try {
        const doc = await vscode.workspace.openTextDocument(filePath);
        // Preview tab (reused across clicks, #906) that takes focus. The toast
        // below is not awaited, so it cannot steal focus from the editor.
        await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: false });
      } catch {
        // Opening failed — still surface the imperative below.
      }
    }

    // One-line toast — same normalization as the status bar (#1596), so raw
    // tasks.md markdown/metadata never reaches it either.
    // A refresh names everything that changed (SPEC-134 FR-17), which one line would cut short.
    const message = isFreshnessTask(task)
      ? task.evidence.explanation
      : formatImperativeForSignpost(task.imperative);
    vscode.window.showInformationMessage(`MinSpec: ${message}`);
  };
}
