/**
 * Pure decision for Rule 30 (#1227): a committed approval sidecar must still describe
 * the file it approves.
 *
 * THE GAP. #1205 landed a sidecar + `status: planning`; #1181 then added `implements:`
 * (a canonical-hashed field), so `main` carried an approved-looking spec whose record
 * resolved `stale`. Each PR was green: CI checked that `implements:` was PRESENT, never
 * the invariant its arrival broke. The write-side pre-commit gate (#424) cannot see a
 * pair of PRs that are each fine alone, so the check has to run on the merged tree.
 *
 * Severity: a stale SPEC sidecar is fatal. A stale decision-record/epic sidecar is only a
 * warning, because the corpus already carries such records and failing on history would
 * strand the build; they stay visible rather than silent.
 *
 * I/O-free: the caller lists records and supplies the file hash and the kind classifier.
 */

export type StaleKind = 'spec' | 'adr' | 'epic';

export interface SidecarRecordRef {
  readonly specPath: string;
  readonly specHash: string;
}

export interface StaleSidecar {
  readonly specPath: string;
  readonly kind: StaleKind;
  readonly recorded: string;
  readonly current: string;
  readonly fatal: boolean;
}

/**
 * @param currentHash canonical hash of the file at `specPath`; null when the file is
 *   absent/unreadable (not this rule's concern - a missing file has no hash to disagree).
 * @param classify    approvable-kind classifier; undefined = not approvable (an orphan,
 *   reported by Rule 10), so skipped here.
 */
export function findStaleSidecars(
  records: readonly SidecarRecordRef[],
  currentHash: (specPath: string) => string | null,
  classify: (specPath: string) => StaleKind | undefined,
): StaleSidecar[] {
  const out: StaleSidecar[] = [];
  for (const rec of records) {
    const kind = classify(rec.specPath);
    if (!kind) continue;
    const current = currentHash(rec.specPath);
    if (current === null || current === rec.specHash) continue;
    out.push({ specPath: rec.specPath, kind, recorded: rec.specHash, current, fatal: kind === 'spec' });
  }
  return out;
}

// ── #3831: a live delegation makes a stale spec approval the expected state ─────────────
//
// THE DEADLOCK. Under a delegation (DLG-001, DR-108) the bot re-approves a spec only after
// its content has merged (`delegated-approval.ts`, `pr-not-merged`), and a pull request may
// not carry both a content change and its own approval (DR-081 section 5). A fatal Rule 30
// then left no sanctioned way to edit an approved spec: the content pull request was red
// until it carried an approval it is not allowed to carry. The founder chose "warn,
// re-approve" (queue item b3831, 2026-11-20): when a live delegation covers the spec, the
// stale record is reported, the spec reads unapproved until the delegated caller
// re-approves it after merge, and the freeze gate (`scripts/hooks/spec-gate.py`) keeps
// refusing code against it meanwhile.
//
// NARROW ON PURPOSE. Only a FATAL (spec) finding is ever downgraded; the caller's coverage
// witness decides, and it must also refuse when the change touches the approval record
// itself (a record a change wrote for bytes it then edited is an approval of the wrong
// text, which no delegation excuses). A witness that throws, or answers anything but
// `covered: true`, leaves the finding fatal (fail closed, constitution invariant 2).

export interface StaleCoverage {
  readonly covered: boolean;
  /** Why: the delegation id when covered, the refusal reason when not. */
  readonly detail: string;
}

export interface JudgedStaleSidecar {
  readonly sidecar: StaleSidecar;
  /** Final severity after delegation coverage. */
  readonly fatal: boolean;
  /** Coverage outcome, present only when a fatal finding was put to the witness. */
  readonly note?: string;
}

export function applyStaleDelegationCoverage(
  stale: readonly StaleSidecar[],
  coverage: (s: StaleSidecar) => StaleCoverage,
): JudgedStaleSidecar[] {
  return stale.map((s): JudgedStaleSidecar => {
    if (!s.fatal) return { sidecar: s, fatal: false };
    let c: StaleCoverage;
    try {
      c = coverage(s);
    } catch (e) {
      c = { covered: false, detail: `the delegation check could not run: ${(e as Error).message}` };
    }
    if (c.covered === true) return { sidecar: s, fatal: false, note: `allowed under a live delegation (#3831): ${c.detail}` };
    return { sidecar: s, fatal: true, note: `no live delegation excuses it (#3831): ${c.detail}` };
  });
}
