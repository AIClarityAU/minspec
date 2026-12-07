#!/usr/bin/env -S npx tsx
/**
 * alta-self-merge.ts — merge a pull request that carries only the founder's own Alt-A
 * (founder decision in36, 2026-10-21; DR-111), as `minspec-sdd[bot]`, with no second
 * keystroke: the approval itself is the keystroke DR-070 §4 requires.
 *
 * The judgement is `judgeApprovalOnly` (`scripts/lib/alta-approval-only.ts`). This file
 * does the impure work around it:
 *   1. reads the PR, its commits and the default branch from the GitHub API;
 *   2. fetches the base tip and `refs/pull/<n>/head` into the local object store (data
 *      only: nothing from the PR is ever executed);
 *   3. runs the judge;
 *   4. with `--merge`, and only on `eligible`: re-reads the base tip, requires every
 *      required status check of the default branch's ruleset to be green on the judged
 *      head, then squash-merges through the merge API with `sha=<judged head>`, so a
 *      push after the judgement makes GitHub refuse the merge rather than land it;
 *   5. posts one audit comment naming the records and the head SHA.
 *
 * Fails closed. An API or git failure yields `needs-founder` with `error: true` and a
 * non-zero exit, so the workflow run goes red and the failure is visible (constitution
 * invariant 2). A decline is a normal outcome and exits 0; the founder merges as before.
 *
 * Usage (the workflow supplies a minted App installation token as GH_TOKEN):
 *   npx tsx scripts/alta-self-merge.ts --repo OWNER/NAME --pr 2998 [--merge]
 *   npx tsx scripts/alta-self-merge.ts --repo OWNER/NAME --head-sha <sha> [--merge]
 *   npx tsx scripts/alta-self-merge.ts --repo OWNER/NAME --queue [--merge]
 *
 * The delegated-approval lane (SPEC-296, DR-119; issue #3379). A pull request authored by
 * `minspec-sdd[bot]` (type `Bot`) is never judged by the founder's approval-only judge: it
 * belongs to the lane, whose pure judge is `scripts/lib/delegated-approval-lane.ts`. When
 * this file runs as a command (the workflow's entry point), every run also takes one step
 * of the lane's queue: it merges the oldest up-to-date delegated-approval pull request that
 * is green and passes every condition, else updates the oldest behind one, and stops at its
 * first actionable candidate. `--queue` runs only that step. Without `--merge` nothing is
 * written: each write is reported as `would-merge` / `would-update` / `would-close`.
 * `main()` called with no fifth argument never runs the lane (design E1), so every
 * existing caller keeps today's exact behaviour.
 *
 * Founder identity: ALTA_FOUNDER_LOGINS and ALTA_FOUNDER_EMAILS (comma separated).
 * Unset means nothing is eligible.
 *
 * STDOUT carries one JSON line per PR judged; diagnostics go to STDERR.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  APPROVALS_PREFIX,
  judgeApprovalOnly,
  parseList,
  type GateConfig,
  type GitBytes,
  type PrCommit,
  type PrFacts,
  type Verdict,
} from './lib/alta-approval-only';
import { parseDelegations } from './lib/autonomy';
import { gatherReviewEvidence, specNotApprovable } from './lib/delegated-approval';
import {
  LANE_BOT_LOGIN,
  LANE_BOT_TYPE,
  LANE_GUARDS,
  LANE_REPO,
  LANE_TRAILER,
  NEVER_LANE_REPO_NAME,
  SCREEN_GUARDS,
  classifyUpdateResponse,
  countUndoneLaneApprovals,
  judgeChecks,
  judgeLane,
  laneMergeArgs,
  laneReviewer,
  readBlob,
  readLaneRecordState,
  recordShapeProblem,
  verifySquash,
  type ApiCheckRun,
  type ApiStatus,
  type ChecksFacts,
  type ContentReview,
  type LaneInput,
  type LanePr,
} from './lib/delegated-approval-lane';
import { readRepeatFixShare } from './lib/repeat-fix-share';

export type Gh = (args: readonly string[]) => string;

export type Outcome =
  | { readonly pr: number; readonly decision: 'merged'; readonly headSha: string; readonly records: readonly string[] }
  | { readonly pr: number; readonly decision: 'eligible'; readonly headSha: string; readonly records: readonly string[] }
  | { readonly pr: number; readonly decision: 'waiting'; readonly reason: string }
  | { readonly pr: number; readonly decision: 'needs-founder'; readonly reason: string; readonly error: boolean }
  /** A bot-authored pull request: handed to the lane's queue step (SPEC-296 FR-7). */
  | { readonly pr: number; readonly decision: 'to-lane'; readonly reason: string; readonly error: boolean };

export interface RunDeps {
  readonly gh: Gh;
  readonly git: GitBytes;
  readonly cfg: GateConfig;
  readonly merge: boolean;
  readonly token: string | undefined;
  /**
   * The lane's run-level state (SPEC-296 FR-2). Absent when this invocation does not run the
   * lane (`main` with no fifth argument): a bot-typed pull request is then an error outcome,
   * which no existing caller produces.
   */
  readonly lane?: LaneState;
}

const defaultGh: Gh = (args) =>
  execFileSync('gh', args as string[], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });

export const defaultGit =
  (cwd: string): GitBytes =>
  (args) =>
    execFileSync('git', args as string[], { cwd, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });

const ghJson = (gh: Gh, args: readonly string[]): unknown => JSON.parse(gh(['api', ...args]));

function str(v: unknown, what: string): string {
  if (typeof v !== 'string') throw new Error(`${what} is not a string`);
  return v;
}

function obj(v: unknown, what: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${what} is not an object`);
  return v as Record<string, unknown>;
}

/** Flatten `gh api --paginate --slurp` output (an array of pages). */
function pages(v: unknown, what: string, key?: string): unknown[] {
  if (!Array.isArray(v)) throw new Error(`${what}: paginated response is not an array of pages`);
  const out: unknown[] = [];
  for (const page of v) {
    const items = key ? obj(page, what)[key] : page;
    if (!Array.isArray(items)) throw new Error(`${what}: page is not an array`);
    out.push(...items);
  }
  return out;
}

/**
 * Read everything the judge needs about one PR from the API. Throws on any unexpected shape.
 *
 * `authorType` is `user.type` when the API gave a string and `undefined` otherwise (SPEC-296
 * FR-3; an absent type never reads as `Bot`). `headRef` likewise, for messages and the
 * pinned branch delete only, never as evidence. `defaultBranch`, when the caller already
 * read it this run, saves the repository read; the call order is otherwise unchanged.
 */
export function readPrFacts(
  gh: Gh,
  repo: string,
  pr: number,
  defaultBranch?: string,
): PrFacts & { readonly title: string; readonly authorType: string | undefined; readonly headRef: string | undefined } {
  const p = obj(ghJson(gh, [`repos/${repo}/pulls/${pr}`]), 'pull');
  const r = defaultBranch === undefined ? obj(ghJson(gh, [`repos/${repo}`]), 'repo') : { default_branch: defaultBranch };
  const base = obj(p.base, 'pull.base');
  const head = obj(p.head, 'pull.head');
  const headRepo = head.repo == null ? null : str(obj(head.repo, 'pull.head.repo').full_name, 'head repo name');
  const labels = Array.isArray(p.labels) ? p.labels.map((l) => str(obj(l, 'label').name, 'label name')) : null;
  if (!labels) throw new Error('pull.labels is not an array');
  if (typeof p.commits !== 'number') throw new Error('pull.commits is not a number');
  const commits: PrCommit[] = pages(
    ghJson(gh, ['--paginate', '--slurp', `repos/${repo}/pulls/${pr}/commits?per_page=100`]),
    'commits',
  ).map((c) => {
    const o = obj(c, 'commit');
    const parents = o.parents;
    if (!Array.isArray(parents)) throw new Error('commit.parents is not an array');
    const author = o.author == null ? null : obj(o.author, 'commit.author').login;
    return {
      sha: str(o.sha, 'commit.sha'),
      parentCount: parents.length,
      authorLogin: typeof author === 'string' ? author : null,
    };
  });
  const user = obj(p.user, 'pull.user');
  return {
    number: pr,
    title: str(p.title, 'pull.title'),
    authorType: typeof user.type === 'string' ? user.type : undefined,
    headRef: typeof head.ref === 'string' ? head.ref : undefined,
    state: str(p.state, 'pull.state'),
    draft: p.draft === true,
    merged: p.merged === true,
    baseRef: str(base.ref, 'pull.base.ref'),
    defaultBranch: str(r.default_branch, 'repo.default_branch'),
    baseRepo: str(obj(base.repo, 'pull.base.repo').full_name, 'base repo name'),
    headRepo,
    authorLogin: str(obj(p.user, 'pull.user').login, 'pull.user.login'),
    headSha: str(head.sha, 'pull.head.sha'),
    labels,
    commitCount: p.commits,
    commits,
  };
}

export interface RequiredCheck {
  readonly context: string;
  readonly integrationId?: number;
}

/** The required status checks the ruleset applies to `branch`. Empty or unreadable throws. */
export function readRequiredChecks(gh: Gh, repo: string, branch: string): RequiredCheck[] {
  const rules = ghJson(gh, [`repos/${repo}/rules/branches/${branch}`]);
  if (!Array.isArray(rules)) throw new Error('branch rules are not an array');
  const out: RequiredCheck[] = [];
  for (const rule of rules) {
    const o = obj(rule, 'rule');
    if (o.type !== 'required_status_checks') continue;
    const checks = obj(o.parameters, 'rule.parameters').required_status_checks;
    if (!Array.isArray(checks)) throw new Error('required_status_checks is not an array');
    for (const c of checks) {
      const co = obj(c, 'required check');
      out.push({
        context: str(co.context, 'required check context'),
        ...(typeof co.integration_id === 'number' ? { integrationId: co.integration_id } : {}),
      });
    }
  }
  if (out.length === 0) throw new Error('no required status checks found; cannot prove the PR is green');
  return out;
}

/**
 * The required checks NOT green on `sha`. A check-run counts when completed with
 * `success` (from the required App when the ruleset names one, newest run wins). A commit
 * status counts when its latest state is `success` and, for a check the ruleset scopes to
 * an App, it was posted by that App's bot account.
 */
export function failingRequiredChecks(gh: Gh, repo: string, sha: string, required: readonly RequiredCheck[]): string[] {
  const runs = pages(
    ghJson(gh, ['--paginate', '--slurp', `repos/${repo}/commits/${sha}/check-runs?per_page=100`]),
    'check-runs',
    'check_runs',
  ).map((x) => obj(x, 'check-run'));
  const statuses = pages(
    ghJson(gh, ['--paginate', '--slurp', `repos/${repo}/commits/${sha}/statuses?per_page=100`]),
    'statuses',
  ).map((x) => obj(x, 'status'));
  const failing: string[] = [];
  for (const req of required) {
    const matching = runs
      .filter((r) => r.name === req.context)
      .filter((r) => req.integrationId === undefined || (r.app != null && obj(r.app, 'check-run.app').id === req.integrationId))
      .sort((a, b) => Number(b.id) - Number(a.id));
    const newestRun = matching[0];
    const runOk = newestRun !== undefined && newestRun.status === 'completed' && newestRun.conclusion === 'success';
    // GitHub documents the statuses listing as newest-first, so the first entry for a
    // context is its current state. A check the ruleset scopes to an App (`ready-to-merge`
    // is a commit status scoped to GitHub Actions) counts only when that status was posted
    // by the App's own bot account. The statuses API names the creator but not the App,
    // so the App's slug is read from a check-run of that App on the same commit; with no
    // such check-run the producer cannot be proven and the status does not count.
    const newestStatus = statuses.find((s) => s.context === req.context);
    let producerOk = req.integrationId === undefined;
    if (!producerOk && newestStatus !== undefined) {
      const slugs = new Set(
        runs
          .map((r) => (r.app == null ? undefined : obj(r.app, 'check-run.app')))
          .filter((a): a is Record<string, unknown> => a !== undefined && a.id === req.integrationId)
          .map((a) => a.slug),
      );
      const creator = newestStatus.creator == null ? undefined : obj(newestStatus.creator, 'status.creator');
      producerOk =
        slugs.size === 1 &&
        creator !== undefined &&
        creator.type === 'Bot' &&
        typeof [...slugs][0] === 'string' &&
        creator.login === `${String([...slugs][0])}[bot]`;
    }
    const statusOk = newestStatus !== undefined && newestStatus.state === 'success' && producerOk;
    if (!runOk && !statusOk) failing.push(req.context);
  }
  return failing;
}

/** Judge one PR and, with `merge`, merge it. Never throws. */
export function runOne(repo: string, pr: number, deps: RunDeps): Outcome {
  let facts: ReturnType<typeof readPrFacts>;
  let baseSha: string;
  try {
    facts = readPrFacts(deps.gh, repo, pr);
    // SPEC-296 FR-7: the bot's own pull requests belong to the delegated-approval lane, keyed
    // on the API's author type (#3212), never on the branch name. Every other pull request
    // takes the founder's path below, unchanged.
    if (facts.authorType === LANE_BOT_TYPE && facts.authorLogin === LANE_BOT_LOGIN) return toLane(pr, deps.lane);
    if (!/^[A-Za-z0-9._/-]+$/.test(facts.defaultBranch) || facts.defaultBranch.startsWith('-')) {
      throw new Error('default branch name has an unexpected shape');
    }
    deps.git([
      'fetch',
      '--no-tags',
      '--quiet',
      'origin',
      `+refs/heads/${facts.defaultBranch}:refs/alta/base`,
      `+refs/pull/${pr}/head:refs/alta/head/${pr}`,
    ]);
    baseSha = deps.git(['rev-parse', '--verify', 'refs/alta/base^{commit}']).toString('utf-8').trim();
  } catch (e) {
    return { pr, decision: 'needs-founder', reason: `error: ${(e as Error).message}`, error: true };
  }

  const verdict: Verdict = judgeApprovalOnly(facts, baseSha, deps.cfg, deps.git);
  if (verdict.decision !== 'eligible') {
    // The judge turns its own failures into an `error:` verdict; surface those as errors.
    return { pr, decision: 'needs-founder', reason: verdict.reason, error: verdict.reason.startsWith('error:') };
  }
  if (!deps.merge) return { pr, decision: 'eligible', headSha: verdict.headSha, records: verdict.records };

  try {
    if (!deps.token) throw new Error('GH_TOKEN is empty; refusing to write under an ambient identity');
    const required = readRequiredChecks(deps.gh, repo, facts.defaultBranch);
    const failing = failingRequiredChecks(deps.gh, repo, verdict.headSha, required);
    if (failing.length > 0) return { pr, decision: 'waiting', reason: `required checks not green: ${failing.join(', ')}` };
    const tip = obj(ghJson(deps.gh, [`repos/${repo}/git/ref/heads/${facts.defaultBranch}`]), 'ref');
    // The merge API pins the head, not the base. This re-read narrows the window, and the
    // ruleset's strict up-to-date requirement closes it (DR-111 Cost).
    if (str(obj(tip.object, 'ref.object').sha, 'ref.object.sha') !== verdict.baseSha) {
      return { pr, decision: 'waiting', reason: 'base branch moved since the judgement' };
    }
    deps.gh([
      'api',
      '-X',
      'PUT',
      `repos/${repo}/pulls/${pr}/merge`,
      '-f',
      `sha=${verdict.headSha}`,
      '-f',
      'merge_method=squash',
      '-f',
      `commit_title=${facts.title} (#${pr})`,
    ]);
  } catch (e) {
    return { pr, decision: 'needs-founder', reason: `error: ${(e as Error).message}`, error: true };
  }

  try {
    const body = [
      '## Merged as an approval-only pull request',
      '',
      `This pull request carried only the founder's own approval, so \`minspec-sdd[bot]\` merged it with no second keystroke (founder decision in36, 2026-10-21; check: \`scripts/alta-self-merge.ts\`).`,
      '',
      `- Head merged: \`${verdict.headSha}\` (bound with \`sha=\`, so no later push could land)`,
      `- Base judged against: \`${verdict.baseSha}\``,
      `- Approval records: ${verdict.records.map((r) => `\`${r}\``).join(', ')}`,
    ].join('\n');
    deps.gh(['api', '-X', 'POST', `repos/${repo}/issues/${pr}/comments`, '-f', `body=${body}`]);
  } catch (e) {
    process.stderr.write(`alta-self-merge: PR #${pr} merged, but the audit comment failed: ${(e as Error).message}\n`);
    return { pr, decision: 'needs-founder', reason: 'merged; audit comment failed', error: true };
  }
  return { pr, decision: 'merged', headSha: verdict.headSha, records: verdict.records };
}

/** Open PRs whose current head is `sha`. */
export function prsForHead(gh: Gh, repo: string, sha: string): number[] {
  const list = ghJson(gh, [`repos/${repo}/commits/${sha}/pulls`]);
  if (!Array.isArray(list)) throw new Error('commit pulls listing is not an array');
  return list
    .map((x) => obj(x, 'pull'))
    .filter((p) => p.state === 'open' && obj(p.head, 'pull.head').sha === sha)
    .map((p) => {
      if (typeof p.number !== 'number') throw new Error('pull.number is not a number');
      return p.number;
    });
}

export interface Args {
  repo: string;
  prs: number[];
  headSha?: string;
  merge: boolean;
  /** `--queue`: run only the lane's queue step (SPEC-296 FR-16). Present only when given. */
  queue?: true;
}

export function parseArgs(argv: readonly string[]): Args {
  let repo = '';
  const prs: number[] = [];
  let headSha: string | undefined;
  let merge = false;
  let queue = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--repo') repo = argv[++i] ?? '';
    else if (a === '--pr') {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`--pr needs a positive integer`);
      prs.push(n);
    } else if (a === '--head-sha') headSha = argv[++i];
    else if (a === '--merge') merge = true;
    else if (a === '--queue') queue = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) throw new Error('--repo OWNER/NAME is required');
  if (headSha !== undefined && !/^[0-9a-f]{40}$/.test(headSha)) throw new Error('--head-sha needs a 40-hex SHA');
  if (queue && (prs.length > 0 || headSha !== undefined)) throw new Error('--queue runs only the lane; it takes no --pr or --head-sha');
  if (!queue && prs.length === 0 && headSha === undefined) throw new Error('--pr or --head-sha is required');
  return queue ? { repo, prs, headSha, merge, queue: true } : { repo, prs, headSha, merge };
}

/**
 * How `main` runs. `lane: false` (the default, and every existing caller) is exactly the
 * founder's approval-only path as it was before SPEC-296. The command-line entry passes
 * `lane: true` (design E1). The other fields are test seams; production leaves them unset.
 */
export interface MainOpts {
  readonly lane: boolean;
  readonly now?: () => Date;
  /** The repeat-fix share on the base (default: `readRepeatFixShare` over this checkout). */
  readonly readShare?: LaneDeps['readShare'];
  /** The approvability predicate (default: `specNotApprovable`), run on a tree at the judged base. */
  readonly specNotApprovableAt?: LaneDeps['specNotApprovableAt'];
  /** `update-branch` refusal allowlist (default: the shipped, empty list). */
  readonly updateAllowlist?: readonly string[];
}

const emit = (line: unknown): void => {
  process.stdout.write(`${JSON.stringify(line)}\n`);
};

export function main(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  gh: Gh = defaultGh,
  git: GitBytes = defaultGit(process.cwd()),
  opts: MainOpts = { lane: false },
): number {
  let args: Args;
  try {
    args = parseArgs(argv);
    if (args.queue && !opts.lane) throw new Error('--queue needs the lane, which this invocation does not run');
  } catch (e) {
    process.stderr.write(`alta-self-merge: ${(e as Error).message}\n`);
    return 2;
  }
  const cfg: GateConfig = {
    founderLogins: parseList(env.ALTA_FOUNDER_LOGINS),
    founderEmails: parseList(env.ALTA_FOUNDER_EMAILS),
  };
  let prs = args.prs;
  if (args.headSha !== undefined) {
    try {
      prs = [...prs, ...prsForHead(gh, args.repo, args.headSha)];
    } catch (e) {
      process.stdout.write(`${JSON.stringify({ headSha: args.headSha, decision: 'needs-founder', reason: `error: ${(e as Error).message}`, error: true })}\n`);
      return 1;
    }
  }
  let failed = false;

  // SPEC-296 FR-2: the lane's run-level facts, read once, before any pull request is judged.
  let laneDeps: LaneDeps | undefined;
  let lane: LaneState | undefined;
  if (opts.lane) {
    laneDeps = {
      gh,
      git,
      merge: args.merge,
      token: env.GH_TOKEN,
      now: opts.now ?? (() => new Date()),
      readShare:
        opts.readShare ??
        ((baseSha, today) => {
          const m = readRepeatFixShare(process.cwd(), baseSha, today, (a) => git(a).toString('utf-8'));
          return { share: m.share, reason: m.reason };
        }),
      specNotApprovableAt: opts.specNotApprovableAt ?? specNotApprovable,
      reviewer: laneReviewer(env),
      updateAllowlist: opts.updateAllowlist,
    };
    lane = readLaneRunContext(args.repo, laneDeps);
    emit(laneStateLine(lane));
    if (lane.lane === 'tripped' || lane.lane === 'error') failed = true;
  }

  for (const pr of [...new Set(prs)]) {
    const outcome = runOne(args.repo, pr, { gh, git, cfg, merge: args.merge, token: env.GH_TOKEN, ...(opts.lane ? { lane } : {}) });
    emit(outcome);
    if ((outcome.decision === 'needs-founder' || outcome.decision === 'to-lane') && outcome.error) failed = true;
  }

  if (laneDeps !== undefined && lane !== undefined && lane.lane === 'on') {
    for (const o of runLaneQueue(args.repo, lane, laneDeps)) {
      emit(o);
      if (o.error) failed = true;
    }
  }
  return failed ? 1 : 0;
}

// ─── the delegated-approval lane: the impure half (SPEC-296 section 2, DR-119) ───────────
//
// The pure judge is `scripts/lib/delegated-approval-lane.ts`. Everything here reads (the API,
// git objects) or writes (merge, update, comment, close, delete). FAILS CLOSED: any read the
// lane decides on that fails is an `error` outcome, the run goes red, and nothing is written
// after it (constitution invariant 2; SPEC-296 AC-7). A decline is green.

/** The lane's run-level state (FR-2, FR-13). */
export type LaneState =
  | { readonly lane: 'on'; readonly baseSha: string; readonly defaultBranch: string; readonly repeatFixShare: number }
  | { readonly lane: 'off' | 'tripped' | 'error'; readonly reason: string };

export interface LaneDeps {
  readonly gh: Gh;
  readonly git: GitBytes;
  /** `false` is the rehearsal: every write becomes a `would-*` outcome (FR-16). */
  readonly merge: boolean;
  readonly token: string | undefined;
  readonly now: () => Date;
  readonly readShare: (baseSha: string, today: string) => { readonly share: number | undefined; readonly reason?: string };
  readonly specNotApprovableAt: (repoRoot: string, abs: string, content: string) => string | undefined;
  readonly reviewer: LaneInput['reviewer'];
  readonly updateAllowlist?: readonly string[];
}

/** One line of the lane's output. `error: true` turns the run red. */
export interface LaneOutcome {
  readonly lane: true;
  readonly decision:
    | 'idle'
    | 'merged'
    | 'already-merged'
    | 'would-merge'
    | 'waiting'
    | 'in-flight'
    | 'skipped'
    | 'updated'
    | 'updated-elsewhere'
    | 'would-update'
    | 'closed'
    | 'would-close'
    | 'error';
  readonly pr?: number;
  readonly headSha?: string;
  readonly baseSha?: string;
  readonly reason?: string;
  readonly squashSha?: string;
  readonly recordPath?: string;
  readonly error: boolean;
}

const SHA40 = /^[0-9a-f]{40}$/;
const REFUSING_LIST_LABELS = ['ai-review:changes', 'ai-review:blocked', 'needs-human-review'];
const MAX_LIST_PAGES = 10;
const safeRefName = (r: string): boolean => /^[A-Za-z0-9._/-]+$/.test(r) && !r.startsWith('-') && !r.includes('..');

function toLane(pr: number, lane: LaneState | undefined): Outcome {
  if (lane === undefined) {
    return { pr, decision: 'needs-founder', reason: 'error: a minspec-sdd[bot] pull request, but the lane is not enabled in this invocation', error: true };
  }
  if (lane.lane === 'on') return { pr, decision: 'to-lane', reason: 'a delegated-approval candidate: judged by the lane queue step, oldest first', error: false };
  // The run-level line already carries the red for `tripped`/`error`; this line names it.
  return { pr, decision: 'to-lane', reason: `the lane is ${lane.lane}: ${lane.reason}`, error: false };
}

export function laneStateLine(s: LaneState): Record<string, unknown> {
  return s.lane === 'on'
    ? { lane: 'on', baseSha: s.baseSha, repeatFixShare: s.repeatFixShare }
    : { lane: s.lane, reason: s.reason, error: s.lane === 'tripped' || s.lane === 'error' };
}

/** `gh api` over every page of `route` (manual paging, so each page is one counted call). */
function pagesOf(gh: Gh, route: string, what: string, key?: string): unknown[] {
  const out: unknown[] = [];
  const sep = route.includes('?') ? '&' : '?';
  for (let page = 1; page <= MAX_LIST_PAGES; page++) {
    const body = ghJson(gh, [`${route}${sep}per_page=100&page=${page}`]);
    const items = key === undefined ? body : obj(body, what)[key];
    if (!Array.isArray(items)) throw new Error(`${what}: page ${page} is not an array`);
    out.push(...items);
    if (items.length < 100) return out;
  }
  throw new Error(`${what}: more than ${MAX_LIST_PAGES} pages; refusing to judge a partial list`);
}

const gitStr = (git: GitBytes, args: readonly string[]): string => git(args).toString('utf-8');

function revParse(git: GitBytes, ref: string): string {
  const sha = gitStr(git, ['rev-parse', '--verify', `${ref}^{commit}`]).trim();
  if (!SHA40.test(sha)) throw new Error(`${ref} did not resolve to a commit`);
  return sha;
}

/** The merge base of two commits; throws when git cannot name one. */
function mergeBaseOf(git: GitBytes, a: string, b: string): string {
  const mb = gitStr(git, ['merge-base', a, b]).trim();
  if (!SHA40.test(mb)) throw new Error(`no merge base for ${a} and ${b}`);
  return mb;
}

/**
 * FR-2 and FR-13, read from the base tip's objects (never the checkout). Never throws: an
 * unreadable fact is `error`. `defaultBranch` given = re-read after the lane's own merge.
 */
export function readLaneRunContext(repo: string, d: LaneDeps, defaultBranch?: string): LaneState {
  const name = repo.split('/').pop() ?? '';
  if (name.toLowerCase() === NEVER_LANE_REPO_NAME) return { lane: 'off', reason: `${repo} is never delegated; its approvals stay the founder's` };
  if (repo !== LANE_REPO) return { lane: 'off', reason: `the lane runs only in ${LANE_REPO}, not ${repo}` };
  try {
    const branch = defaultBranch ?? str(obj(ghJson(d.gh, [`repos/${repo}`]), 'repo').default_branch, 'repo.default_branch');
    if (!safeRefName(branch)) throw new Error('default branch name has an unexpected shape');
    d.git(['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/${branch}:refs/lane/base`]);
    const baseSha = revParse(d.git, 'refs/lane/base');

    const record = readLaneRecordState(d.git, baseSha);
    if (record.lane !== 'on') return record;

    const now = d.now();
    const today = now.toISOString().slice(0, 10);
    const share = d.readShare(baseSha, today);
    if (share.share === undefined || !Number.isFinite(share.share)) {
      return { lane: 'tripped', reason: `repeat-fix share unknown, so the ratio tripwire cannot be checked: ${String(share.reason)}` };
    }
    const text = readBlob(d.git, baseSha, '.minspec/delegations.json');
    const delegations = text === null ? undefined : parseDelegations(text);
    if (delegations === undefined) return { lane: 'error', reason: '.minspec/delegations.json is missing or unreadable on the base' };
    const covering = delegations.filter((x) => x.repo.toLowerCase() === repo.toLowerCase() && x.covers.includes('spec-approval'));
    if (covering.length === 0) return { lane: 'tripped', reason: `no delegation on the base covers spec-approval in ${repo}, so the ratio tripwire has no threshold` };
    const max = Math.min(...covering.map((x) => x.tripwire.max));
    if (share.share > max) return { lane: 'tripped', reason: `repeat-fix share ${share.share} exceeds the delegation's ${max}` };

    const undone = countUndoneLaneApprovals(d.git, baseSha, now);
    if (!undone.ok) return { lane: 'error', reason: `tripwire: ${undone.reason}` };
    if (undone.tripped) {
      return { lane: 'tripped', reason: `${undone.count} lane-merged approvals were undone in the last 30 days: ${undone.undone.map((u) => `${u.specId} (${u.by.slice(0, 12)})`).join(', ')}` };
    }
    return { lane: 'on', baseSha, defaultBranch: branch, repeatFixShare: share.share };
  } catch (e) {
    return { lane: 'error', reason: `error: ${(e as Error).message}` };
  }
}

/** One open pull request that passed the list screen (FR-8 step 1). */
interface Listed {
  readonly number: number;
  readonly headSha: string;
  readonly title: string;
}

/** FR-8 step 1: open pull requests, oldest first, dropped by the list's own fields only. */
function listLaneCandidates(gh: Gh, repo: string, defaultBranch: string): Listed[] {
  const items = pagesOf(gh, `repos/${repo}/pulls?state=open&sort=created&direction=asc`, 'pulls');
  const out: Listed[] = [];
  const seen = new Set<number>();
  for (const it of items) {
    const p = obj(it, 'pull');
    if (typeof p.number !== 'number' || !Number.isInteger(p.number)) throw new Error('pull.number is not an integer');
    const user = obj(p.user, 'pull.user');
    const base = obj(p.base, 'pull.base');
    const head = obj(p.head, 'pull.head');
    const labels = Array.isArray(p.labels) ? p.labels.map((l) => str(obj(l, 'label').name, 'label name').toLowerCase()) : null;
    if (!labels) throw new Error('pull.labels is not an array');
    if (user.type !== LANE_BOT_TYPE || user.login !== LANE_BOT_LOGIN) continue;
    if (p.draft === true) continue;
    if (base.ref !== defaultBranch || head.repo == null || obj(head.repo, 'pull.head.repo').full_name !== repo) continue;
    if (!labels.includes('ai-review:pass') || labels.some((l) => l.startsWith('hold:') || REFUSING_LIST_LABELS.includes(l))) continue;
    const sha = str(head.sha, 'pull.head.sha');
    if (!SHA40.test(sha)) throw new Error(`#${p.number}: head sha is not 40-hex`);
    if (seen.has(p.number)) continue;
    seen.add(p.number);
    out.push({ number: p.number, headSha: sha, title: str(p.title, 'pull.title') });
  }
  return out;
}

/** A survivor of the object screen: an approval-shaped pull request (FR-8 step 3). */
interface Candidate extends Listed {
  readonly upToDate: boolean;
  readonly specPath: string;
}

type Screened = { readonly candidates: Candidate[]; readonly skipped: LaneOutcome[] };

const OBJECT_GUARD_IDS = new Set(['item-4', 'item-5', 'item-6']);

function listedPr(l: Listed, repo: string, defaultBranch: string): LanePr {
  return {
    number: l.number,
    title: l.title,
    state: 'open',
    draft: false,
    merged: false,
    baseRef: defaultBranch,
    defaultBranch,
    baseRepo: repo,
    headRepo: repo,
    authorLogin: LANE_BOT_LOGIN,
    authorType: LANE_BOT_TYPE,
    headSha: l.headSha,
    labels: [],
    commitCount: 0,
    commits: [],
  };
}

/**
 * FR-8 step 3, zero API calls: items 4, 5, 6 and the record-shape part of item 7, from the
 * objects. A pull request that changes no approval record is not a lane candidate at all and
 * is dropped silently; an approval-shaped one that fails is skipped by name. Throws on a git
 * failure (the caller turns it red).
 */
function objectScreen(listed: readonly Listed[], repo: string, state: Extract<LaneState, { lane: 'on' }>, d: LaneDeps): Screened {
  const candidates: Candidate[] = [];
  const skipped: LaneOutcome[] = [];
  const guards = LANE_GUARDS.filter((g) => OBJECT_GUARD_IDS.has(g.id));
  for (const l of listed) {
    const mb = mergeBaseOf(d.git, state.baseSha, l.headSha);
    const changed = gitStr(d.git, ['diff', '--name-only', '-z', '--no-renames', mb, l.headSha]).split('\0').filter(Boolean);
    if (!changed.some((p) => p.startsWith(APPROVALS_PREFIX))) continue; // not an approval pull request
    const input = objectInput(l, repo, state, d);
    const v = judgeLane(input, guards);
    if (v.decision === 'refused') {
      if (v.error) throw new Error(`#${l.number} ${v.guard}: ${v.reason}`);
      skipped.push({ lane: true, decision: 'skipped', pr: l.number, headSha: l.headSha, reason: `${v.guard}: ${v.reason}`, error: false });
      continue;
    }
    const spec = readBlob(d.git, state.baseSha, v.specPath);
    if (spec === null) throw new Error(`#${l.number}: ${v.specPath} vanished from the base`);
    const shape = recordShapeProblem(readBlob(d.git, l.headSha, v.recordPath) ?? '', v.specPath, spec);
    if (shape !== undefined) {
      skipped.push({ lane: true, decision: 'skipped', pr: l.number, headSha: l.headSha, reason: `item-7: ${shape}`, error: false });
      continue;
    }
    candidates.push({ ...l, upToDate: mb === state.baseSha, specPath: v.specPath });
  }
  return { candidates, skipped };
}

function objectInput(l: Listed, repo: string, state: Extract<LaneState, { lane: 'on' }>, d: LaneDeps): LaneInput {
  const unused = (): never => {
    throw new Error('the object screen reads no API fact');
  };
  return {
    repo,
    pr: listedPr(l, repo, state.defaultBranch),
    baseSha: state.baseSha,
    git: d.git,
    comments: [],
    repeatFixShare: state.repeatFixShare,
    today: d.now().toISOString().slice(0, 10),
    reviewer: d.reviewer,
    specNotApprovable: unused,
    contentReview: unused,
  };
}

/**
 * Trees materialised at a judged base, for `specNotApprovable` (design E3): one
 * `git worktree add --detach` per base sha, removed by {@link Trees.dispose}.
 */
class Trees {
  private readonly made = new Map<string, { readonly tmp: string; readonly dir: string }>();
  constructor(private readonly git: GitBytes) {}

  at(baseSha: string): string {
    const seen = this.made.get(baseSha);
    if (seen) return seen.dir;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-base-'));
    const dir = path.join(tmp, 'tree');
    this.made.set(baseSha, { tmp, dir });
    this.git(['worktree', 'add', '--detach', '--quiet', dir, baseSha]);
    return dir;
  }

  /** Removes every tree. Throws (after trying all) when any removal failed. */
  dispose(): void {
    const failures: string[] = [];
    for (const { tmp, dir } of this.made.values()) {
      try {
        this.git(['worktree', 'remove', '--force', dir]);
      } catch (e) {
        failures.push(`${dir}: ${(e as Error).message}`);
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    this.made.clear();
    if (failures.length > 0) throw new Error(`could not remove the base tree(s): ${failures.join('; ')}`);
  }
}

/** The full screen's inputs: the pull request, its comments, and the content review (API). */
function screenInput(c: Candidate, repo: string, state: Extract<LaneState, { lane: 'on' }>, d: LaneDeps, trees: Trees): LaneInput {
  const facts = readPrFacts(d.gh, repo, c.number, state.defaultBranch);
  if (facts.headSha !== c.headSha) throw new HeadMoved(c.number, c.headSha, facts.headSha);
  const comments = pagesOf(d.gh, `repos/${repo}/issues/${c.number}/comments`, 'comments').map((x) => ({
    body: str(obj(x, 'comment').body, 'comment.body'),
  }));
  return {
    repo,
    pr: facts,
    baseSha: state.baseSha,
    git: d.git,
    comments,
    repeatFixShare: state.repeatFixShare,
    today: d.now().toISOString().slice(0, 10),
    reviewer: d.reviewer,
    specNotApprovable: (baseSha, specPath, content) => {
      const dir = trees.at(baseSha);
      const at = gitStr(d.git, ['-C', dir, 'rev-parse', 'HEAD']).trim();
      if (at !== baseSha) throw new Error(`the materialised tree is at ${at}, not the judged base ${baseSha}`);
      return d.specNotApprovableAt(dir, path.join(dir, specPath), content);
    },
    contentReview: (n): ContentReview => {
      if (!Number.isInteger(n) || n <= 0) throw new Error(`content pull request number ${String(n)} is not a positive integer`);
      d.git(['fetch', '--no-tags', '--quiet', 'origin', `+refs/pull/${n}/head:refs/lane/content/${n}`]);
      const fetched = revParse(d.git, `refs/lane/content/${n}`);
      const evidence = gatherReviewEvidence(repo, n, c.specPath, (args) => d.gh(['api', ...args]));
      if (evidence.pull.headSha !== fetched) {
        throw new Error(`content pull request #${n}: the API head ${evidence.pull.headSha} is not the fetched head ${fetched}`);
      }
      return { merged: evidence.pull.merged, headSha: evidence.pull.headSha, evidence };
    },
  };
}

class HeadMoved extends Error {
  constructor(
    readonly pr: number,
    readonly listed: string,
    readonly now: string,
  ) {
    super(`#${pr}: the head moved from ${listed} to ${now} since it was listed`);
  }
}

/** Item 10's facts for `head` (FR-10): required checks, latest check-runs, statuses, the head's commit time. */
function readChecks(repo: string, defaultBranch: string, head: string, d: LaneDeps): ChecksFacts {
  const required = readRequiredChecks(d.gh, repo, defaultBranch);
  const checkRuns: ApiCheckRun[] = pagesOf(d.gh, `repos/${repo}/commits/${head}/check-runs?filter=latest`, 'check-runs', 'check_runs').map((x) => {
    const r = obj(x, 'check-run');
    if (typeof r.id !== 'number') throw new Error('check-run.id is not a number');
    const app = r.app == null ? null : obj(r.app, 'check-run.app');
    if (app !== null && typeof app.id !== 'number') throw new Error('check-run.app.id is not a number');
    if (r.conclusion !== null && typeof r.conclusion !== 'string') throw new Error('check-run.conclusion has an unexpected shape');
    return {
      id: r.id,
      name: str(r.name, 'check-run.name'),
      status: str(r.status, 'check-run.status'),
      conclusion: r.conclusion as string | null,
      app: app === null ? null : { id: app.id as number, slug: typeof app.slug === 'string' ? app.slug : '' },
    };
  });
  const statuses: ApiStatus[] = pagesOf(d.gh, `repos/${repo}/commits/${head}/statuses`, 'statuses').map((x) => {
    const s = obj(x, 'status');
    const creator = s.creator == null ? null : obj(s.creator, 'status.creator');
    return {
      context: str(s.context, 'status.context'),
      state: str(s.state, 'status.state'),
      creator: creator === null ? null : { login: String(creator.login), type: String(creator.type) },
    };
  });
  const headCommittedAt = gitStr(d.git, ['log', '-1', '--format=%cI', head]).trim();
  return { required, checkRuns, statuses, headCommittedAt, now: d.now().toISOString() };
}

/** The status and message of a `gh api` failure (`gh: <message> (HTTP <code>)`). */
function ghFailure(e: unknown): { status: number; message: string } {
  const err = e as { message?: unknown; stderr?: unknown };
  const text = [err.stderr, err.message].map((x) => (Buffer.isBuffer(x) ? x.toString('utf-8') : typeof x === 'string' ? x : '')).join('\n');
  const m = text.match(/\(HTTP (\d{3})\)/);
  return { status: m ? Number(m[1]) : Number.NaN, message: text.trim().split('\n')[0] ?? '' };
}

/**
 * The ONE gate every lane write goes through (FR-16): without `--merge` it writes nothing
 * and returns `undefined`; with it, it refuses an empty token rather than write under an
 * ambient identity, then calls `gh`.
 */
function laneWrite(d: LaneDeps, args: readonly string[]): string | undefined {
  if (!d.merge) return undefined;
  if (!d.token) throw new Error('GH_TOKEN is empty; refusing to write under an ambient identity');
  return d.gh(args);
}

/**
 * One step of the lane's queue (FR-8, FR-14). Stops at its first actionable candidate:
 * merges the oldest up-to-date green one (then updates the next on the new base), stops on
 * one in flight, else updates the oldest behind one. Never throws.
 */
export function runLaneQueue(repo: string, start: Extract<LaneState, { lane: 'on' }>, d: LaneDeps): LaneOutcome[] {
  const out: LaneOutcome[] = [];
  const trees = new Trees(d.git);
  const fail = (e: unknown, pr?: number): void => {
    out.push({ lane: true, decision: 'error', ...(pr === undefined ? {} : { pr }), reason: `error: ${(e as Error).message}`, error: true });
  };
  try {
    let state = start;
    const listed = listLaneCandidates(d.gh, repo, state.defaultBranch);
    if (listed.length > 0) {
      // FR-14: every survivor's head in ONE fetch, as data (never checked out or run).
      d.git(['fetch', '--no-tags', '--quiet', 'origin', ...listed.map((l) => `+refs/pull/${l.number}/head:refs/lane/head/${l.number}`)]);
    }
    const fetched: Listed[] = [];
    for (const l of listed) {
      const sha = revParse(d.git, `refs/lane/head/${l.number}`);
      if (sha !== l.headSha) {
        out.push({ lane: true, decision: 'skipped', pr: l.number, headSha: l.headSha, reason: `the head moved to ${sha} between the list and the fetch; the next run judges it`, error: false });
        continue;
      }
      fetched.push(l);
    }

    let screened = objectScreen(fetched, repo, state, d);
    out.push(...screened.skipped);

    // FR-8 step 2: up-to-date candidates, oldest first.
    let mergedOne = false;
    for (const c of screened.candidates.filter((x) => x.upToDate)) {
      const r = screenOne(c, repo, state, d, trees, out);
      if (r === 'stop') return out;
      if (r === 'skip') continue;
      const checks = judgeChecks(readChecks(repo, state.defaultBranch, c.headSha, d));
      if (checks.state === 'pending') {
        out.push({ lane: true, decision: 'in-flight', pr: c.number, headSha: c.headSha, reason: checks.reason, error: false });
        return out;
      }
      if (checks.state !== 'green') {
        out.push({ lane: true, decision: 'skipped', pr: c.number, headSha: c.headSha, reason: `item-10: checks ${checks.state}: ${checks.reason}`, error: false });
        continue;
      }
      const m = mergeOne(c, r.input, repo, state, d, out);
      if (m !== 'merged') return out;
      mergedOne = true;
      break;
    }

    if (mergedOne) {
      // The base moved under the lane's own merge: re-read the run context (FR-8 step 2).
      const next = readLaneRunContext(repo, d, state.defaultBranch);
      if (next.lane !== 'on') {
        out.push({ lane: true, decision: next.lane === 'off' ? 'idle' : 'error', reason: `after the merge the lane is ${next.lane}: ${next.reason}`, error: next.lane !== 'off' });
        return out;
      }
      state = next;
      const merged = new Set(out.filter((o) => o.decision === 'merged').map((o) => o.pr));
      screened = objectScreen(fetched.filter((l) => !merged.has(l.number)), repo, state, d);
    }

    // FR-8 step 3: update the oldest behind candidate that passes every screen guard.
    for (const c of screened.candidates.filter((x) => !x.upToDate)) {
      const r = screenOne(c, repo, state, d, trees, out);
      if (r === 'stop') return out;
      if (r === 'skip') continue;
      const u = updateOne(c, r.input, repo, state, d, out);
      if (u === 'next') continue;
      return out;
    }
    if (!out.some((o) => o.decision !== 'skipped')) {
      out.push({ lane: true, decision: 'idle', reason: 'no delegated-approval pull request to merge or update', error: false });
    }
    return out;
  } catch (e) {
    fail(e);
    return out;
  } finally {
    try {
      trees.dispose();
    } catch (e) {
      fail(e);
    }
  }
}

/** The full screen of one candidate (every `screen` guard, FR-3 to FR-6). */
function screenOne(
  c: Candidate,
  repo: string,
  state: Extract<LaneState, { lane: 'on' }>,
  d: LaneDeps,
  trees: Trees,
  out: LaneOutcome[],
): { readonly input: LaneInput } | 'skip' | 'stop' {
  let input: LaneInput;
  try {
    input = screenInput(c, repo, state, d, trees);
  } catch (e) {
    if (e instanceof HeadMoved) {
      out.push({ lane: true, decision: 'skipped', pr: c.number, headSha: c.headSha, reason: `${e.message}; the next run judges it`, error: false });
      return 'skip';
    }
    out.push({ lane: true, decision: 'error', pr: c.number, headSha: c.headSha, reason: `error: ${(e as Error).message}`, error: true });
    return 'stop';
  }
  const v = judgeLane(input, SCREEN_GUARDS);
  if (v.decision === 'refused') {
    if (v.error) {
      out.push({ lane: true, decision: 'error', pr: c.number, headSha: c.headSha, reason: `${v.guard}: ${v.reason}`, error: true });
      return 'stop';
    }
    out.push({ lane: true, decision: 'skipped', pr: c.number, headSha: c.headSha, reason: `${v.guard}: ${v.reason}`, error: false });
    return 'skip';
  }
  return { input };
}

/** FR-10, FR-11, FR-12 and R1: merge one screened, green, up-to-date candidate. */
function mergeOne(
  c: Candidate,
  screened: LaneInput,
  repo: string,
  state: Extract<LaneState, { lane: 'on' }>,
  d: LaneDeps,
  out: LaneOutcome[],
): 'merged' | 'stop' {
  const base = { pr: c.number, headSha: c.headSha, baseSha: state.baseSha };
  let recordPath: string;
  let verdictBy: string;
  try {
    // The merge guards (items 10 and 11) on facts read immediately before the call.
    const tip = obj(ghJson(d.gh, [`repos/${repo}/git/ref/heads/${state.defaultBranch}`]), 'ref');
    const rereadBaseSha = str(obj(tip.object, 'ref.object').sha, 'ref.object.sha');
    const checks = readChecks(repo, state.defaultBranch, c.headSha, d);
    const v = judgeLane({ ...screened, merge: { checks, rereadBaseSha } }, LANE_GUARDS.filter((g) => g.phase === 'merge'));
    if (v.decision === 'refused') {
      if (v.error) {
        out.push({ lane: true, decision: 'error', ...base, reason: `${v.guard}: ${v.reason}`, error: true });
        return 'stop';
      }
      out.push({ lane: true, decision: 'waiting', ...base, reason: `${v.guard}: ${v.reason}; the next run re-judges`, error: false });
      return 'stop';
    }
    recordPath = v.recordPath;
    verdictBy = v.verdictBy;
    const args = laneMergeArgs({ repo, pr: c.number, title: screened.pr.title, headSha: c.headSha, recordPath });
    if (!args.includes(`sha=${c.headSha}`)) throw new Error('the merge arguments do not pin the judged head');
    let response: string | undefined;
    try {
      response = laneWrite(d, args);
    } catch (e) {
      // R1: another run may have merged it. Green only on proof: merged, carrying this
      // lane's trailer for this head.
      const p = obj(ghJson(d.gh, [`repos/${repo}/pulls/${c.number}`]), 'pull');
      if (p.merged === true && typeof p.merge_commit_sha === 'string' && SHA40.test(p.merge_commit_sha)) {
        d.git(['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/${state.defaultBranch}:refs/lane/base`]);
        const msg = gitStr(d.git, ['log', '-1', '--format=%B', p.merge_commit_sha]);
        if (new RegExp(`^${LANE_TRAILER}: ${c.headSha}[ \\t]*$`, 'm').test(msg)) {
          out.push({ lane: true, decision: 'already-merged', ...base, squashSha: p.merge_commit_sha, reason: 'another run merged this head', error: false });
          return 'stop';
        }
      }
      throw e;
    }
    if (response === undefined) {
      out.push({ lane: true, decision: 'would-merge', ...base, recordPath, reason: 'rehearsal: no --merge', error: false });
      return 'stop';
    }
    const squashSha = str(obj(JSON.parse(response), 'merge response').sha, 'merge response sha');

    // FR-11: the squash landed exactly the two judged paths on the judged base.
    d.git(['fetch', '--no-tags', '--quiet', 'origin', `+refs/heads/${state.defaultBranch}:refs/lane/base`]);
    const sq = verifySquash(d.git, { squashSha, judgedBase: state.baseSha, paths: [recordPath, c.specPath] });
    if (!sq.ok) {
      // An unreadable squash is a failed read, not a proven mismatch: red, and nothing written
      // after the failure (AC-7). A proven mismatch is commented on the pull request (FR-11).
      if (/could not be read: |is not readable|named no squash sha/.test(sq.reason)) {
        out.push({ lane: true, decision: 'error', ...base, squashSha, reason: `error: merged, but ${sq.reason}`, error: true });
        return 'stop';
      }
      laneWrite(d, [
        'api', '-X', 'POST', `repos/${repo}/issues/${c.number}/comments`, '-f',
        `body=## Delegated-approval lane: the merge did not land what was judged\n\nJudged head \`${c.headSha}\` on base \`${state.baseSha}\`; squash \`${squashSha}\`. ${sq.reason}\n\nThe lane cannot undo a merge; this needs a human look (SPEC-296 FR-11).`,
      ]);
      out.push({ lane: true, decision: 'error', ...base, squashSha, reason: `error: ${sq.reason}`, error: true });
      return 'stop';
    }
    laneWrite(d, [
      'api', '-X', 'POST', `repos/${repo}/issues/${c.number}/comments`, '-f',
      `body=${[
        '## Merged by the delegated-approval lane',
        '',
        'This pull request carried one delegated spec approval and nothing else, so `minspec-sdd[bot]` merged it (DR-119; check: `scripts/alta-self-merge.ts`, judge: `scripts/lib/delegated-approval-lane.ts`).',
        '',
        `- Approval record: \`${recordPath}\``,
        `- Head merged: \`${c.headSha}\` (bound with \`sha=\`)`,
        `- Base judged against: \`${state.baseSha}\``,
        `- Squash: \`${squashSha}\``,
        `- Verdict: ${verdictBy}`,
        '- Merged by: `minspec-sdd[bot]`',
      ].join('\n')}`,
    ]);
    out.push({ lane: true, decision: 'merged', ...base, squashSha, recordPath, error: false });
    return 'merged';
  } catch (e) {
    out.push({ lane: true, decision: 'error', ...base, reason: `error: ${(e as Error).message}`, error: true });
    return 'stop';
  }
}

/** FR-9 and R1: update one screened, behind candidate. `next` = take the next candidate. */
function updateOne(
  c: Candidate,
  screened: LaneInput,
  repo: string,
  state: Extract<LaneState, { lane: 'on' }>,
  d: LaneDeps,
  out: LaneOutcome[],
): 'done' | 'next' {
  const base = { pr: c.number, headSha: c.headSha, baseSha: state.baseSha };
  try {
    let status: number;
    let message: string;
    try {
      const r = laneWrite(d, ['api', '-X', 'PUT', `repos/${repo}/pulls/${c.number}/update-branch`, '-f', `expected_head_sha=${c.headSha}`]);
      if (r === undefined) {
        out.push({ lane: true, decision: 'would-update', ...base, reason: 'rehearsal: no --merge', error: false });
        return 'done';
      }
      status = 202;
      message = r;
    } catch (e) {
      if ((e as Error).message.startsWith('GH_TOKEN is empty')) throw e;
      ({ status, message } = ghFailure(e));
    }
    const cls = classifyUpdateResponse({ status, message }, d.updateAllowlist);
    if (cls.kind === 'accepted') {
      out.push({ lane: true, decision: 'updated', ...base, reason: 'update-branch accepted; a later run sees the new head', error: false });
      return 'done';
    }
    if (cls.kind === 'conflict') {
      out.push({ lane: true, decision: 'skipped', ...base, reason: cls.reason, error: false });
      return 'next';
    }
    if (cls.kind === 'refused-permission') return closeRefused(c, screened, repo, d, cls.reason, base, out);
    // R1: another run may have updated it. Green only on proof: a new head containing the base.
    const p = obj(ghJson(d.gh, [`repos/${repo}/pulls/${c.number}`]), 'pull');
    const newHead = str(obj(p.head, 'pull.head').sha, 'pull.head.sha');
    if (newHead !== c.headSha && SHA40.test(newHead)) {
      d.git(['fetch', '--no-tags', '--quiet', 'origin', `+refs/pull/${c.number}/head:refs/lane/head/${c.number}`]);
      const fetchedNew = revParse(d.git, `refs/lane/head/${c.number}`);
      if (fetchedNew === newHead && mergeBaseOf(d.git, state.baseSha, newHead) === state.baseSha) {
        out.push({ lane: true, decision: 'updated-elsewhere', ...base, reason: `another run updated it to ${newHead}`, error: false });
        return 'done';
      }
    }
    out.push({ lane: true, decision: 'error', ...base, reason: `error: ${cls.reason}`, error: true });
    return 'done';
  } catch (e) {
    out.push({ lane: true, decision: 'error', ...base, reason: `error: ${(e as Error).message}`, error: true });
    return 'done';
  }
}

/** FR-9: a refusal on the allowlist. Comment, close, delete the branch only if it still points at the judged head. */
function closeRefused(
  c: Candidate,
  screened: LaneInput,
  repo: string,
  d: LaneDeps,
  reason: string,
  base: { pr: number; headSha: string; baseSha: string },
  out: LaneOutcome[],
): 'done' | 'next' {
  const ref = screened.pr.headRef;
  if (ref === undefined || !safeRefName(ref)) throw new Error(`#${c.number}: the head branch name is unreadable`);
  const commented = laneWrite(d, [
    'api', '-X', 'POST', `repos/${repo}/issues/${c.number}/comments`, '-f',
    `body=## Delegated-approval lane: update refused, closing\n\nGitHub refused to update this branch: ${reason}\n\nThe lane closes this pull request and deletes its branch so the approval can be re-recorded on a fresh one (SPEC-296 FR-9).`,
  ]);
  if (commented === undefined) {
    out.push({ lane: true, decision: 'would-close', ...base, reason, error: false });
    return 'done';
  }
  laneWrite(d, ['api', '-X', 'PATCH', `repos/${repo}/pulls/${c.number}`, '-f', 'state=closed']);
  const r = obj(ghJson(d.gh, [`repos/${repo}/git/ref/heads/${ref}`]), 'ref');
  const at = str(obj(r.object, 'ref.object').sha, 'ref.object.sha');
  if (at !== c.headSha || screened.pr.headRepo !== repo) {
    out.push({ lane: true, decision: 'error', ...base, reason: `error: closed, but the branch ${ref} now points at ${at}, not the judged head; nothing deleted`, error: true });
    return 'done';
  }
  laneWrite(d, ['api', '-X', 'DELETE', `repos/${repo}/git/refs/heads/${ref}`]);
  out.push({ lane: true, decision: 'closed', ...base, reason, error: false });
  return 'next';
}

const invokedDirectly = /alta-self-merge\.[cm]?[jt]s$/.test(process.argv[1] ?? '');
if (invokedDirectly) {
  // Design E1: only the command-line entry runs the lane.
  process.exitCode = main(process.argv.slice(2), process.env, defaultGh, defaultGit(process.cwd()), { lane: true });
}
