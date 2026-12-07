/**
 * Fixture world for the delegated-approval lane's SEAM tests (SPEC-296 tasks.md section 2):
 * a real throwaway git repository (the "remote" and the local object store at once), a stub
 * `gh` answering from the world's pull requests, and a `git` wrapper whose `fetch` resolves
 * refspecs against the world's remote refs. Every gh and git call is logged with one global
 * sequence number, so a test can fail the k-th call and assert nothing was written after it.
 * No test reads live GitHub.
 */
import { specHash } from '../../../shared/src/canonical';
import type { GitBytes } from '../../../../scripts/lib/alta-approval-only';
import type { Gh } from '../../../../scripts/alta-self-merge';
import { BOT, DELEGATIONS, REPO, REVIEW_SLUG, Repo, drText, record, specText, verdictUrl } from './lane-fixture';

export { BOT, REPO, REVIEW_SLUG };

export const FIXED_DATE = '2026-12-04T00:00:00Z';
export const FIXED_NOW = new Date('2026-12-04T00:10:00Z');
export const FOUNDER_EMAIL = 'github@harvest316.com';
export const FOUNDER_ENV = { ALTA_FOUNDER_LOGINS: 'harvest316', ALTA_FOUNDER_EMAILS: FOUNDER_EMAIL, GH_TOKEN: 'ghs_test' };
export const FOUNDER_PR = 7;
export const FOUNDER_SPEC = 'specs/minspec/SPEC-950-founder/requirements.md';
const FOUNDER_SIDECAR = `.minspec/approvals/${FOUNDER_SPEC}.json`;

/** A body `specNotApprovable` accepts for a T3 spec (it needs acceptance criteria). */
export const APPROVABLE_BODY = '## Acceptance criteria\n\n- [ ] AC-1: it works.\n';

export const specPathOf = (i: number): string => `specs/minspec/SPEC-${900 + i}-fixture/requirements.md`;
export const recordPathOf = (i: number): string => `.minspec/approvals/${specPathOf(i)}.json`;
export const contentPrOf = (i: number): number => 100 + i;

const finalText = (i: number): string => specText({ id: `SPEC-${900 + i}`, body: APPROVABLE_BODY });
const planningText = (i: number): string => specText({ id: `SPEC-${900 + i}`, status: 'planning', plan: 'in-progress', body: APPROVABLE_BODY });
const founderSpec = (status: string): string => `---\nid: SPEC-950\nstatus: ${status}\ntier: T3\n---\n\nBody.\n`;
const founderRecord = (content: string, approvedAt: string): string =>
  JSON.stringify({ specPath: FOUNDER_SPEC, specHash: specHash(content), approvedAt, approvedBy: FOUNDER_EMAIL, tier: 'T3', migrated: false, baselineBlob: '' }, null, 2) + '\n';

export interface Call {
  readonly seq: number;
  readonly kind: 'gh' | 'git';
  readonly args: readonly string[];
}

export interface PullSpec {
  readonly number: number;
  head: string;
  readonly title: string;
  readonly type: string | undefined;
  readonly login: string;
  readonly labels: string[];
  readonly draft: boolean;
  readonly headRef: string;
  readonly authorLogin: string;
  /** Issue comments on this pull request. */
  readonly comments: { body: string }[];
  /** Latest check-runs on its head (lane route). */
  checkRuns: unknown[];
  statuses: unknown[];
  /** Base the head was branched from (the commit listing's parent). */
  readonly parent: string;
}

export interface WorldOpts {
  /** Approval spec indices to create on main, each with its own content PR. */
  readonly specs?: readonly number[];
  readonly dr119?: string | null;
  /** Two lane merges undone inside the window (the FR-13 tripwire). */
  readonly undoneTwice?: boolean;
  /** Commit date for every commit (default {@link FIXED_DATE}). */
  readonly date?: string;
  readonly delegations?: string;
}

const GHA = { login: 'github-actions[bot]', type: 'Bot' };
const GREEN_RUN = { id: 1, name: 'test', status: 'completed', conclusion: 'success', app: { id: 15368, slug: 'github-actions' } };

/** The fixture world. Build once per suite; {@link LaneWorld.reset} between runs. */
export class LaneWorld {
  readonly repo = new Repo();
  readonly date: string;
  /** The main line before the approval heads (all heads branch from here unless stated). */
  readonly base0: string;
  /** Content PR number to its head sha. */
  readonly contentHeads = new Map<number, string>();
  /** Spec index to its approval head on {@link base0}. */
  readonly approvalHeads = new Map<number, string>();
  founderHead = '';
  founderBase = '';
  readonly calls: Call[] = [];
  readonly remote: Record<string, string> = {};
  pulls: PullSpec[] = [];
  /** Merge responses by PR number: the squash sha to return (and to move main to). */
  readonly squashFor = new Map<number, string>();
  failAt: number | undefined;
  /** Route-level overrides, consulted first; return undefined to fall through. */
  overrides: ((route: string, args: readonly string[]) => string | undefined)[] = [];
  private seq = 0;
  private initialRemote: Record<string, string> = {};

  constructor(opts: WorldOpts = {}) {
    this.date = opts.date ?? FIXED_DATE;
    const c = (parent: string | null, changes: Record<string, string | null>, msg: string): string => this.repo.commit(parent, changes, msg, { date: this.date });
    let tip = c(
      null,
      {
        '.minspec/delegations.json': opts.delegations ?? DELEGATIONS,
        'docs/decisions/DR-108.md': drText('DR-108', 'accepted'),
        'docs/decisions/DR-119.md': opts.dr119 === null ? '# DR-119\n\nNo frontmatter at all.\n' : drText('DR-119', opts.dr119 ?? 'accepted'),
        [FOUNDER_SPEC]: founderSpec('specifying'),
        [FOUNDER_SIDECAR]: founderRecord(founderSpec('specifying'), '2026-10-01T00:00:00.000Z'),
      },
      'seed',
    );
    tip = c(tip, { 'fix.txt': 'x\n' }, 'fix(#1): a seed fix');
    if (opts.undoneTwice) {
      for (const n of [60, 61]) {
        const sp = `specs/minspec/SPEC-${900 + n}-gone/requirements.md`;
        const content = specText({ id: `SPEC-${900 + n}` });
        tip = c(tip, { [sp]: content }, `docs: write SPEC-${900 + n} (#${300 + n})`);
        tip = c(
          tip,
          { [sp]: specText({ id: `SPEC-${900 + n}`, status: 'planning', plan: 'in-progress' }), [`.minspec/approvals/${sp}.json`]: record(content, {}, sp) },
          `Approve SPEC-${900 + n} (#${400 + n})\n\nDelegated-Approval-Lane: ${'a'.repeat(39)}${n % 10}`,
        );
        tip = c(tip, { [`.minspec/approvals/${sp}.json`]: null }, `chore: drop the SPEC-${900 + n} record (#${500 + n})`);
      }
    }
    for (const i of opts.specs ?? [0, 1, 2]) {
      const n = contentPrOf(i);
      const ch = c(tip, { [specPathOf(i)]: finalText(i) }, `write spec for #${n}`);
      this.contentHeads.set(n, ch);
      tip = c(tip, { [specPathOf(i)]: finalText(i) }, `docs: write SPEC-${900 + i} (#${n})`);
    }
    this.base0 = tip;
    for (const i of opts.specs ?? [0, 1, 2]) {
      this.approvalHeads.set(i, c(tip, { [specPathOf(i)]: planningText(i), [recordPathOf(i)]: record(finalText(i), { verdictBy: verdictUrl(contentPrOf(i)) }, specPathOf(i)) }, `approve SPEC-${900 + i}`));
    }
    this.founderBase = tip;
    this.founderHead = this.repo.commit(
      tip,
      { [FOUNDER_SPEC]: founderSpec('planning'), [FOUNDER_SIDECAR]: founderRecord(founderSpec('planning'), '2026-10-21T00:00:00.000Z') },
      'founder approval',
      { date: this.date },
    );
    this.setMain(tip);
    for (const [n, h] of this.contentHeads) this.remote[`refs/pull/${n}/head`] = h;
    this.remote[`refs/pull/${FOUNDER_PR}/head`] = this.founderHead;
  }

  /** A commit on top of `parent` (fixture date). */
  commit(parent: string, changes: Record<string, string | null>, msg: string): string {
    return this.repo.commit(parent, changes, msg, { date: this.date });
  }

  setMain(sha: string): void {
    this.remote['refs/heads/main'] = sha;
  }

  /** Move main forward with an unrelated commit, so heads on the old base are behind. */
  advanceMain(): string {
    const tip = this.commit(this.remote['refs/heads/main'], { 'unrelated.md': `${Math.random()}\n` }, 'docs: unrelated (#150)');
    this.setMain(tip);
    return tip;
  }

  /** An approval head for spec `i` branched from `parent` (e.g. an advanced main, so it is up to date). */
  approveOn(i: number, parent: string): string {
    return this.commit(parent, { [specPathOf(i)]: planningText(i), [recordPathOf(i)]: record(finalText(i), { verdictBy: verdictUrl(contentPrOf(i)) }, specPathOf(i)) }, `approve SPEC-${900 + i} again`);
  }

  /** The squash GitHub would make for approval `i` merged as PR `n` onto `onto`. */
  squash(i: number, n: number, onto: string, head: string, extra: Record<string, string | null> = {}, parent?: string): string {
    return this.commit(
      parent ?? onto,
      { [specPathOf(i)]: planningText(i), [recordPathOf(i)]: record(finalText(i), { verdictBy: verdictUrl(contentPrOf(i)) }, specPathOf(i)), ...extra },
      `Approve SPEC-${900 + i} (#${n})\n\nLands the record.\n\nDelegated-Approval-Lane: ${head}`,
    );
  }

  /** A delegated-approval pull request for spec `i`, number `n`, head `head` (default: the approval head on base0). */
  addLanePr(n: number, i: number, over: Partial<PullSpec> = {}): PullSpec {
    const head = over.head ?? (this.approvalHeads.get(i) as string);
    const p: PullSpec = {
      number: n,
      head,
      title: `chore(approve): SPEC-${900 + i} approved (delegated)`,
      type: 'Bot',
      login: BOT,
      labels: ['ai-review:pass'],
      draft: false,
      headRef: `dlg-approve/spec-${900 + i}`,
      authorLogin: BOT,
      comments: [],
      checkRuns: [GREEN_RUN],
      statuses: [],
      parent: this.base0,
      ...over,
    };
    this.pulls.push(p);
    this.remote[`refs/pull/${n}/head`] = head;
    return p;
  }

  /** The founder's approval-only pull request (#7), as alta-self-merge.test.ts builds it. */
  addFounderPr(): PullSpec {
    return this.addLanePr(FOUNDER_PR, 0, {
      head: this.founderHead,
      title: 'chore(approve): SPEC-950 approved',
      type: 'User',
      login: 'harvest316',
      authorLogin: 'harvest316',
      headRef: 'founder/approve',
      parent: this.founderBase,
    });
  }

  /** Remember the current remote refs; {@link reset} restores them and clears the call log. */
  snapshot(): void {
    this.initialRemote = { ...this.remote };
    for (const p of this.pulls) (p as { initialHead?: string }).initialHead = p.head;
  }

  reset(): void {
    for (const k of Object.keys(this.remote)) delete this.remote[k];
    Object.assign(this.remote, this.initialRemote);
    for (const p of this.pulls) p.head = (p as { initialHead?: string }).initialHead ?? p.head;
    this.calls.length = 0;
    this.seq = 0;
    this.failAt = undefined;
  }

  ghCalls(): string[][] {
    return this.calls.filter((c) => c.kind === 'gh').map((c) => [...c.args]);
  }

  writes(): Call[] {
    return this.calls.filter((c) => c.kind === 'gh' && c.args.includes('-X'));
  }

  private next(kind: 'gh' | 'git', args: readonly string[]): void {
    const seq = ++this.seq;
    this.calls.push({ seq, kind, args: [...args] });
    if (this.failAt === seq) throw new Error(`injected failure on call ${seq} (HTTP 502)`);
  }

  readonly git: GitBytes = (args) => {
    this.next('git', args);
    if (args[0] === 'fetch') {
      for (const spec of args.filter((a) => a.startsWith('+'))) {
        const [src, dst] = spec.slice(1).split(':');
        const sha = this.remote[src];
        if (sha === undefined) throw new Error(`fixture remote has no ${src}`);
        this.repo.run(['update-ref', dst, sha]);
      }
      return Buffer.from('');
    }
    return this.repo.git(args);
  };

  readonly gh: Gh = (args) => {
    this.next('gh', args);
    const route = args.find((a) => a.startsWith('repos/')) ?? '';
    for (const o of this.overrides) {
      const r = o(route, args);
      if (r !== undefined) return r;
    }
    return this.route(route, args);
  };

  private pull(n: number): PullSpec | undefined {
    return this.pulls.find((p) => p.number === n);
  }

  private pullJson(p: PullSpec): Record<string, unknown> {
    return {
      number: p.number,
      title: p.title,
      state: 'open',
      draft: p.draft,
      merged: false,
      commits: 1,
      user: p.type === undefined ? { login: p.login } : { login: p.login, type: p.type },
      base: { ref: 'main', repo: { full_name: REPO } },
      head: { sha: p.head, ref: p.headRef, repo: { full_name: REPO } },
      labels: p.labels.map((name) => ({ name })),
    };
  }

  private route(route: string, args: readonly string[]): string {
    const R = `repos/${REPO}`;
    const joined = args.join(' ');
    const slurp = args.includes('--slurp');
    if (route === R) return JSON.stringify({ default_branch: 'main' });
    let m: RegExpMatchArray | null;
    if ((m = route.match(/^repos\/[^/]+\/[^/]+\/pulls\?state=open&sort=created&direction=asc&per_page=100&page=(\d+)$/))) {
      return Number(m[1]) === 1 ? JSON.stringify(this.pulls.map((p) => this.pullJson(p))) : '[]';
    }
    if ((m = route.match(/^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/merge$/))) {
      const n = Number(m[1]);
      const sq = this.squashFor.get(n);
      if (sq === undefined) throw new Error(`fixture: no squash prepared for #${n}`);
      this.setMain(sq);
      return JSON.stringify({ sha: sq, merged: true, message: 'Pull Request successfully merged' });
    }
    if ((m = route.match(/^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/update-branch$/))) {
      return JSON.stringify({ message: 'Updating pull request branch.', url: `https://github.com/${REPO}/pull/${m[1]}` });
    }
    if ((m = route.match(/^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/commits/))) {
      const p = this.pull(Number(m[1]));
      if (!p) throw new Error(`fixture: no pull #${m[1]}`);
      return JSON.stringify([[{ sha: p.head, parents: [{ sha: p.parent }], author: { login: p.authorLogin } }]]);
    }
    if ((m = route.match(/^repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/files/))) {
      const i = Number(m[1]) - 100;
      return JSON.stringify([{ filename: specPathOf(i) }]);
    }
    if ((m = route.match(/^repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/))) {
      const n = Number(m[1]);
      if (args.includes('-X')) return JSON.stringify({ number: n, state: 'closed' });
      const ch = this.contentHeads.get(n);
      if (ch !== undefined) return JSON.stringify({ number: n, merged: true, head: { sha: ch, ref: `agent/spec-${n}` }, user: { login: BOT } });
      const p = this.pull(n);
      if (!p) throw new Error(`fixture: no pull #${n}`);
      return JSON.stringify(this.pullJson(p));
    }
    if ((m = route.match(/^repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments/))) {
      if (args.includes('-X')) return JSON.stringify({ id: 1 });
      const n = Number(m[1]);
      if (this.contentHeads.has(n)) {
        return JSON.stringify([
          { id: 5, html_url: verdictUrl(n), user: { login: `${REVIEW_SLUG}[bot]` }, body: '## 🤖 AI review — `ai-review:pass`\n\nPasses.', created_at: '2026-12-01T00:05:00Z' },
        ]);
      }
      return JSON.stringify(this.pull(n)?.comments ?? []);
    }
    if (route.includes('/contents/')) return 'spec text';
    if ((m = route.match(/^repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})\/check-runs\?check_name=ai-review/))) {
      return JSON.stringify({
        check_runs: [{ name: 'ai-review', status: 'completed', conclusion: 'success', app: { slug: REVIEW_SLUG }, head_sha: m[1], completed_at: '2026-12-01T00:06:00Z' }],
      });
    }
    if ((m = route.match(/^repos\/[^/]+\/[^/]+\/actions\/runs\?head_sha=([0-9a-f]{40})/))) {
      return JSON.stringify({
        workflow_runs: [
          { path: '.github/workflows/ai-review.yml', event: 'pull_request', status: 'completed', head_sha: m[1], run_started_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:10:00Z' },
        ],
      });
    }
    if (route === `${R}/rules/branches/main`) {
      return JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'test' }] } }]);
    }
    if ((m = route.match(/^repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})\/check-runs/))) {
      const p = this.pulls.find((x) => x.head === m?.[1]);
      const runs = p?.checkRuns ?? [GREEN_RUN];
      return JSON.stringify(slurp ? [{ check_runs: runs }] : { check_runs: runs });
    }
    if ((m = route.match(/^repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})\/statuses/))) {
      const p = this.pulls.find((x) => x.head === m?.[1]);
      const st = p?.number === FOUNDER_PR ? [{ context: 'ready-to-merge', state: 'success', creator: GHA }] : (p?.statuses ?? []);
      return JSON.stringify(slurp ? [st] : st);
    }
    if ((m = route.match(/^repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})\/pulls$/))) {
      return JSON.stringify(this.pulls.filter((p) => p.head === m?.[1]).map((p) => ({ number: p.number, state: 'open', head: { sha: p.head } })));
    }
    if (route === `${R}/git/ref/heads/main`) return JSON.stringify({ object: { sha: this.remote['refs/heads/main'] } });
    if ((m = route.match(/^repos\/[^/]+\/[^/]+\/git\/ref\/heads\/(.+)$/))) {
      const p = this.pulls.find((x) => x.headRef === m?.[1]);
      if (!p) throw new Error(`fixture: no branch ${m[1]}`);
      return JSON.stringify({ object: { sha: p.head } });
    }
    if (route.match(/^repos\/[^/]+\/[^/]+\/git\/refs\/heads\//) && args.includes('DELETE')) return '';
    throw new Error(`unexpected gh call: ${joined}`);
  }

  cleanup(): void {
    this.repo.cleanup();
  }
}

/** A founder-merge PUT has no trailer field; the lane's has `commit_message=... Delegated-Approval-Lane:`. */
export const isLaneMerge = (args: readonly string[]): boolean => args.some((a) => a.startsWith('commit_message=') && a.includes('Delegated-Approval-Lane: '));
