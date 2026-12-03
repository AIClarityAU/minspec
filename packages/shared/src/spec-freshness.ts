/**
 * Spec freshness - SPEC-134 (specify just in time) FR-16.
 *
 * Answers one question about an approved spec nobody has started building: has anything it
 * names changed since it was written? The caller reads git and the files; this only decides.
 *
 * INVARIANTS:
 *   - `unknown` is never `fresh` (INV-2). `fresh` needs a baseline, every file and target
 *     read, and no problem reported. Anything missing is `unknown`, with the reason.
 *   - A known change is `stale` even when something else could not be read. What could not
 *     be read is listed beside it.
 *   - Pure (INV-9): no filesystem, git, network or `vscode`, and no imports at all.
 */

/** The commit a spec is compared against. */
export interface FreshnessBaseline {
  readonly commit: string;
  /** True when no baseline was recorded and it was worked out from git history (FR-15). */
  readonly derived: boolean;
}

/** A file from `implements:` or `affects:`, compared with the baseline. */
export type FreshnessFile =
  | { readonly path: string; readonly changed: boolean }
  | { readonly path: string; readonly unreadable: string };

/** A `depends_on` target. Both hashes are `specHash`, the one approvals use. */
export type FreshnessTarget =
  | {
      readonly id: string;
      /** Null when the target did not exist at the baseline. */
      readonly atBaseline: string | null;
      readonly now: string;
    }
  | { readonly id: string; readonly unreadable: string };

export interface FreshnessInput {
  /** Null when no baseline could be read. */
  readonly baseline: FreshnessBaseline | null;
  /** Null when the files could not be compared. An empty list means the spec names none. */
  readonly files: readonly FreshnessFile[] | null;
  /** Null when the targets could not be compared. An empty list means the spec says "none". */
  readonly targets: readonly FreshnessTarget[] | null;
  /** Reasons the whole check is incomplete, for example a shallow clone. */
  readonly problems: readonly string[];
}

export interface FreshnessChange {
  readonly kind: 'file' | 'target';
  /** The file's path, or the target's id. */
  readonly name: string;
}

export type Freshness =
  | { readonly state: 'fresh'; readonly baseline: FreshnessBaseline }
  | {
      readonly state: 'stale';
      readonly baseline: FreshnessBaseline;
      readonly changed: readonly [FreshnessChange, ...FreshnessChange[]];
      /** What could not be checked as well. Empty when everything was read. */
      readonly unchecked: readonly string[];
    }
  | { readonly state: 'unknown'; readonly baseline: FreshnessBaseline | null; readonly reason: string };

/** The reason given before anything has been read. */
export const FRESHNESS_NOT_CHECKED = 'not checked yet';

export function assessFreshness(input: FreshnessInput): Freshness {
  const { baseline, files, targets } = input;
  const unchecked = input.problems.map((p) => p.trim() || 'the check did not finish');
  const changed: FreshnessChange[] = [];

  if (files === null) {
    unchecked.push('its files could not be compared');
  } else {
    for (const f of files) {
      if ('unreadable' in f) unchecked.push(`${f.path}: ${f.unreadable}`);
      else if (f.changed) changed.push({ kind: 'file', name: f.path });
    }
  }

  if (targets === null) {
    unchecked.push('its dependencies could not be compared');
  } else {
    for (const t of targets) {
      if ('unreadable' in t) unchecked.push(`${t.id}: ${t.unreadable}`);
      else if (t.atBaseline !== t.now) changed.push({ kind: 'target', name: t.id });
    }
  }

  // With no baseline there is nothing to have changed since, so a claimed change proves nothing.
  if (baseline === null) {
    return { state: 'unknown', baseline, reason: unchecked.join('; ') || 'its baseline could not be read' };
  }
  const [first, ...rest] = changed;
  if (first !== undefined) return { state: 'stale', baseline, changed: [first, ...rest], unchecked };
  if (unchecked.length > 0) return { state: 'unknown', baseline, reason: unchecked.join('; ') };
  return { state: 'fresh', baseline };
}
