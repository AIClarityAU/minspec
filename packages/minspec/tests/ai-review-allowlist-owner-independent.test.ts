/**
 * REGRESSION (#459): the ai-review reviewer allowlist must never be derived from the
 * repository OWNER login.
 *
 * Root cause of #459: the first provenance guard (#397, inline in ready-to-merge.yml)
 * fell back to `context.repo.owner` when the allowlist variable was unset. After the
 * repo moved from the personal account `harvest316` to the `AIClarityAU` org, the owner
 * login became an org — which can never author a label event under its own login — so
 * every legitimate `ai-review:pass` was stripped ~6 s after it was applied, with no
 * visible error. Nothing pinned "the allowlist is owner-independent", so an ownership
 * change silently disarmed the merge gate.
 *
 * The owner fallback was removed by #425 (guard extracted to ai-review-guard.js) and the
 * default replaced by the shipped product constant `minspec-sdd[bot]` (#1615, DR-054),
 * which does not change when the repository changes hands. This file pins that property
 * on every copy that can carry it — the live workflows, the scaffolded templates, and the
 * guard's resolver — so a reintroduced owner-derived default goes red here instead of
 * silently reverting labels after the next transfer.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { AI_REVIEW_WORKFLOW, READY_TO_MERGE_WORKFLOW } from '../src/lib/ci-review-templates';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- the guard is CommonJS, loaded exactly as the workflow loads it
const GUARD = require('../../../.github/scripts/ai-review-guard.js');

const REPO = path.resolve(__dirname, '../../..');
const read = (rel: string): string => fs.readFileSync(path.join(REPO, rel), 'utf-8');

/** The shipped reviewer identity (DR-054) — a product constant, not an owner login. */
const BOT = 'minspec-sdd[bot]';

/** Every workflow text that sets the reviewer allowlist, live and scaffolded. */
const SOURCES: Array<[string, string]> = [
  ['.github/workflows/ready-to-merge.yml (live)', read('.github/workflows/ready-to-merge.yml')],
  ['.github/workflows/ai-review.yml (live)', read('.github/workflows/ai-review.yml')],
  ['READY_TO_MERGE_WORKFLOW (template)', READY_TO_MERGE_WORKFLOW],
  ['AI_REVIEW_WORKFLOW (template)', AI_REVIEW_WORKFLOW],
];

/** Expressions that resolve to the repository owner in a workflow or github-script. */
const OWNER_REFS = /repository_owner|repo\.owner|repository\.owner|github\.event\.repository\.owner/;

/** Every `AI_REVIEW_BOT_LOGINS:` env assignment in a workflow text. */
function allowlistAssignments(text: string): string[] {
  return text.split('\n').filter((l) => /^\s*AI_REVIEW_BOT_LOGINS:\s/.test(l));
}

describe('#459 — the reviewer allowlist is independent of the repository owner', () => {
  for (const [name, text] of SOURCES) {
    describe(name, () => {
      const lines = allowlistAssignments(text);

      it('sets the allowlist at least once (the assertions below are not vacuous)', () => {
        expect(lines.length).toBeGreaterThan(0);
      });

      it('defaults an unset variable to the shipped bot login, never an owner expression', () => {
        for (const line of lines) {
          expect(line).not.toMatch(OWNER_REFS);
          expect(line.trim()).toBe(`AI_REVIEW_BOT_LOGINS: \${{ vars.AI_REVIEW_BOT_LOGINS || '${BOT}' }}`);
        }
      });

      it('never feeds an owner expression into an allowlist parse', () => {
        // The #397 shape: `parseAllowlist(process.env.X || context.repo.owner)` or an
        // owner pushed onto the list after parsing. Any line that touches the allowlist
        // helpers AND names the owner is that shape.
        const offending = text
          .split('\n')
          .filter((l) => /parseAllowlist|resolveReviewerAllowlist|effectiveAllowlist|allowlist\s*=/.test(l))
          .filter((l) => OWNER_REFS.test(l));
        expect(offending).toEqual([]);
      });
    });
  }

  it('the guard resolves an unset variable to the bot alone — no owner input exists', () => {
    // `raw` is what the workflow passes after its own `|| 'minspec-sdd[bot]'` default.
    const r = GUARD.resolveReviewerAllowlist({ mode: '', raw: BOT });
    expect(r.fault).toBeFalsy();
    expect(r.allowlist).toEqual([BOT]);
  });

  it('an org owner login is not authorized by default after a transfer', () => {
    // The #459 incident: owner `aiclarityau` (an org) and the human `harvest316`. Neither
    // is on the default allowlist, in either identity mode, whoever owns the repo.
    for (const identity of ['app', 'actions']) {
      const { allowlist } = GUARD.effectiveAllowlist({
        raw: BOT,
        identity,
        varSet: false,
        isFork: false,
        touchesMachinery: false,
      });
      expect(allowlist).not.toContain('aiclarityau');
      expect(allowlist).not.toContain('harvest316');
      expect(allowlist).toContain(BOT);
    }
  });
});
