import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import {
  createAdr,
  findSimilarAdrs,
  regenerateDrIndex,
  setAdrStatus,
  adrHasFrontmatter,
  listAdrs,
  validatePendingDrAmendments,
  ADR_STATUS_VALUES,
  type AdrStatus,
} from '../lib/adr-manager';
import type { AdrNode } from '../views/adr-tree-provider';
import { resolveTargetFolder, folderForFile } from '../lib/resolve-folder';
import { resolveActiveAdrPath } from '../lib/active-adr';
import { commitApprovalIfEnabled, commitBornIfUntracked } from './commit-on-approve';
import {
  assertHumanApprover,
  canonicalSpecHash,
  gitConfigEmail,
  specRelPath,
  type ApprovalRecord,
} from '../lib/approval';
import { sidecarPath, writeRecord } from '../lib/approval-store';
import { scopeIndexToDr } from '../lib/dr-index-scope';
import { showedOptInRefusal } from './opt-in-refusal';

function decisionsDirOverride(): { decisionsDir: string } | undefined {
  const decisionsDir = vscode.workspace
    .getConfiguration('minspec')
    .get<string>('decisionsDir');
  return decisionsDir ? { decisionsDir } : undefined;
}

/**
 * Dedup gate shared by both create paths. If an existing in-force ADR has a
 * near-duplicate title, prompt the user. On "Open existing" the existing file
 * is opened and 'cancel' is returned (no new ADR). Returns 'proceed' only when
 * there is no near-duplicate or the user explicitly chose "Create anyway".
 */
async function confirmNoDuplicate(
  folder: string,
  title: string,
  overrides: { decisionsDir: string } | undefined,
): Promise<'proceed' | 'cancel'> {
  const similar = findSimilarAdrs(folder, title, overrides);
  if (similar.length === 0) return 'proceed';

  const top = similar[0].adr;
  const more = similar.length > 1 ? ` (+${similar.length - 1} more)` : '';
  const OPEN = 'Open existing';
  const CREATE = 'Create anyway';
  const choice = await vscode.window.showWarningMessage(
    `MinSpec: A similar decision already exists — ${top.id}: ${top.title}${more}. Create a new ADR anyway, or open the existing one?`,
    { modal: true },
    OPEN,
    CREATE,
  );
  if (choice === OPEN) {
    const doc = await vscode.workspace.openTextDocument(top.filePath);
    await vscode.window.showTextDocument(doc);
    return 'cancel';
  }
  return choice === CREATE ? 'proceed' : 'cancel';
}

/** Advisory text only (#296): a hint shown after creation, never a gate. */
export const ADR_FILTER_HINT =
  'Tip: if this decision could be undone in under a day, a DR is probably not needed.';

/**
 * Command: Create a new Architecture Decision Record.
 * Prompts for title, creates DR-NNN.md with sequential numbering,
 * and opens the file for editing.
 */
export async function createAdrCommand(): Promise<void> {
  const folder = await resolveTargetFolder();
  if (!folder) return;

  // Prompt for title
  const title = await vscode.window.showInputBox({
    prompt: 'Title for the Architecture Decision Record',
    placeHolder: 'e.g., Use PostgreSQL for persistence',
    ignoreFocusOut: true,
    validateInput: (value) => {
      if (!value || value.trim().length === 0) {
        return 'Title is required';
      }
      if (value.trim().length > 120) {
        return 'Title must be 120 characters or fewer';
      }
      return null;
    },
  });

  if (!title) return; // Cancelled

  const decisionsDir = vscode.workspace
    .getConfiguration('minspec')
    .get<string>('decisionsDir');
  const overrides = decisionsDir ? { decisionsDir } : undefined;

  // Dedup gate: warn if an existing, in-force ADR covers the same decision.
  const gate = await confirmNoDuplicate(folder, title.trim(), overrides);
  if (gate === 'cancel') return;

  try {
    const adr = createAdr(folder, title.trim(), overrides);

    // Open the new file
    const doc = await vscode.workspace.openTextDocument(adr.filePath);
    await vscode.window.showTextDocument(doc);

    // ADR filter (#296): the CDD "can this be undone in under a day?" heuristic,
    // surfaced as an advisory line on the confirmation toast. It is not awaited
    // and has no buttons, so it never blocks, never asks per ADR, and the DR is
    // already created either way.
    vscode.window.showInformationMessage(
      `MinSpec: Created ${adr.id} — ${adr.title}. ${ADR_FILTER_HINT}`,
    );
  } catch (err) {
    if (showedOptInRefusal(err)) return;
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`MinSpec: Failed to create ADR — ${message}`);
  }
}

const STATUS_LABELS: Record<AdrStatus, string> = {
  proposed: '$(circle-outline) Proposed',
  accepted: '$(check) Accepted',
  deprecated: '$(circle-slash) Deprecated',
  superseded: '$(arrow-swap) Superseded',
};

type ResolvedAdr = { filePath: string; status: AdrStatus; id: string };

interface AdrPickOptions {
  /** Keep a decision in the quick-pick only when its status passes this. */
  include: (status: AdrStatus) => boolean;
  /** Shown when decisions exist but none survive the `include` filter. */
  emptyMessage: string;
}

/**
 * Resolve which decision to act on: tree node → open decision → quick-pick.
 *
 * The bug this fixes: the command identified its target ONLY from the open
 * editor, and hard-failed ("No decision selected") whenever that detection
 * missed — e.g. a Ctrl-Shift-V preview opened to the side leaves
 * `activeTextEditor` pointed at another file, so the open ADR couldn't be
 * recovered and the user was stranded with no way forward. The fix gives the
 * command the same backstop spec approval has (commands/approve.ts `pickSpec`):
 * a quick-pick of all decisions. So:
 *
 *   1. Tree node (inline ✓ / right-click) — the user picked that exact decision.
 *   2. Open decision (preview-aware via resolveActiveAdrPath / #110) — the fast
 *      path: when a known decision is open, act on it directly, no pick.
 *   3. Backstop — open-decision detection missed → quick-pick of all decisions
 *      so the command can NEVER dead-end (the old failure mode).
 */
async function pickAdr(
  node: AdrNode | undefined,
  placeholder: string,
  opts: AdrPickOptions,
): Promise<ResolvedAdr | undefined> {
  // 1. Tree node — carries its own state, no filesystem read needed.
  const fromNode = node?.adr;
  if (fromNode?.filePath) {
    return { filePath: fromNode.filePath, status: fromNode.status, id: fromNode.id };
  }

  const overrides = decisionsDirOverride();

  // 2. Open decision — the fast path. resolveActiveAdrPath() survives markdown
  //    preview (#110); when it points at a known decision, act on it directly.
  const activePath = resolveActiveAdrPath();
  const openFolder = activePath ? folderForFile(activePath) : undefined;
  if (activePath && openFolder) {
    const target = path.resolve(activePath);
    const match = listAdrs(openFolder, overrides).find(
      a => path.resolve(a.filePath) === target,
    );
    if (match) {
      return { filePath: match.filePath, status: match.status, id: match.id };
    }
  }

  // 3. Backstop — nothing resolved from the editor. Offer a quick-pick of all
  //    decisions instead of dead-ending, mirroring spec approval's pickSpec.
  const folder = openFolder ?? (await resolveTargetFolder());
  if (!folder) return undefined;

  const adrs = listAdrs(folder, overrides);
  if (adrs.length === 0) {
    vscode.window.showInformationMessage('MinSpec: No decisions found.');
    return undefined;
  }

  const items = adrs
    .filter(a => opts.include(a.status))
    .map(a => ({
      label: `${a.id}: ${a.title}`,
      description: a.status,
      adr: { filePath: a.filePath, status: a.status, id: a.id } as ResolvedAdr,
    }));
  if (items.length === 0) {
    vscode.window.showInformationMessage(opts.emptyMessage);
    return undefined;
  }

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: placeholder,
    ignoreFocusOut: true,
  });
  return picked?.adr;
}

/** The DR's own frontmatter `tier:` (T1-T4), or undefined — never inferred (D10). */
export function declaredTier(filePath: string): string | undefined {
  try {
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(filePath, 'utf-8'))?.[1] ?? '';
    return /^tier:[ \t]*(T[1-4])\b/m.exec(fm)?.[1];
  } catch {
    return undefined;
  }
}

/** Write the new status, regenerate the index, surface result. */
async function applyStatus(
  filePath: string,
  id: string,
  status: AdrStatus,
  opts: { commit?: boolean } = {},
): Promise<void> {
  try {
    // SPEC-041 Slice 1 / DR-062 section 2 / DR-056: accepting a DR is a human act. Gate
    // on the approver identity BEFORE any write (the born commit, the status flip, the
    // INDEX regen, the sidecar), so a denied identity leaves the DR bytes untouched. This
    // sits in applyStatus, not acceptAdrCommand, so Set Status -> accepted cannot route
    // around it. It throws `ApproverDeniedError`, surfaced by the catch below.
    const folder = folderForFile(filePath);
    let approver: string | undefined;
    if (status === 'accepted') {
      approver = gitConfigEmail(folder ?? path.dirname(filePath));
      assertHumanApprover(approver);

      // #3106: Rule 16 (scripts/validate-frontmatter.ts) fails an ACCEPTED DR whose
      // supersedes / supersedes_partial / amends targets never mention it. Accepting
      // flips one status and touches no target, so an unprepared target makes the
      // acceptance PR red with no way to fix it inside that PR. Refuse BEFORE any write
      // and say which targets need the note; the fix belongs in the proposing PR.
      const unprepared = validatePendingDrAmendments(path.dirname(filePath)).filter((g) => g.source === id);
      if (unprepared.length > 0) {
        const targets = [...new Set(unprepared.map((g) => g.target))].join(', ');
        throw new Error(
          `${id} cannot be accepted yet: ${targets} never mention${unprepared.length === 1 ? 's' : ''} ${id}. ` +
            `Add an "Amended by ${id}" note to each, then accept (otherwise CI Rule 16 fails the acceptance).`,
        );
      }
    }

    // Pre-MinSpec DRs have no frontmatter. `setAdrStatus` will synthesize one,
    // but that mutates the file beyond a one-line status flip — so offer it
    // first rather than silently rewriting a hand-authored doc (#201).
    // SPEC-095 FR-6: a record that opens with `---` but whose block cannot be read is NOT
    // "no frontmatter": `adrHasFrontmatter` throws for it, so the catch below shows the
    // error (naming the file) before any write, and no offer to add a second block.
    if (!adrHasFrontmatter(filePath)) {
      const ADD = 'Add Frontmatter';
      const choice = await vscode.window.showWarningMessage(
        `${id} predates MinSpec and has no frontmatter block. ` +
          `Add one (id, title, status, date) so MinSpec can track its status?`,
        { modal: true },
        ADD,
      );
      if (choice !== ADD) return;
    }

    // Issue #577: a DR that was never committed is about to be flipped to a
    // terminal status by `setAdrStatus` below, BEFORE it's ever staged. The
    // commit-on-approve call further down would then stage it as a brand-new
    // ADDED file already claiming e.g. `accepted`, which the DR-029
    // born-proposed pre-commit gate correctly rejects. Give the file its own
    // born commit NOW, capturing its pre-flip content, so the later flip
    // lands as a legitimate Modify — see commitBornIfUntracked for the full
    // rationale. No-op when the file is already tracked or commit-on-approve
    // is off.
    if (opts.commit && folder) {
      await commitBornIfUntracked(folder, filePath, `chore(adr): add ${id}`);
    }

    setAdrStatus(filePath, status);

    // The hash-locked record for this acceptance: the existing `ApprovalRecord`, written to
    // `.minspec/approvals/<DR path>.json`, hashed AFTER the flip so it covers the exact bytes
    // being committed (`status` is not part of the canonical hash; a synthesized frontmatter
    // block is). `tier` is the DR's own declaration when it has one and is never invented:
    // the TS reader drops a record without one, which only matters to a TS consumer, as
    // the review-side witness (scripts/approval-provenance.py) reads the JSON directly.
    let sidecarAbs: string | undefined;
    if (approver !== undefined && folder) {
      const hash = canonicalSpecHash(filePath);
      if (hash === null) throw new Error(`cannot read ${id} to hash its acceptance`);
      const tier = declaredTier(filePath);
      const rel = specRelPath(folder, filePath);
      writeRecord(folder, {
        specPath: rel,
        specHash: hash,
        approvedAt: new Date().toISOString(),
        approvedBy: approver,
        ...(tier ? { tier } : {}),
        migrated: false,
        baselineBlob: '',
      } as ApprovalRecord);
      sidecarAbs = sidecarPath(folder, rel);
    }

    // Keep the Decision Register index in sync with the new status (the
    // register of the folder that contains the changed ADR).
    if (folder) {
      const decisionsDir = vscode.workspace
        .getConfiguration('minspec')
        .get<string>('decisionsDir');
      try {
        regenerateDrIndex(folder, decisionsDir ? { decisionsDir } : undefined);
      } catch {
        // Index regen is best-effort; status write already succeeded.
      }
    }

    // Commit-on-approve: accepting a decision commits the flipped doc + the
    // regenerated register INDEX in one pathspec-safe commit (SPEC-022 FR-1).
    // Only the Accept path opts in — a manual Set Status is not an approval, so
    // it leaves the change staged for the user to commit.
    let suffix = '';
    let stranded = false;
    if (opts.commit && folder) {
      const indexPath = path.join(path.dirname(filePath), 'INDEX.md');
      // #2021: the regen above rewrote EVERY row from disk; keep only this DR's so an
      // unrelated DR's uncommitted status change cannot ride into this approval commit.
      scopeIndexToDr(folder, indexPath, id);
      const committed = await commitApprovalIfEnabled(
        folder,
        sidecarAbs ? [filePath, indexPath, sidecarAbs] : [filePath, indexPath],
        `chore(accept): ${id} → ${status}`,
      );
      suffix = committed.suffix;
      stranded = committed.stranded === true;
    }

    // #1163: an acceptance that sits only in the working tree is invisible to everyone
    // else and one discard from gone. Never report it with the plain success toast —
    // a warning that states the state, so it cannot be mistaken for a landed acceptance.
    if (stranded) {
      vscode.window.showWarningMessage(
        `MinSpec: ${id} → ${status}, but the acceptance is NOT committed${suffix} — ` +
          `it exists only as an uncommitted edit in your working tree. Commit it on a branch to keep it.`,
      );
    } else {
      vscode.window.showInformationMessage(`MinSpec: ${id} → ${status}${suffix}`);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`MinSpec: Failed to set status — ${message}`);
  }
}

/**
 * Command: Accept a proposed ADR (inline ✓ on hover). Flips status to
 * `accepted` in one click. No-op confirmation if already accepted.
 */
export async function acceptAdrCommand(node?: AdrNode): Promise<void> {
  const resolved = await pickAdr(node, 'Select a decision to accept', {
    // Already-accepted decisions have nothing to do here; hide them from the
    // pick. A tree-node invocation can still arrive accepted — guarded below.
    include: (status) => status !== 'accepted',
    emptyMessage: 'MinSpec: No decisions awaiting acceptance — all are already accepted.',
  });
  if (!resolved) return;
  if (resolved.status === 'accepted') {
    vscode.window.showInformationMessage(`MinSpec: ${resolved.id} already accepted.`);
    return;
  }
  await applyStatus(resolved.filePath, resolved.id, 'accepted', { commit: true });
}

/**
 * Command: Set an ADR's status via a quick pick of all lifecycle states.
 * Right-click → Set Status. Current status marked.
 */
export async function setAdrStatusCommand(node?: AdrNode): Promise<void> {
  const resolved = await pickAdr(node, 'Select a decision to set status', {
    include: () => true, // every decision is a valid target for a status change
    emptyMessage: 'MinSpec: No decisions found.',
  });
  if (!resolved) return;

  const items: (vscode.QuickPickItem & { value: AdrStatus })[] =
    ADR_STATUS_VALUES.map(status => ({
      label: STATUS_LABELS[status],
      description: status === resolved.status ? 'current' : undefined,
      value: status,
    }));

  const picked = await vscode.window.showQuickPick(items, {
    placeHolder: `Set status for ${resolved.id} (currently ${resolved.status})`,
    ignoreFocusOut: true,
  });
  if (!picked || picked.value === resolved.status) return;

  await applyStatus(resolved.filePath, resolved.id, picked.value);
}

/**
 * Command: Regenerate the Decision Register INDEX.md with a detailed entry
 * (header + clickable title + 40–80 word summary) per DR file. Preserves
 * any user-authored content outside the auto-managed markers.
 */
export async function regenerateDrIndexCommand(): Promise<void> {
  const folder = await resolveTargetFolder();
  if (!folder) return;

  const decisionsDir = vscode.workspace
    .getConfiguration('minspec')
    .get<string>('decisionsDir');

  try {
    const result = regenerateDrIndex(
      folder,
      decisionsDir ? { decisionsDir } : undefined,
    );

    const doc = await vscode.workspace.openTextDocument(result.filePath);
    await vscode.window.showTextDocument(doc);

    vscode.window.showInformationMessage(
      `MinSpec: Regenerated DR INDEX (${result.count} decision${result.count === 1 ? '' : 's'}).`,
    );
  } catch (err) {
    if (showedOptInRefusal(err)) return;
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`MinSpec: Failed to regenerate DR INDEX — ${message}`);
  }
}

/**
 * Auto-prompt for ADR creation after T4 classification.
 * Called from the classification flow when a task is classified as T4.
 * Returns true if the user chose to create an ADR.
 */
export async function promptAdrOnT4Classification(taskTitle?: string): Promise<boolean> {
  const choice = await vscode.window.showInformationMessage(
    'MinSpec: T4 classification detected. Architecture decisions should be recorded. Create an ADR?',
    'Create ADR',
    'Skip',
  );

  if (choice !== 'Create ADR') return false;

  const folder = await resolveTargetFolder();
  if (!folder) return false;

  // Pre-fill title from task if available
  const title = await vscode.window.showInputBox({
    prompt: 'Title for the Architecture Decision Record',
    placeHolder: 'e.g., Use PostgreSQL for persistence',
    value: taskTitle ? `Decision for: ${taskTitle}` : '',
    ignoreFocusOut: true,
    validateInput: (value) => {
      if (!value || value.trim().length === 0) {
        return 'Title is required';
      }
      return null;
    },
  });

  if (!title) return false;

  const decisionsDir = vscode.workspace
    .getConfiguration('minspec')
    .get<string>('decisionsDir');
  const overrides = decisionsDir ? { decisionsDir } : undefined;

  // Dedup gate: warn if an existing, in-force ADR covers the same decision.
  const gate = await confirmNoDuplicate(folder, title.trim(), overrides);
  if (gate === 'cancel') return false;

  try {
    const adr = createAdr(folder, title.trim(), overrides);

    const doc = await vscode.workspace.openTextDocument(adr.filePath);
    await vscode.window.showTextDocument(doc);

    vscode.window.showInformationMessage(
      `MinSpec: Created ${adr.id} — ${adr.title}`,
    );
    return true;
  } catch (err) {
    if (showedOptInRefusal(err)) return false;
    const message = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(`MinSpec: Failed to create ADR — ${message}`);
    return false;
  }
}
