/**
 * T3 #4175 - the drain's delegated spec approval and merge trust the repository's review
 * App, and nothing else.
 *
 * The drain spawns `delegated-approval.ts` and `delegated-merge.ts` from an environment
 * that names neither AI_REVIEW_APP nor AI_REVIEW_BOT_LOGINS (an App token cannot read
 * Actions variables). It fell back to the builder default, so every verdict written by
 * `aiclarity-minspec-review[bot]` (#4078) tripped `reviewer-identity-mismatch` and no spec
 * left `specifying`. The CLI entrypoints now fill this repository's committed reviewer
 * configuration (`applyRepositoryReviewer`) before judging. The pure judges are unchanged:
 * reviewer-identity-parity.test.ts still pins them to the workflows' rule.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

import {
  AI_REVIEW_WORKFLOW_PATH,
  REPOSITORY_REVIEWER_ENV,
  applyRepositoryReviewer,
  judgeHeadReviewPass,
  resolveReviewer,
  withRepositoryReviewer,
  type ReviewEvidence,
} from '../../../scripts/lib/delegated-approval';
import { useHostileAmbientDrainKnobs } from './helpers/drain-env';

// Module scope: every drain test file runs with the leak primed (#2574).
useHostileAmbientDrainKnobs();

const ROOT = path.resolve(__dirname, '../../..');
const BUILDER = 'minspec-sdd[bot]';
const REVIEW_APP = 'aiclarity-minspec-review[bot]';
const HEAD = 'd'.repeat(40);

/** A complete, CI-bound pass: the check-run from App `appSlug`, the comment from `login`. */
function pass(appSlug: string | undefined, login: string): ReviewEvidence {
  return {
    pull: { number: 4156, merged: false, headSha: HEAD, headRef: 'spec/x', authorLogin: BUILDER, files: ['specs/minspec/SPEC-1-x/requirements.md'] },
    artifactAtHead: '',
    comments: [
      {
        id: 300,
        url: 'https://github.com/AIClarityAU/minspec/pull/4156#issuecomment-300',
        login,
        body: '## 🤖 AI review — `ai-review:pass`\n\nOK.',
        createdAt: '2026-11-27T10:05:00Z',
      },
    ],
    checkRuns: [{ name: 'ai-review', status: 'completed', conclusion: 'success', appSlug, headSha: HEAD, completedAt: '2026-11-27T10:05:10Z' }],
    workflowRuns: [
      { path: AI_REVIEW_WORKFLOW_PATH, event: 'pull_request', status: 'completed', headSha: HEAD, runStartedAt: '2026-11-27T10:00:00Z', updatedAt: '2026-11-27T10:06:00Z' },
    ],
  };
}

/** The reviewer the drain's CLI resolves from an environment naming neither variable. */
const drainReviewer = () => resolveReviewer(withRepositoryReviewer({ PATH: '/usr/bin' }));

describe('T3 #4175 - drain reviewer identity', () => {
  it('the drain default is review mode, trusting the review App alone', () => {
    const r = drainReviewer();
    expect(r.fault).toBe('');
    expect(r.allowlist).toEqual([REVIEW_APP]);
    expect(REPOSITORY_REVIEWER_ENV).toEqual({ AI_REVIEW_APP: 'review', AI_REVIEW_BOT_LOGINS: REVIEW_APP });
  });

  it('(a) a verdict written by aiclarity-minspec-review is trusted (the #4156 case)', () => {
    const r = judgeHeadReviewPass(pass('aiclarity-minspec-review', REVIEW_APP), drainReviewer());
    expect(r.ok).toBe(true);
  });

  it('(b) an unknown login, and the builder App, are still refused', () => {
    for (const [slug, login] of [
      ['some-other-app', 'some-other-app[bot]'],
      ['minspec-sdd', BUILDER],
    ] as const) {
      const r = judgeHeadReviewPass(pass(slug, login), drainReviewer());
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toBe('reviewer-identity-mismatch');
    }
    // A review-App check-run with a comment from anyone else is no verdict.
    for (const login of ['some-other-app[bot]', BUILDER, 'harvest316']) {
      const r = judgeHeadReviewPass(pass('aiclarity-minspec-review', login), drainReviewer());
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toBe('no-ai-review-comment');
    }
  });

  it('(c) an absent or unreadable identity is refused', () => {
    for (const slug of [undefined, '']) {
      const r = judgeHeadReviewPass(pass(slug, REVIEW_APP), drainReviewer());
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toBe('reviewer-identity-mismatch');
    }
    for (const login of ['', undefined as unknown as string]) {
      const r = judgeHeadReviewPass(pass('aiclarity-minspec-review', login), drainReviewer());
      expect(r.ok).toBe(false);
      expect(!r.ok && r.reason).toBe('no-ai-review-comment');
    }
  });

  it('an environment that sets either variable wins outright, never mixed with the default', () => {
    expect(withRepositoryReviewer({ AI_REVIEW_APP: 'builder' })).toEqual({ AI_REVIEW_APP: 'builder' });
    expect(withRepositoryReviewer({ AI_REVIEW_BOT_LOGINS: BUILDER })).toEqual({ AI_REVIEW_BOT_LOGINS: BUILDER });
    // Explicit builder: the review App's verdict is foreign again (the operator's choice).
    const r = judgeHeadReviewPass(pass('aiclarity-minspec-review', REVIEW_APP), resolveReviewer({ AI_REVIEW_APP: 'builder' }));
    expect(!r.ok && r.reason).toBe('reviewer-identity-mismatch');
    // Blank values count as unset, as the workflows' `||` default treats them.
    expect(withRepositoryReviewer({ AI_REVIEW_APP: ' ', AI_REVIEW_BOT_LOGINS: '' })).toEqual(REPOSITORY_REVIEWER_ENV);
  });

  it('applyRepositoryReviewer fills only an environment naming neither variable', () => {
    const empty: NodeJS.ProcessEnv = {};
    applyRepositoryReviewer(empty);
    expect(empty).toEqual({ ...REPOSITORY_REVIEWER_ENV });
    const operator: NodeJS.ProcessEnv = { AI_REVIEW_APP: 'builder' };
    applyRepositoryReviewer(operator);
    expect(operator).toEqual({ AI_REVIEW_APP: 'builder' });
  });

  // Wiring: each CLI the drain spawns applies the repository reviewer before it judges.
  for (const [file, firstJudgement] of [
    ['scripts/lib/delegated-approval.ts', 'code = main();'],
    ['scripts/lib/delegated-merge.ts', 'planDelegatedMerge(gatherMergeInput('],
  ] as const) {
    it(`${file}: the CLI entry applies the repository reviewer before judging`, () => {
      const src = fs.readFileSync(path.join(ROOT, file), 'utf-8');
      const entry = src.slice(src.lastIndexOf('if (/(^|[\\\\/])delegated-'));
      expect(entry.length).toBeGreaterThan(0);
      const at = entry.indexOf('applyRepositoryReviewer();');
      const judged = entry.indexOf(firstJudgement);
      expect(at).toBeGreaterThan(-1);
      expect(judged).toBeGreaterThan(at);
    });
  }
});
