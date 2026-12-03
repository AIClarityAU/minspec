/**
 * The calling path for delegated approval (#2854 item 3, DR-108).
 *
 * The ONLY code that writes an approval record under `minspec-sdd[bot]`. It records an
 * approval of a spec, or an acceptance of an engineering decision record, only after an
 * independent AI review passed on that exact content, and it cites the review comment as
 * `verdictBy`. The record it writes is then judged again, by the same predicate, in
 * `scripts/approval-integrity.ts` (`checkApprovalActor`), so this path and the validator
 * cannot disagree about what a valid delegated record is.
 *
 * WHAT COUNTS AS AN INDEPENDENT AI REVIEW PASS. The content pull request (the one that
 * last changed the artifact, given as `--pr`) must:
 *
 *   1. be merged, and list the artifact among its changed files;
 *   2. carry, at its head commit, the same canonical content (`specHash`) as the artifact
 *      being approved, so the review was of these bytes and not an earlier draft;
 *   3. have an `ai-review` check-run on that head commit, from the reviewer App, with
 *      conclusion `success` (the verdict check, which mirrors the verdict: see the NOTE
 *      at the top of `.github/workflows/ai-review.yml`);
 *   4. have, as its LATEST AI review comment from the reviewer App, an `ai-review:pass`
 *      comment, posted inside a completed run of `.github/workflows/ai-review.yml` on
 *      that head commit. The App token is available to agent sessions, so a comment's
 *      login alone does not prove CI posted it; a run is something an agent cannot
 *      create for a pull_request event, so the time window ties the comment to CI.
 *
 * And the recording session must not be the authoring one: the current branch must
 * differ from the content pull request's head branch.
 *
 * Every missing witness DENIES: no pull request, no files, no head content, no check-run,
 * no comment, no run, no delegation file, unknown repeat-fix share.
 *
 * Network: `gh api` (GitHub). This is dev-time tooling in `scripts/`, not shipped
 * (DR-086 §5); MinSpec itself still makes no network call (constitution invariant 1).
 *
 *   npx tsx scripts/lib/delegated-approval.ts --artifact <repo-relative path> --pr <N> \
 *     [--repo-root <dir>] [--repo owner/name] [--base origin/main] [--write]
 *
 * Without `--write` it prints the decision and the record it would write. With `--write`
 * it also writes the sidecar and moves the artifact's lifecycle (a spec advances to
 * its derived status (usually `planning`, DR-069); a DR flips to `accepted` and the register index is regenerated), the
 * same writes the founder's *Approve Spec* / *Accept ADR* make. Committing and opening the
 * approval pull request stay with the caller. Exit 0 = approved (or would be), 1 = denied.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';

import { specHash } from '../../packages/shared/src/canonical';
import { BOT_ACTOR, parseDelegations, type DelegatedAct, type Tier } from './autonomy';
import {
  actForPath,
  checkApprovalActor,
  frontmatterField,
  type DelegationWitnesses,
} from './approval-actor';
import { readRepeatFixShare, utcToday } from './repeat-fix-share';
import { openClarifyDetail, clarifyPhaseDetail } from './clarify-open';
import { readContentPullRequest } from './content-pr';
import { readSpecFile, parseSpec, advanceSpecToImplementing } from '../../packages/minspec/src/lib/spec';
import { deriveStatus, phasesForApproval } from '../../packages/minspec/src/lib/lifecycle';
import { bodyStatusToken } from '../../packages/minspec/src/lib/status-parity';
import { isTerminalSpecStatus } from '../../packages/minspec/src/lib/spec-vocabulary';
import { loadConfig } from '../../packages/minspec/src/lib/config';
import { validateSpec } from '../../packages/minspec/src/lib/spec-validator';
import { epicRefSet } from '../../packages/minspec/src/lib/epic-manager';
import { readShardIdFiles } from '../../packages/minspec/src/lib/spec-layout';
import { assertOwnershipDeclaredForAdvance } from '../../packages/minspec/src/lib/ownership-advance-guard';
import { setAdrStatus, regenerateDrIndex } from '../../packages/minspec/src/lib/adr-manager';
import { scopeIndexToDr } from '../../packages/minspec/src/lib/dr-index-scope';

/** Where the AI review panel's run lives. A comment outside one of its runs is not a verdict. */
export const AI_REVIEW_WORKFLOW_PATH = '.github/workflows/ai-review.yml';
/** The verdict check-run's name (not the runner job's implicit check). */
export const AI_REVIEW_CHECK_NAME = 'ai-review';
/**
 * WHO may write a verdict that counts (#4078). Not a constant here: the ONE rule lives in
 * `.github/scripts/ai-review-guard.js` (`resolveReviewerFromEnv`, over
 * `resolveReviewerAllowlist`), the same function the gating workflows call, fed the same
 * two inputs with the same default:
 *
 *   - `AI_REVIEW_APP` unset (or `builder`): the shipped single-App default, the builder
 *     App `minspec-sdd[bot]` (or whatever `AI_REVIEW_BOT_LOGINS` names).
 *   - `AI_REVIEW_APP=review`: only the logins in `AI_REVIEW_BOT_LOGINS` (the review-only
 *     App, `aiclarity-minspec-review[bot]` in this repository); the builder App on that
 *     list is refused.
 *   - anything else, or review mode with an empty or builder-naming list: a fault, and
 *     every judgement below DENIES (fails closed), never falls back to the builder.
 *
 * In a workflow those inputs are the repository variables. This path runs in agent
 * sessions, whose App token cannot read Actions variables (403, checked 2026-11-26), so it
 * reads them from its environment. A session whose environment still says `builder` after
 * the repository moved to review mode is caught by the foreign-verdict tripwire in
 * `judgeHeadReviewPass`: the review App's own `ai-review` check-run on the head is then
 * from an App it does not trust, and it denies rather than believing the builder.
 */
export interface ReviewerResolution {
  readonly mode: string;
  /** Lower-cased logins (`name[bot]`) that may write a verdict; empty authorizes nobody. */
  readonly allowlist: readonly string[];
  /** Non-empty = the identity could not be resolved; every judgement denies with it. */
  readonly fault: string;
}

interface GuardReviewerApi {
  readonly SHIPPED_REVIEWER_LOGIN: string;
  resolveReviewerFromEnv(env: Readonly<Record<string, string | undefined>>): ReviewerResolution;
  isAuthorizedReviewer(login: string | undefined, allowlist: readonly string[]): boolean;
}

// The guard is plain CommonJS with no type declarations; `createRequire` loads the same
// file under `npx tsx` (CJS) and vitest (ESM), as machinery-paths.test.ts does.
const guard = createRequire(__filename)('../../.github/scripts/ai-review-guard.js') as GuardReviewerApi;

/** The reviewer identity for an environment (default: this process's). */
export function resolveReviewer(env: Readonly<Record<string, string | undefined>> = process.env): ReviewerResolution {
  return guard.resolveReviewerFromEnv(env);
}

/**
 * THIS repository's reviewer configuration, for the drain's CLI entrypoints only (#4175).
 *
 * The repository runs the review-only App: its `AI_REVIEW_APP` variable is `review` and
 * `aiclarity-minspec-review[bot]` writes every `ai-review` check-run and verdict comment
 * (#4078). A drain or agent session cannot read Actions variables (its App token gets a
 * 403), so a session whose environment names neither variable fell back to the shipped
 * builder default, and the foreign-verdict tripwire in `judgeHeadReviewPass` then held
 * every delegated spec merge with `reviewer-identity-mismatch`.
 *
 * These are identities, not credentials: an App login names who may write a verdict and
 * grants nothing. Review mode trusts ONLY the review App; the builder App and every other
 * login stay refused. Rejected alternative: trusting the builder AND the review App
 * together, because the builder token is held by agent sessions, so a builder-written
 * check-run would then pass where review mode refuses it.
 *
 * If the repository's variables ever move, a session still carrying these values meets a
 * verdict from an App it does not trust and denies (fail closed, the same visible
 * message), never trusts a guessed App. An environment that sets either variable wins
 * outright, so an operator can always override.
 */
export const REPOSITORY_REVIEWER_ENV: Readonly<{ AI_REVIEW_APP: string; AI_REVIEW_BOT_LOGINS: string }> = Object.freeze({
  AI_REVIEW_APP: 'review',
  AI_REVIEW_BOT_LOGINS: 'aiclarity-minspec-review[bot]',
});

const reviewerVarSet = (v: string | undefined): boolean => typeof v === 'string' && v.trim() !== '';

/**
 * The environment the drain's delegated-approval judgement should read: `env` unchanged
 * when it sets either reviewer variable, else `env` with {@link REPOSITORY_REVIEWER_ENV}
 * filled in. Pure; never mixes an operator value with a repository default.
 */
export function withRepositoryReviewer(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  if (reviewerVarSet(env.AI_REVIEW_APP) || reviewerVarSet(env.AI_REVIEW_BOT_LOGINS)) return { ...env };
  return { ...env, ...REPOSITORY_REVIEWER_ENV };
}

/**
 * Fill {@link REPOSITORY_REVIEWER_ENV} into `env` (default: this process's) in place, when
 * it sets neither reviewer variable. Called by the CLI entrypoints the drain spawns
 * (`delegated-approval.ts`, `delegated-merge.ts`), and nowhere else: the pure judges keep
 * reading their environment exactly as the gating workflows do (reviewer-identity-parity).
 */
export function applyRepositoryReviewer(env: NodeJS.ProcessEnv = process.env): void {
  if (reviewerVarSet(env.AI_REVIEW_APP) || reviewerVarSet(env.AI_REVIEW_BOT_LOGINS)) return;
  env.AI_REVIEW_APP = REPOSITORY_REVIEWER_ENV.AI_REVIEW_APP;
  env.AI_REVIEW_BOT_LOGINS = REPOSITORY_REVIEWER_ENV.AI_REVIEW_BOT_LOGINS;
}

/**
 * The SHIPPED DEFAULT reviewer (AI_REVIEW_APP unset), taken from the guard so there is no
 * second literal. Used for messages and test fixtures; the judgement below never reads it.
 */
export const REVIEWER_LOGIN: string = guard.SHIPPED_REVIEWER_LOGIN;
export const REVIEWER_APP_SLUG: string = REVIEWER_LOGIN.replace(/\[bot\]$/, '');

/** The Actions runner's own app: posts the implicit per-job check, never a verdict. */
const ACTIONS_APP_SLUG = 'github-actions';

const REVIEW_HEADING = /^## 🤖 AI review — `ai-review:([a-z-]+)`/;

export interface PullFacts {
  readonly number: number;
  readonly merged: boolean;
  readonly headSha: string;
  readonly headRef: string;
  readonly authorLogin: string;
  readonly files: readonly string[];
}

export interface CommentFacts {
  readonly id: number;
  readonly url: string;
  readonly login: string;
  readonly body: string;
  readonly createdAt: string;
}

export interface CheckRunFacts {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly appSlug: string | undefined;
  readonly headSha: string;
  readonly completedAt: string | null;
}

export interface WorkflowRunFacts {
  readonly path: string;
  readonly event: string;
  readonly status: string;
  readonly headSha: string;
  readonly runStartedAt: string;
  readonly updatedAt: string;
}

export interface ReviewEvidence {
  readonly pull: PullFacts;
  /** The artifact's bytes at the pull request's head commit, or null when absent there. */
  readonly artifactAtHead: string | null;
  readonly comments: readonly CommentFacts[];
  readonly checkRuns: readonly CheckRunFacts[];
  readonly workflowRuns: readonly WorkflowRunFacts[];
}

export interface PlanInput {
  readonly artifactPath: string;
  /** The artifact as it is on the base being approved, or null when absent. */
  readonly artifactContent: string | null;
  /** `undefined` = the evidence could not be gathered. */
  readonly review: ReviewEvidence | undefined;
  /** The branch the recording session is on. */
  readonly recorderRef: string;
  /** The specHash of an existing approval record for this artifact, if any. */
  readonly existingApprovalHash: string | undefined;
  readonly witnesses: DelegationWitnesses;
  /** ISO-8601, the approval time to record. */
  readonly now: string;
}

/** The sidecar this path writes. DR-012's record plus the amendment's fields. */
export interface DelegatedApprovalRecord {
  readonly specPath: string;
  readonly specHash: string;
  readonly approvedAt: string;
  readonly approvedBy: typeof BOT_ACTOR;
  readonly tier: Tier;
  readonly migrated: false;
  readonly baselineBlob: '';
  readonly actor: typeof BOT_ACTOR;
  readonly basis: string;
  readonly act: DelegatedAct;
  readonly author: string;
  readonly verdictBy: string;
}

export type PlanResult =
  | { readonly ok: true; readonly record: DelegatedApprovalRecord; readonly delegationId: string }
  | { readonly ok: false; readonly reason: string; readonly detail: string };

const TIERS: readonly Tier[] = ['T1', 'T2', 'T3', 'T4'];

/** `session:<branch>` for an agent-authored pull request, the login otherwise. */
export function authorIdentity(pull: Pick<PullFacts, 'authorLogin' | 'headRef'>): string {
  return /\[bot\]$/i.test(pull.authorLogin) ? `session:${pull.headRef}` : pull.authorLogin;
}

const ms = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : Number.NaN);

/**
 * Decide, and build the record. Pure: every fact arrives as input.
 *
 * The record is built first and then judged by `checkApprovalActor`, the validator's own
 * predicate, so the delegation decision is made in exactly one place.
 */
export function planDelegatedApproval(input: PlanInput): PlanResult {
  const no = (reason: string, detail: string): PlanResult => ({ ok: false, reason, detail });
  const { artifactPath, artifactContent, review, witnesses } = input;

  if (artifactContent === null) return no('artifact-missing', `${artifactPath} does not exist on the base`);
  if (review === undefined) return no('no-review-evidence', 'the review evidence could not be gathered');

  const hash = specHash(artifactContent);
  if (input.existingApprovalHash === hash) {
    return no('already-approved', `${artifactPath} already has an approval record for this content`);
  }

  const { pull } = review;
  if (!pull.merged) return no('pr-not-merged', `#${pull.number} is not merged, so its content is not what is being approved`);
  if (!pull.files.includes(artifactPath)) {
    return no('pr-does-not-touch-artifact', `#${pull.number} does not change ${artifactPath}, so its review did not judge it`);
  }
  if (review.artifactAtHead === null) {
    return no('reviewed-content-missing', `${artifactPath} is absent at #${pull.number}'s head ${pull.headSha}`);
  }
  if (specHash(review.artifactAtHead) !== hash) {
    return no(
      'reviewed-content-differs',
      `${artifactPath} at #${pull.number}'s head canonicalizes differently from the content being approved: the review was of other bytes`,
    );
  }

  // The recording session is not the authoring one.
  const recorder = input.recorderRef.trim();
  if (recorder === '') return no('recorder-unknown', 'the recording session\'s branch could not be read');
  if (recorder === pull.headRef) {
    return no('author-is-recorder', `the recording branch ${recorder} is the branch that wrote ${artifactPath}`);
  }

  const pass = judgeHeadReviewPass(review);
  if (!pass.ok) return no(pass.reason, pass.detail);
  const latest = { url: pass.url };

  const tier = frontmatterField(artifactContent, 'tier');
  if (tier === undefined || !TIERS.includes(tier as Tier)) {
    return no('tier-unknown', `${artifactPath} declares no tier T1..T4, and a tier is never invented`);
  }

  const delegations = witnesses.delegations ?? [];
  const act = actForPath(artifactPath);
  // No human reads this spec, so an open Clarify decision cannot be waved through (#3059).
  if (act === 'spec-approval') {
    const open = openClarifyDetail(artifactContent);
    if (open !== undefined) return no('clarify-open', open);
    const phase = clarifyPhaseDetail(artifactContent, tier);
    if (phase !== undefined) return no('clarify-pending', phase);
  }
  // The delegation to cite: the first that covers this repo and act. `checkApprovalActor`
  // re-judges it in full, so picking a non-covering one only produces a refusal.
  const cand = delegations.find(
    (d) => d.repo.toLowerCase() === (witnesses.repo ?? '').toLowerCase() && d.covers.includes(act),
  );
  if (cand === undefined) return no('no-delegation', `no delegation names ${String(witnesses.repo)} for ${act}`);

  const record: DelegatedApprovalRecord = {
    specPath: artifactPath,
    specHash: hash,
    approvedAt: input.now,
    approvedBy: BOT_ACTOR,
    tier: tier as Tier,
    migrated: false,
    baselineBlob: '',
    actor: BOT_ACTOR,
    basis: `delegation:${cand.id}`,
    act,
    author: authorIdentity(pull),
    verdictBy: latest.url,
  };

  const judged = checkApprovalActor(record as unknown as Record<string, unknown>, { path: artifactPath, content: artifactContent }, witnesses);
  if (judged.failures.length > 0 || judged.cls?.kind !== 'delegated') {
    const f = judged.failures[0];
    return no(f ? f.check : 'not-delegated', f ? f.detail : 'the record did not classify as delegated');
  }
  return { ok: true, record, delegationId: judged.cls.delegationId };
}

/**
 * Did an independent AI review pass on the pull request's CURRENT head commit? Items 3
 * and 4 of the header, and nothing else: the `ai-review` check-run from the reviewer App
 * on `pull.headSha` concluded `success`, and the LATEST AI review comment from the
 * reviewer App is an `ai-review:pass`, posted inside a completed `ai-review.yml` run on
 * that same head. Pure. Shared by the post-merge approval path (above) and the pre-merge
 * delegated arm (`delegated-merge.ts`, #2981), so the two cannot disagree on what a pass
 * on a head is.
 */
export function judgeHeadReviewPass(
  review: ReviewEvidence,
  reviewer: ReviewerResolution = resolveReviewer(),
): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly reason: string; readonly detail: string } {
  const deny = (reason: string, detail: string) => ({ ok: false as const, reason, detail });
  const { pull } = review;
  // Who may write the verdict: the guard's rule (header of REVIEWER_LOGIN). A fault or an
  // empty list authorizes nobody, so it denies, never trusts a guessed App.
  if (reviewer.fault !== '') return deny('reviewer-identity-unresolved', reviewer.fault);
  if (reviewer.allowlist.length === 0) {
    return deny('reviewer-identity-unresolved', 'the reviewer allowlist is empty, so no verdict can be verified');
  }
  const trusted = reviewer.allowlist.join(', ');
  const appTrusted = (slug: string | undefined): boolean =>
    slug !== undefined && slug !== '' && (guard.isAuthorizedReviewer(slug, reviewer.allowlist) || guard.isAuthorizedReviewer(`${slug}[bot]`, reviewer.allowlist));
  const onHead = review.checkRuns.filter((c) => c.name === AI_REVIEW_CHECK_NAME && c.headSha === pull.headSha);
  // Foreign-verdict tripwire. An `ai-review` check-run on this head from an App this
  // session does not trust means either a forged verdict or a session whose
  // AI_REVIEW_APP / AI_REVIEW_BOT_LOGINS lag the repository's (it cannot read the
  // repository variables). Either way the configured identity is not the one writing
  // verdicts here, so deny, never pick a side.
  const foreign = onHead.filter((c) => !appTrusted(c.appSlug) && c.appSlug !== ACTIONS_APP_SLUG);
  if (foreign.length > 0) {
    return deny(
      'reviewer-identity-mismatch',
      `${AI_REVIEW_CHECK_NAME} check-run(s) on ${pull.headSha} from ${[...new Set(foreign.map((c) => String(c.appSlug)))].join(', ')}, ` +
        `which this session does not trust (it trusts ${trusted}); set AI_REVIEW_APP and AI_REVIEW_BOT_LOGINS to the repository's values`,
    );
  }
  // The verdict check-run on the reviewed commit.
  const checks = onHead
    .filter((c) => appTrusted(c.appSlug))
    .sort((a, b) => (ms(b.completedAt) || 0) - (ms(a.completedAt) || 0));
  if (checks.length === 0) {
    return deny('no-ai-review-check', `no ${AI_REVIEW_CHECK_NAME} check-run from ${trusted} on ${pull.headSha}`);
  }
  if (checks[0].status !== 'completed' || checks[0].conclusion !== 'success') {
    return deny(
      'ai-review-check-not-success',
      `the latest ${AI_REVIEW_CHECK_NAME} check on ${pull.headSha} is ${checks[0].status}/${String(checks[0].conclusion)}`,
    );
  }

  // The latest AI review comment, and the CI run it was posted inside.
  const reviews = review.comments
    .filter((c) => guard.isAuthorizedReviewer(c.login, reviewer.allowlist) && REVIEW_HEADING.test(c.body) && !Number.isNaN(ms(c.createdAt)))
    .sort((a, b) => ms(b.createdAt) - ms(a.createdAt) || b.id - a.id);
  if (reviews.length === 0) return deny('no-ai-review-comment', `#${pull.number} has no AI review comment`);
  const latest = reviews[0];
  const label = latest.body.match(REVIEW_HEADING)?.[1];
  if (label !== 'pass') {
    return deny('latest-review-not-pass', `the latest AI review on #${pull.number} is ai-review:${String(label)}`);
  }
  const runs = review.workflowRuns.filter(
    (r) =>
      r.path === AI_REVIEW_WORKFLOW_PATH &&
      r.event === 'pull_request' &&
      r.status === 'completed' &&
      r.headSha === pull.headSha,
  );
  if (runs.length === 0) {
    return deny('no-ai-review-run', `no completed ${AI_REVIEW_WORKFLOW_PATH} run on ${pull.headSha}`);
  }
  const at = ms(latest.createdAt);
  if (!runs.some((r) => ms(r.runStartedAt) <= at && at <= ms(r.updatedAt))) {
    return deny(
      'comment-outside-ci-run',
      `the pass comment ${latest.url} was not posted during any ${AI_REVIEW_WORKFLOW_PATH} run on ${pull.headSha}`,
    );
  }
  return { ok: true, url: latest.url };
}

// ─── IO: gathering the evidence ─────────────────────────────────────────────

export type GhRunner = (args: readonly string[]) => string;

const defaultGh: GhRunner = (args) =>
  execFileSync('gh', ['api', ...args], { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });

function pages<T>(gh: GhRunner, route: string, pick: (page: unknown) => T[]): T[] {
  const out: T[] = [];
  for (let page = 1; page <= 50; page++) {
    const sep = route.includes('?') ? '&' : '?';
    const items = pick(JSON.parse(gh([`${route}${sep}per_page=100&page=${page}`])));
    out.push(...items);
    if (items.length < 100) return out;
  }
  throw new Error(`${route}: more than 50 pages, refusing to judge a partial list`);
}

type Json = Record<string, unknown>;
const s = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * Read every fact `planDelegatedApproval` needs from GitHub. Throws on any read
 * failure; the CLI turns a throw into a denial.
 */
export function gatherReviewEvidence(
  repo: string,
  prNumber: number,
  artifactPath: string,
  gh: GhRunner = defaultGh,
): ReviewEvidence {
  const pr = JSON.parse(gh([`repos/${repo}/pulls/${prNumber}`])) as Json;
  const head = (pr.head ?? {}) as Json;
  const headSha = s(head.sha);
  if (!/^[0-9a-f]{40}$/.test(headSha)) throw new Error(`#${prNumber}: no head sha`);

  const files = pages(gh, `repos/${repo}/pulls/${prNumber}/files`, (p) =>
    (p as Json[]).map((f) => s(f.filename)),
  );

  let artifactAtHead: string | null;
  try {
    artifactAtHead = gh([
      '-H',
      'Accept: application/vnd.github.raw',
      `repos/${repo}/contents/${artifactPath.split('/').map(encodeURIComponent).join('/')}?ref=${headSha}`,
    ]);
  } catch {
    artifactAtHead = null;
  }

  const comments = pages(gh, `repos/${repo}/issues/${prNumber}/comments`, (p) =>
    (p as Json[]).map((c) => ({
      id: Number(c.id),
      url: s(c.html_url),
      login: s((c.user as Json | null)?.login),
      body: s(c.body),
      createdAt: s(c.created_at),
    })),
  );

  const checkRuns = pages(gh, `repos/${repo}/commits/${headSha}/check-runs?check_name=${AI_REVIEW_CHECK_NAME}`, (p) =>
    (((p as Json).check_runs ?? []) as Json[]).map((c) => ({
      name: s(c.name),
      status: s(c.status),
      conclusion: typeof c.conclusion === 'string' ? c.conclusion : null,
      appSlug: s((c.app as Json | null)?.slug) || undefined,
      headSha: s(c.head_sha),
      completedAt: typeof c.completed_at === 'string' ? c.completed_at : null,
    })),
  );

  const workflowRuns = pages(gh, `repos/${repo}/actions/runs?head_sha=${headSha}&event=pull_request`, (p) =>
    (((p as Json).workflow_runs ?? []) as Json[]).map((r) => ({
      path: s(r.path),
      event: s(r.event),
      status: s(r.status),
      headSha: s(r.head_sha),
      runStartedAt: s(r.run_started_at),
      updatedAt: s(r.updated_at),
    })),
  );

  return {
    pull: {
      number: prNumber,
      merged: pr.merged === true,
      headSha,
      headRef: s(head.ref),
      authorLogin: s((pr.user as Json | null)?.login),
      files,
    },
    artifactAtHead,
    comments,
    checkRuns,
    workflowRuns,
  };
}

// ─── the CLI ────────────────────────────────────────────────────────────────

const git = (root: string, args: readonly string[]): string =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });

const gitShow = (root: string, ref: string, rel: string): string | null => {
  try {
    return git(root, ['show', `${ref}:${rel}`]);
  } catch {
    return null;
  }
};

export interface CliArgs {
  readonly artifact: string;
  readonly pr: number;
  readonly repoRoot: string;
  readonly repo?: string;
  readonly base: string;
  readonly write: boolean;
}

/** Strict argv parse. Any unknown flag or missing value is a usage error, never a guess. */
export function parseCliArgs(argv: readonly string[], cwd: string): CliArgs | string {
  const v: Record<string, string> = {};
  let write = false;
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--write') {
      write = true;
      continue;
    }
    if (!['--artifact', '--pr', '--repo-root', '--repo', '--base'].includes(k)) return `unknown argument: ${k}`;
    const val = argv[i + 1];
    if (val === undefined || val.startsWith('--')) return `${k} needs a value`;
    v[k.slice(2)] = val;
    i++;
  }
  const artifact = (v.artifact ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (artifact === '' || artifact.split('/').includes('..') || path.isAbsolute(artifact)) {
    return '--artifact must be a repo-relative path';
  }
  if (!/^\d+$/.test(v.pr ?? '')) return '--pr must be a pull request number';
  return {
    artifact,
    pr: Number(v.pr),
    repoRoot: path.resolve(v['repo-root'] ?? cwd),
    repo: v.repo,
    base: v.base ?? 'origin/main',
    write,
  };
}

function main(): number {
  const parsed = parseCliArgs(process.argv.slice(2), process.cwd());
  if (typeof parsed === 'string') {
    console.log(JSON.stringify({ ok: false, reason: 'cli-usage', detail: parsed }));
    return 1;
  }
  const { artifact, pr, repoRoot, base } = parsed;

  let repo = parsed.repo;
  if (repo === undefined) {
    const m = git(repoRoot, ['remote', 'get-url', 'origin']).trim().match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/);
    repo = m ? m[1] : undefined;
  }
  if (repo === undefined) {
    console.log(JSON.stringify({ ok: false, reason: 'witness-missing', detail: 'repository unknown; pass --repo' }));
    return 1;
  }

  let review: ReviewEvidence | undefined;
  try {
    review = gatherReviewEvidence(repo, pr, artifact);
  } catch (err) {
    console.error(`evidence could not be gathered: ${String(err).split('\n')[0]}`);
    review = undefined;
  }

  const delegationsText = gitShow(repoRoot, base, '.minspec/delegations.json');
  const existing = gitShow(repoRoot, base, `.minspec/approvals/${artifact}.json`);
  let existingApprovalHash: string | undefined;
  try {
    existingApprovalHash = existing === null ? undefined : (JSON.parse(existing) as { specHash?: string }).specHash;
  } catch {
    existingApprovalHash = undefined;
  }

  const witnesses: DelegationWitnesses = {
    repo,
    delegations: delegationsText === null ? undefined : parseDelegations(delegationsText),
    decisionStatus: (id) => {
      if (!/^DR-\d+$/.test(id)) return undefined;
      const t = gitShow(repoRoot, base, `docs/decisions/${id}.md`);
      return t === null ? undefined : frontmatterField(t, 'status');
    },
    repeatFixShare: readRepeatFixShare(repoRoot, base).share,
    today: utcToday(),
    contentPullRequest: (rel) => readContentPullRequest(repoRoot, base, rel),
  };

  let recorderRef = '';
  try {
    recorderRef = git(repoRoot, ['branch', '--show-current']).trim();
  } catch {
    recorderRef = '';
  }

  const plan = planDelegatedApproval({
    artifactPath: artifact,
    artifactContent: gitShow(repoRoot, base, artifact),
    review,
    recorderRef,
    existingApprovalHash,
    witnesses,
    now: new Date().toISOString(),
  });
  const deny = (reason: string, detail: string): number => {
    console.log(JSON.stringify({ ok: false, reason, detail }));
    return 1;
  };
  if (!plan.ok) {
    console.log(JSON.stringify(plan));
    return 1;
  }

  // The working tree must hold the base's bytes for the artifact, or the record would
  // describe content other than what gets committed.
  const abs = path.join(repoRoot, artifact);
  const onDisk = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf-8') : null;
  if (onDisk === null || specHash(onDisk) !== plan.record.specHash) {
    return deny('working-tree-differs', `${artifact} in the working tree differs from ${base}`);
  }
  // Everything the founder's Approve Spec refuses, this refuses too - plus the Clarify-phase
  // witness, which the founder path lacks on purpose (no human reads a delegated approval).
  if (plan.record.act === 'spec-approval') {
    const unready = specNotApprovable(repoRoot, abs);
    if (unready !== undefined) return deny('spec-not-approvable', unready);
  }
  console.log(JSON.stringify(plan));
  if (!parsed.write) return 0;

  const changed = writeLifecycleHashNeutral(repoRoot, abs, plan.record.act);
  if (changed !== undefined) return deny('lifecycle-changed-hash', changed);
  const sidecar = path.join(repoRoot, '.minspec', 'approvals', `${artifact}.json`);
  if (!fs.existsSync(path.join(repoRoot, '.minspec'))) {
    console.error('no .minspec/ at the repo root: this repo has not opted in');
    return 1;
  }
  fs.mkdirSync(path.dirname(sidecar), { recursive: true });
  fs.writeFileSync(sidecar, JSON.stringify(plan.record, null, 2) + '\n', 'utf-8');
  return 0;
}

/**
 * The refusals the founder's *Approve Spec* command makes before any write
 * (`packages/minspec/src/commands/approve.ts`): a terminal spec, an incomplete spec
 * (`validateSpec` errors), or one the phase advance would put into violation. Returns
 * the reason, or undefined when the spec may be approved.
 *
 * `content`, when given, is judged instead of the bytes at `abs`: the caller pre-checks
 * the base's bytes before any worktree exists (`abs` still locates the spec's directory,
 * config and sibling shards under `repoRoot`). One predicate for both, so they cannot drift.
 *
 * Beyond the founder's refusals it also applies the Clarify-phase witness (`clarifyPhaseDetail`),
 * which `validateSpec` has no rule for: no human reads a delegated approval. The tier is the raw
 * frontmatter value (as in `planDelegatedApproval`), never `parseSpec`'s defaulted one.
 */
export function specNotApprovable(repoRoot: string, abs: string, content?: string): string | undefined {
  const parsed = content === undefined ? readSpecFile(abs) : parseSpec(content);
  const status = parsed.frontmatter.status;
  if (isTerminalSpecStatus(status)) return `the spec is ${String(status)}, past the approval gate`;
  const clarify = clarifyPhaseDetail(parsed.raw, frontmatterField(parsed.raw, 'tier'));
  if (clarify !== undefined) return clarify;
  // The approval hash covers the body, and the lifecycle write rewrites a body status word
  // (setBodyStatusToken) to the derived status. A delegated approval must leave the body untouched (DR-081 s5:
  // the exemption covers the record, never the approvable), so refuse up front.
  const text = content ?? fs.readFileSync(abs, 'utf-8');
  const body = bodyStatusToken(text, 'spec');
  // The word the approval stamps is the approval-aware derived status (DR-069): usually
  // `planning` for a pre-implement spec, `implementing` once implement has started - the
  // same derivation advanceSpecToImplementing uses (spec.ts), so pre-check and write agree.
  const target = deriveStatus(phasesForApproval(parsed.frontmatter.phases), 'approved', undefined);
  // The writer stamps the CAPITALIZED word (setBodyStatusToken), so compare the raw word,
  // case-sensitively: a lowercase `planning` line is still rewritten to `Planning`.
  const written = target.charAt(0).toUpperCase() + target.slice(1);
  const rawWord = body === null ? '' : (text.split('\n')[body.line - 1].match(/^\*\*Status:\*\*[ \t]*([A-Za-z]+)/)?.[1] ?? '');
  if (body !== null && rawWord !== written) {
    return (
      `the body status line (line ${body.line}, "${body.token}") would be rewritten to "${target}" by the approval, ` +
      `which changes the spec's hash; open a content pull request that removes that line, then retry`
    );
  }
  const result = validateSpec(parsed, loadConfig(repoRoot), {
    knownEpicRefs: epicRefSet(repoRoot),
    siblingShardFiles: readShardIdFiles(path.dirname(abs)),
    pathExists: (rel) => fs.existsSync(path.join(repoRoot, rel)),
  });
  if (!result.complete) {
    const errors = result.violations.filter((v) => v.severity === 'error').map((v) => v.message);
    return `the spec is not complete: ${errors.join('; ')}`;
  }
  try {
    assertOwnershipDeclaredForAdvance(abs, parsed);
  } catch (err) {
    return `the phase advance would violate: ${err instanceof Error ? err.message : String(err)}`;
  }
  return undefined;
}

/**
 * `writeLifecycle`, then re-hash: if the write changed the artifact's canonical hash the
 * recorded approval would be stale on arrival, so restore the original bytes and return the
 * reason (undefined when the hash held). Only ever adds a refusal.
 *
 * Spec approvals only: a DR acceptance inherently rewrites the body `## Status` token
 * (proposed -> accepted), which the hash retains, so it cannot be hash-neutral.
 */
export function writeLifecycleHashNeutral(repoRoot: string, abs: string, act: DelegatedAct): string | undefined {
  if (act !== 'spec-approval') {
    writeLifecycle(repoRoot, abs, act);
    return undefined;
  }
  const before = fs.readFileSync(abs);
  const hashBefore = specHash(before.toString('utf-8'));
  try {
    writeLifecycle(repoRoot, abs, act);
  } catch (err) {
    fs.writeFileSync(abs, before);
    throw err;
  }
  if (specHash(fs.readFileSync(abs, 'utf-8')) === hashBefore) return undefined;
  fs.writeFileSync(abs, before);
  return `the lifecycle write changed the hash of ${path.relative(repoRoot, abs)}; restored, nothing recorded`;
}

/** The lifecycle half of the act, using the same writers the founder's commands use. */
function writeLifecycle(repoRoot: string, abs: string, act: DelegatedAct): void {
  if (act === 'engineering-dr-acceptance') {
    setAdrStatus(abs, 'accepted');
    regenerateDrIndex(repoRoot);
    // #581: the regen rebuilds every row from the working tree; keep only this DR's so an
    // unrelated DR's uncommitted status change cannot ride into the approval commit.
    scopeIndexToDr(repoRoot, path.join(path.dirname(abs), 'INDEX.md'), path.basename(abs, '.md'));
  } else {
    advanceSpecToImplementing(abs);
  }
}

if (/(^|[\\/])delegated-approval\.ts$/.test(process.argv[1] ?? '')) {
  let code = 1;
  try {
    // Before any judgement reads the reviewer (#4175).
    applyRepositoryReviewer();
    code = main();
  } catch (err) {
    console.log(JSON.stringify({ ok: false, reason: 'errored', detail: String(err).split('\n')[0] }));
    code = 1;
  }
  process.exit(code);
}
