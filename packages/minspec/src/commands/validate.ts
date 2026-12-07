import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { listSpecs, type SpecSummary } from '../lib/spec-catalog';
import { readSpecFile } from '../lib/spec';
import { loadConfig } from '../lib/config';
import { validateSpec } from '../lib/spec-validator';
import { epicRefSet } from '../lib/epic-manager';
import { getApprovalRecord, getApprovalStatus } from '../lib/approval';
import { explicitTerminalOf, type ExplicitTerminal } from '../lib/lifecycle';
import { folderForFile, resolveTargetFolder } from '../lib/resolve-folder';
import { readShardIdFiles, readSpecSetStatusFiles, specSetApprovalSubject } from '../lib/spec-layout';
import { readSpecTaskTally } from '../lib/artifact-graph';

interface SpecNodeLike {
  readonly spec?: SpecSummary;
}

/**
 * Command: Check a spec's completeness and report violations.
 * Read-only — does not change approval state.
 */
export async function validateSpecCommand(node?: SpecNodeLike): Promise<void> {
  // Multi-root safe: a tree-node click carries the spec's file path, so pin the
  // root to the folder actually containing it; otherwise prompt the user
  // (AIClarityAU/minspec#373). Previously used `workspaceFolders?.[0]`,
  // silently validating folder [0]'s specs regardless of which project was
  // right-clicked.
  const rootDir = node?.spec?.filePath
    ? folderForFile(node.spec.filePath) ?? (await resolveTargetFolder())
    : await resolveTargetFolder();
  if (!rootDir) return;

  let spec = node?.spec;
  if (!spec) {
    const specs = listSpecs(rootDir);
    if (specs.length === 0) {
      vscode.window.showInformationMessage('MinSpec: No specs found.');
      return;
    }
    const picked = await vscode.window.showQuickPick(
      specs.map((s) => ({ label: `${s.id}: ${s.title}`, description: s.tier, spec: s })),
      { placeHolder: 'Select a spec to check', ignoreFocusOut: true },
    );
    if (!picked) return;
    spec = picked.spec;
  }

  let result;
  try {
    const parsed = readSpecFile(spec.filePath);
    // SPEC-022 (INV-4): feed the validator the approval verdict + explicit
    // terminal so it can assert the literal `status:` mirror == derived status and
    // warn on drift. The explicit terminals (`archived`, `superseded`) are human
    // acts read from the literal status via the one shared resolver (#1520);
    // everything else is derived from {phases, approval}.
    // SPEC-212 x SPEC-059: an unsigned design.md/tasks.md in a SPEC-NNN set is judged by
    // its requirements.md's record, so both rules read the same approval. That does NOT make
    // them ask for the same literal: mirror-drift derives from the shard's OWN phases, while
    // spec-set agreement compares the two literals. A shard whose phases are ahead of
    // requirements.md must carry the derived, ahead literal (DQ-2 allows it), and a shard
    // with no phases derives `new`. A shard with its own record keeps it.
    const approvalSubject = getApprovalRecord(rootDir, spec.filePath) === undefined
      ? specSetApprovalSubject(spec.filePath)
      : spec.filePath;
    const approvalState = getApprovalStatus(rootDir, approvalSubject);
    const explicitTerminal: ExplicitTerminal = explicitTerminalOf(parsed.frontmatter.status);
    result = validateSpec(parsed, loadConfig(rootDir), {
      knownEpicRefs: epicRefSet(rootDir),
      approvalState,
      explicitTerminal,
      // #439: sibling shard files (design.md/tasks.md/…) in this spec's directory,
      // so a diverging shard id is flagged as an error.
      siblingShardFiles: readShardIdFiles(path.dirname(spec.filePath)),
      // SPEC-212 (#972): the spec-set's requirements/design/tasks texts, so a sibling
      // whose literal `status:` lags requirements.md's is a warning.
      specSetStatusFiles: readSpecSetStatusFiles(path.dirname(spec.filePath)),
      // #1751: implement.claimed-without-evidence — repo-relative existence check,
      // resolved here (not inside spec-validator.ts, which is filesystem-free by
      // design) against THIS workspace root.
      pathExists: (relPath) => fs.existsSync(path.join(rootDir, relPath)),
      // #1595: implement close-out rules - the same task reader the signpost uses.
      taskTally: readSpecTaskTally(spec.filePath, parsed),
    });
  } catch (err) {
    vscode.window.showErrorMessage(
      `MinSpec: Cannot read ${spec.id} — ${err instanceof Error ? err.message : String(err)}`,
    );
    return;
  }

  if (result.violations.length === 0) {
    vscode.window.showInformationMessage(
      `MinSpec: ✓ ${spec.id} is complete${result.effectiveAspects.length ? ` (aspects: ${result.effectiveAspects.join(', ')})` : ''}.`,
    );
    return;
  }

  const errors = result.violations.filter((v) => v.severity === 'error');
  const warnings = result.violations.filter((v) => v.severity === 'warning');
  const lines = result.violations.map(
    (v) => `${v.severity === 'error' ? '✗' : '⚠'} ${v.message}\n   ↳ ${v.fixHint}`,
  );

  const header = result.complete
    ? `${spec.id}: complete, ${warnings.length} warning(s)`
    : `${spec.id}: incomplete — ${errors.length} blocker(s), ${warnings.length} warning(s)`;

  await vscode.window.showInformationMessage(header, { modal: true, detail: lines.join('\n\n') });
}
