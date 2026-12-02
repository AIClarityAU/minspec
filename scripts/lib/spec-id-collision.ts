/**
 * Spec-id uniqueness — the missing half of a pair (#1418).
 *
 * DR ids have had a collision gate since #1226 (Rule 17 + `dr-id-collision.yml`). Spec ids
 * had none, and on 2026-08-07 **five** specs simultaneously declared `id: SPEC-052`:
 * push-work-via-branch, explain-affordance, gate-signal-linter, spec-id-in-tab-title and
 * stranded-branch-detection.
 *
 * Why that is worse than untidy: an approval sidecar is keyed by PATH, but everything a
 * human reads is keyed by ID. With the collision live, `npm run facts -- approval SPEC-052`
 * resolved to whichever directory it walked first, reported `UNAPPROVED`, and was **right
 * about that file** — while the maintainer's real approval sat on a different SPEC-052. Two
 * true statements about different files, presented as one answer about "SPEC-052". That is
 * the false-signpost class the never-wrong invariant exists to prevent.
 *
 * Root cause is a lost update, not carelessness: spec creation hands out
 * `max(existing) + 1` computed against the local checkout. Concurrent worktree sessions
 * (#168 — the normal mode here) each compute the same next number, each correctly, neither
 * able to see the other. Serialising creation is not on offer, so the collision has to be
 * caught rather than avoided.
 *
 * Two defects, mirroring the DR gate:
 *   - `duplicate`  — two spec directories declaring one `id:`.
 *   - `mismatch`   — a spec whose declared `id:` disagrees with its own directory name.
 *
 * The mismatch half is load-bearing, not cosmetic. Any cheap cross-PR check must key on
 * DIRECTORY NAMES (a PR's frontmatter is not cheaply readable across every open PR), so a
 * spec free to declare an id its directory does not carry would walk straight past it —
 * exactly the reasoning recorded for the DR gate's filename half.
 *
 * Pure: no fs, no network, no vscode. Tier-0 (constitution invariant 1).
 */

/** One spec's primary file: repo-relative path plus its raw bytes. */
export interface SpecFile {
  readonly file: string;
  readonly content: string;
}

export interface SpecIdDefect {
  readonly kind: 'duplicate' | 'mismatch';
  /** Repo-relative paths involved; `files[0]` is the one to blame in the message. */
  readonly files: string[];
  readonly message: string;
}

/** `specs/<product>/SPEC-052-slug/requirements.md` → `SPEC-052`. */
export function specIdFromPath(file: string): string | undefined {
  const m = file.replace(/\\/g, '/').match(/\/(SPEC-(\d+))[^/]*\//);
  return m ? canonicalSpecId(m[2]) : undefined;
}

/** Zero-pad to the corpus's 3-digit convention so `SPEC-52` and `SPEC-052` compare equal. */
export function canonicalSpecId(num: string): string {
  const n = num.replace(/^0+/, '') || '0';
  return `SPEC-${n.padStart(3, '0')}`;
}

/** The top-level `id:` of a frontmatter block, if it declares one. */
export function declaredSpecId(content: string): string | undefined {
  const block = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!block) return undefined;
  const m = block[1].match(/^id:[ \t]*(\S+)\s*$/m);
  return m ? m[1] : undefined;
}

/**
 * A product-root ("flat layout") spec file: `specs/<product>/<name>.md`, sitting directly in
 * the product directory rather than in a `SPEC-NNN-slug/` directory. On main this is
 * `specs/minspec/{requirements,design,tasks}.md`, SPEC-001. It has no directory id to
 * mismatch against, but its declared id is still a corpus primary key (#849).
 */
export function isRootLayoutSpecPath(file: string): boolean {
  return /(?:^|\/)specs\/[^/]+\/[^/]+\.md$/.test(file.replace(/\\/g, '/'));
}

/**
 * The spec directory a file belongs to — the unit that owns one id. For a file anywhere
 * under a `SPEC-NNN-slug/` directory that is the SPEC directory itself (so a nested file
 * is not read as a second claimant); for a product-root spec it is the product directory.
 */
function specDirOf(file: string): string {
  const norm = file.replace(/\\/g, '/');
  const m = norm.match(/^(.*?\/SPEC-\d+[^/]*)\//);
  return m ? m[1] : norm.slice(0, norm.lastIndexOf('/'));
}

/**
 * Returns every spec-id defect in the corpus. Empty array == clean.
 *
 * Considered: files whose PATH carries a `SPEC-NNN` directory, and product-root-layout spec
 * files (`isRootLayoutSpecPath`). Anything else is not a spec and is skipped rather than
 * guessed at.
 *
 * Uniqueness is keyed on the spec DIRECTORY, not the file (#849): a spec's shards
 * (requirements/design/tasks) share one id by design, so several files from one directory
 * are one claimant. Whether those shards agree with each other is Rule 7's check
 * (`validateShardIdConsistency`), not this one's.
 */
export function checkDeclaredSpecIds(files: SpecFile[]): SpecIdDefect[] {
  const defects: SpecIdDefect[] = [];
  /** canonical id → (spec directory → first file seen there) */
  const byId = new Map<string, Map<string, string>>();
  const claim = (id: string, file: string): void => {
    const dirs = byId.get(id) ?? new Map<string, string>();
    const dir = specDirOf(file);
    if (!dirs.has(dir)) dirs.set(dir, file);
    byId.set(id, dirs);
  };

  for (const { file, content } of files) {
    const fromPath = specIdFromPath(file);
    const declared = declaredSpecId(content);

    if (fromPath === undefined) {
      // A product-root spec has no directory id, so there is no mismatch to report; it
      // still owns its declared id. A non-SPEC or absent id there is Rule 2's to report.
      if (!isRootLayoutSpecPath(file) || declared === undefined) continue;
      const num = declared.match(/^SPEC-(\d+)$/);
      if (num) claim(canonicalSpecId(num[1]), file);
      continue;
    }

    // A declared id that is not a SPEC id at all (`id: DR-004`, `id: 52`) is a mismatch,
    // not an absence: the file claims an identity, and it is the wrong one.
    if (declared !== undefined) {
      const declaredNum = declared.match(/^SPEC-(\d+)$/);
      const canonical = declaredNum ? canonicalSpecId(declaredNum[1]) : undefined;

      if (canonical === undefined) {
        defects.push({
          kind: 'mismatch',
          files: [file],
          message: `declares \`id: ${declared}\`, which is not a SPEC id, but lives in a ${fromPath} directory. The id and the directory must agree — a cross-PR check keys on the directory name and cannot see frontmatter.`,
        });
        continue;
      }

      if (canonical !== fromPath) {
        defects.push({
          kind: 'mismatch',
          files: [file],
          message: `declares \`id: ${declared}\` but lives in a ${fromPath} directory. Rename the directory or fix the id so they agree — a cross-PR check keys on the directory name and cannot see frontmatter.`,
        });
        continue;
      }

      claim(canonical, file);
    }
    // An ABSENT `id:` is Rule 2's business (every spec must declare one), not this rule's.
    // Reporting it here too would double-report a single defect.
  }

  for (const [id, dirs] of [...byId.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const claimants = [...dirs.values()];
    if (claimants.length < 2) continue;
    defects.push({
      kind: 'duplicate',
      files: claimants,
      message: `${claimants.length} specs declare \`id: ${id}\` — ${claimants.join(', ')}. A spec id is the corpus's primary key: with two records under one id, an id-keyed lookup (the next-task resolver, the tree, \`facts approval\`) answers about whichever it walks first and silently misreports the others. Renumber all but one; keep the id on the APPROVED spec if there is one, since its approval sidecar is path-keyed and renaming its directory would strand the signature.`,
    });
  }

  return defects;
}
