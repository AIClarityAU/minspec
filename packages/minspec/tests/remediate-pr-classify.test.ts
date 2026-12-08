/**
 * T1/T2 — remediate-pr.sh classifier seam (drain PR-remediation sweep).
 *
 * The drain now sweeps open PRs and auto-remediates FIXABLE problems (ai-review:
 * changes, failing CI checks, behind-base) while SURFACING conflicts. The whole
 * decision lives in one pure CLI seam (`--classify`, no gh/git/claude) so it is
 * unit-testable in isolation — same convention as dispatch-ready-check.test.ts and
 * drain-continuous.test.ts. These assert the safety-critical properties:
 *   • only automation branches (agent/*, fix/*, feat/*, cos/*) are ever touched, and
 *   • merge conflicts are NEVER auto-remediated (surfaced for a human), and
 *   • priority: real check failures before a re-review; behind-base last, and
 *   • SPEC-044 FR-6/INV-4 — the drain is an ORPHAN-FALLBACK: a PR whose work item is
 *     held by a live claim belongs to the session shepherding it, and is left alone.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { useShellTimeout } from './helpers/shell-timeout';
import { pathWithoutTools } from './helpers/path-without-tool';
import { COS_RUNNER_JOB_RECORD } from './fixtures/cos-runner-job';

useShellTimeout();

const SCRIPT = path.resolve(__dirname, '../../../scripts/remediate-pr.sh');
const LIB = path.resolve(__dirname, '../../../scripts/lib/agent-egress.sh');

// classify_pr(branch, mergeable, mergeState, labelsCsv, failingNonReview, aiReviewBad,
//             [liveNonselfClaim])
// The 7th is OPTIONAL (SPEC-044 D5). Omitting it exercises the creator-shepherd's
// unchanged 6-argument contract; passing it exercises the drain's owner gate.
function classify(
  branch: string,
  mergeable: string,
  mergeState: string,
  labelsCsv: string,
  failingNonReview: 'yes' | 'no',
  aiReviewBad: 'yes' | 'no',
  liveNonselfClaim?: 'yes' | 'no',
): string {
  const args = [SCRIPT, '--classify', branch, mergeable, mergeState, labelsCsv, failingNonReview, aiReviewBad];
  if (liveNonselfClaim !== undefined) args.push(liveNonselfClaim);
  return execFileSync('bash', args, { encoding: 'utf-8' }).trim();
}

describe('remediate-pr.sh --classify: scope gate (only automation branches)', () => {
  it('skips a non-automation branch even when it has a fixable problem', () => {
    expect(classify('main', 'MERGEABLE', 'BLOCKED', 'ai-review:changes', 'no', 'yes')).toBe('skip-not-automation');
    expect(classify('my-feature', 'MERGEABLE', 'UNSTABLE', '', 'yes', 'no')).toBe('skip-not-automation');
    expect(classify('dependabot/npm/x', 'MERGEABLE', 'BEHIND', '', 'no', 'no')).toBe('skip-not-automation');
  });

  it.each(['agent/issue-1', 'fix/489-x', 'feat/thing'])('accepts automation branch %s', (branch) => {
    expect(classify(branch, 'MERGEABLE', 'BLOCKED', 'ai-review:changes', 'no', 'no')).toBe('agent-remediate-review');
  });

  // mg1210: the runner (~/.claude/scripts/cos-runner/cos-runner-job.sh) opens its PRs on `cos/<job>` branches. Before this they
  // fell outside the scope gate, so a cos/* PR with ai-review "changes requested" was
  // never remediated by anything.
  it.each(['cos/mg1210-1208', 'cos-am1210'])('accepts runner branch %s', (branch) => {
    expect(classify(branch, 'MERGEABLE', 'BLOCKED', 'ai-review:changes', 'no', 'no')).toBe('agent-remediate-review');
  });

  it.each(['cosmetic-fix', 'cos', 'costs/x'])('does not over-match near-miss %s', (branch) => {
    expect(classify(branch, 'MERGEABLE', 'BLOCKED', 'ai-review:changes', 'no', 'no')).toBe('skip-not-automation');
  });
});

describe('remediate-pr.sh --classify: conflicts are surfaced, never auto-fixed', () => {
  it('CONFLICTING → skip-conflict (even with a review/label problem alongside)', () => {
    expect(classify('fix/x', 'CONFLICTING', 'DIRTY', 'ai-review:changes', 'yes', 'yes')).toBe('skip-conflict');
  });
  it('mergeStateStatus DIRTY → skip-conflict', () => {
    expect(classify('fix/x', 'UNKNOWN', 'DIRTY', '', 'no', 'no')).toBe('skip-conflict');
  });
});

describe('remediate-pr.sh --classify: problem priority', () => {
  it('failing non-review checks beat a re-review (fix the code first)', () => {
    expect(classify('feat/y', 'MERGEABLE', 'UNSTABLE', 'ai-review:changes', 'yes', 'yes')).toBe('agent-remediate-checks');
  });

  it('ai-review:changes via LABEL routes to review remediation', () => {
    expect(classify('fix/x', 'MERGEABLE', 'BLOCKED', 'ai-review:changes', 'no', 'no')).toBe('agent-remediate-review');
  });

  it('ai-review red CHECK (no label) routes to review remediation', () => {
    expect(classify('fix/x', 'MERGEABLE', 'BLOCKED', '', 'no', 'yes')).toBe('agent-remediate-review');
  });

  it('behind base only → rebase-only (mechanical, no agent)', () => {
    expect(classify('feat/y', 'MERGEABLE', 'BEHIND', '', 'no', 'no')).toBe('rebase-only');
  });

  it('clean automation PR → skip-clean', () => {
    expect(classify('fix/x', 'MERGEABLE', 'CLEAN', '', 'no', 'no')).toBe('skip-clean');
    expect(classify('fix/x', 'MERGEABLE', 'BLOCKED', 'needs-human-review', 'no', 'no')).toBe('skip-clean');
  });
});

// #1803: classify_pr's terminal fallthrough used to assert `skip-clean` — a POSITIVE
// health claim — for ANY mergeStateStatus it didn't recognise, not just the genuinely
// clean one. GitHub computes mergeStateStatus LAZILY, so a cold `gh pr view` routinely
// returns UNKNOWN; with no arm for it, that fell through the same "everything else is
// fine" default as BLOCKED/UNSTABLE/HAS_HOOKS/garbage. Constitution invariant 2
// forbids exactly this: an unreadable or unrecognised witness must fail closed and
// VISIBLY, never pass quietly as healthy. The fix makes CLEAN the only value that
// still returns skip-clean, gives UNKNOWN its own non-terminal `retry-unknown` (the
// call site re-polls once before trusting it — never a network call from --classify
// itself), and turns the terminal default into an honest, explicitly-named
// `skip-unhandled-state` rather than a silent health claim.
describe('remediate-pr.sh --classify: an UNKNOWN merge state never asserts health (#1803)', () => {
  it('reproduces the exact filed repro: UNKNOWN must NOT return skip-clean', () => {
    expect(classify('agent/issue-1511', 'MERGEABLE', 'UNKNOWN', '', 'no', 'no')).not.toBe('skip-clean');
  });

  it('UNKNOWN with no other fixable problem → retry-unknown (non-terminal, not a health claim)', () => {
    expect(classify('agent/issue-1511', 'MERGEABLE', 'UNKNOWN', '', 'no', 'no')).toBe('retry-unknown');
  });

  it('BEHIND is unaffected by the UNKNOWN fix (no regression)', () => {
    expect(classify('agent/issue-1511', 'MERGEABLE', 'BEHIND', '', 'no', 'no')).toBe('rebase-only');
  });

  it('a genuinely clean PR still returns skip-clean (no regression)', () => {
    expect(classify('fix/x', 'MERGEABLE', 'CLEAN', '', 'no', 'no')).toBe('skip-clean');
  });

  it('real check failures still outrank an UNKNOWN merge state (fix the code first)', () => {
    expect(classify('fix/x', 'MERGEABLE', 'UNKNOWN', '', 'yes', 'no')).toBe('agent-remediate-checks');
  });

  it('a pending re-review still outranks an UNKNOWN merge state', () => {
    expect(classify('fix/x', 'MERGEABLE', 'UNKNOWN', 'ai-review:changes', 'no', 'no')).toBe('agent-remediate-review');
  });

  it('an unrecognised/garbage merge state does not return skip-clean either', () => {
    const result = classify('fix/x', 'MERGEABLE', 'SOME_FUTURE_GITHUB_VALUE', '', 'no', 'no');
    expect(result).not.toBe('skip-clean');
    expect(result).toBe('skip-unhandled-state');
  });

  it('a KNOWN-but-gated state is not "unrecognised" — BLOCKED keeps its skip-clean routing', () => {
    // BLOCKED is GitHub's NORMAL mergeStateStatus while a merge-gating required check
    // (ai-review) is still running: the merge is blocked precisely because the gate has
    // not finished. Capturing it here would be a different bug from the one #1803 fixed
    // — the guard is for states this classifier has never SEEN, not for states it knows
    // are transient. See the FR-4 regression block below for the consequence.
    expect(classify('fix/x', 'MERGEABLE', 'BLOCKED', 'needs-human-review', 'no', 'no')).toBe('skip-clean');
  });
});

// PR #1813 blocking review finding — the #1803 guard OVER-REACHED. Making skip-clean
// exclusive to CLEAN swept BLOCKED and UNSTABLE into skip-unhandled-state, but neither
// is an unrecognised state: BLOCKED is what GitHub reports while a merge-gating
// required check (ai-review) is still running, and UNSTABLE is what it reports while a
// non-required one is. Both are routine on a freshly-pushed, perfectly healthy PR.
// Routing them to skip-unhandled-state made the creator-shepherd stop polling its own
// PR instead of waiting for ai-review to finish (SPEC-044 FR-4).
//
// The distinction #1803 actually turns on is UNKNOWN-or-never-seen vs known-transient,
// so the guard must be an ALLOW-LIST of the documented mergeStateStatus values, not
// "CLEAN or bust".
describe('remediate-pr.sh --classify: known transient merge states are not "unhandled" (#1813)', () => {
  it('BLOCKED while a merge-gating required check runs → skip-clean, so the shepherd keeps waiting', () => {
    expect(classify('agent/issue-1813', 'MERGEABLE', 'BLOCKED', '', 'no', 'no')).toBe('skip-clean');
  });

  it('UNSTABLE (a non-required check in flight) → skip-clean, same reason', () => {
    expect(classify('agent/issue-1813', 'MERGEABLE', 'UNSTABLE', '', 'no', 'no')).toBe('skip-clean');
  });

  it('HAS_HOOKS is a documented, mergeable state — also not "unhandled"', () => {
    expect(classify('agent/issue-1813', 'MERGEABLE', 'HAS_HOOKS', '', 'no', 'no')).toBe('skip-clean');
  });

  it('DRAFT is documented too — nothing for this classifier to fix, but it is recognised', () => {
    expect(classify('agent/issue-1813', 'MERGEABLE', 'DRAFT', '', 'no', 'no')).toBe('skip-clean');
  });

  it('a state GitHub has not documented yet is STILL not asserted healthy (#1803 preserved)', () => {
    expect(classify('fix/x', 'MERGEABLE', 'SOME_FUTURE_GITHUB_VALUE', '', 'no', 'no')).toBe('skip-unhandled-state');
    expect(classify('fix/x', 'MERGEABLE', '', '', 'no', 'no')).toBe('skip-unhandled-state');
  });

  it('UNKNOWN is STILL its own non-terminal retry, never skip-clean (#1803 preserved)', () => {
    expect(classify('fix/x', 'MERGEABLE', 'UNKNOWN', '', 'no', 'no')).toBe('retry-unknown');
  });

  it('a real problem still outranks a known-transient state (priority unchanged)', () => {
    expect(classify('fix/x', 'MERGEABLE', 'BLOCKED', '', 'yes', 'no')).toBe('agent-remediate-checks');
    expect(classify('fix/x', 'MERGEABLE', 'UNSTABLE', '', 'no', 'yes')).toBe('agent-remediate-review');
    expect(classify('fix/x', 'CONFLICTING', 'BLOCKED', '', 'no', 'no')).toBe('skip-conflict');
  });
});

describe('remediate-pr.sh --classify: input hygiene', () => {
  it('tolerates an empty labels_csv without erroring', () => {
    // Regression: `${4:?}` used to reject an empty label CSV (colon errors on empty
    // too), aborting the seam. Count-check the args instead.
    expect(classify('fix/x', 'MERGEABLE', 'CLEAN', '', 'no', 'no')).toBe('skip-clean');
  });

  it('requires 6 or 7 args (usage error otherwise)', () => {
    // 7th = SPEC-044 live_nonself_claim, optional so the creator's 6-arg call stands.
    let code = 0;
    try {
      execFileSync('bash', [SCRIPT, '--classify', 'fix/x', 'MERGEABLE'], { encoding: 'utf-8', stdio: 'pipe' });
    } catch (e: any) {
      code = e.status ?? 1;
    }
    expect(code).toBe(2);
  });
});

describe('remediate-pr.sh: shared egress guard is reused (no security-control drift)', () => {
  it('sources the shared lib rather than re-implementing the scan', () => {
    const src = fs.readFileSync(SCRIPT, 'utf-8');
    expect(src).toContain('source "${SCRIPT_DIR}/lib/agent-egress.sh"');
    expect(src).toContain('agent_egress_scan');
  });

  it('the shared egress lib exists and defines agent_egress_scan', () => {
    expect(fs.existsSync(LIB)).toBe(true);
    expect(fs.readFileSync(LIB, 'utf-8')).toContain('agent_egress_scan()');
  });

  it('dispatch-issue.sh ALSO sources the shared lib — the no-drift invariant is real, both publish channels share one scan', () => {
    // The claim is "no drift between dispatch-issue.sh and remediate-pr.sh": it
    // only holds if BOTH source the lib. Extraction landed on main via #747;
    // this asserts the second consumer (#750) shares it, so a future patch to the
    // scan touches one file, not two.
    const dispatch = fs.readFileSync(path.resolve(__dirname, '../../../scripts/dispatch-issue.sh'), 'utf-8');
    expect(dispatch).toContain('source "${SCRIPT_DIR}/lib/agent-egress.sh"');
    expect(dispatch).toContain('agent_egress_scan');
    // And neither re-implements the scan body (no inline git-log-p orchestration).
    const remediate = fs.readFileSync(SCRIPT, 'utf-8');
    expect(remediate).not.toMatch(/git .*log -p .*origin\/main/);
    expect(dispatch).not.toMatch(/local -a targets=\(\)/); // the old inline guard's array
  });
});

describe('remediate-pr.sh --classify: SPEC-044 owner gate (drain = orphan-fallback)', () => {
  // FR-6/INV-4. The drain is no longer the primary fixer: the session that opened a PR
  // shepherds it with the warm worktree and a fresh context budget (DR-067 D4). A
  // second remediator would duplicate the build and race the push — which is the #912
  // outage this whole spec exists to end.
  const FIXABLE: Array<[string, Parameters<typeof classify>]> = [
    ['failing checks', ['agent/issue-1', 'MERGEABLE', 'UNSTABLE', '', 'yes', 'no', 'yes']],
    ['review changes', ['agent/issue-1', 'MERGEABLE', 'BLOCKED', 'ai-review:changes', 'no', 'no', 'yes']],
    ['behind base', ['agent/issue-1', 'MERGEABLE', 'BEHIND', '', 'no', 'no', 'yes']],
    ['conflicting', ['agent/issue-1', 'CONFLICTING', 'DIRTY', '', 'no', 'no', 'yes']],
    ['clean', ['agent/issue-1', 'MERGEABLE', 'CLEAN', '', 'no', 'no', 'yes']],
  ];

  it.each(FIXABLE)('a live claim outranks every other state (%s)', (_label, args) => {
    expect(classify(...args)).toBe('skip-live-owned');
  });

  it('claims ownership BEFORE interpreting PR state — even a red PR is not ours', () => {
    // Ordering matters: if the gate sat after the check/review arms, the drain would
    // start remediating a live-owned PR the moment it went red — exactly the race.
    expect(classify('agent/issue-1', 'MERGEABLE', 'UNSTABLE', 'ai-review:changes', 'yes', 'yes', 'yes')).toBe(
      'skip-live-owned',
    );
  });

  it('but scope still wins — a human branch is skipped as such, not as live-owned', () => {
    expect(classify('main', 'MERGEABLE', 'UNSTABLE', '', 'yes', 'no', 'yes')).toBe('skip-not-automation');
  });

  it('adopts the PR normally once no live claim holds it (the ORPHAN case)', () => {
    expect(classify('agent/issue-1', 'MERGEABLE', 'UNSTABLE', '', 'yes', 'no', 'no')).toBe(
      'agent-remediate-checks',
    );
    expect(classify('agent/issue-1', 'MERGEABLE', 'BLOCKED', 'ai-review:changes', 'no', 'no', 'no')).toBe(
      'agent-remediate-review',
    );
    expect(classify('agent/issue-1', 'MERGEABLE', 'BEHIND', '', 'no', 'no', 'no')).toBe('rebase-only');
  });

  it('defaults to "no" when omitted — the creator-shepherd contract is unchanged', () => {
    // The creator IS the owner; skip-live-owned must never fire on its own PR, or the
    // shepherd would stand down from the work it just built.
    expect(classify('agent/issue-1', 'MERGEABLE', 'UNSTABLE', '', 'yes', 'no')).toBe('agent-remediate-checks');
    expect(classify('agent/issue-1', 'CONFLICTING', 'DIRTY', '', 'no', 'no')).toBe('skip-conflict');
  });

  it('rejects a malformed arity rather than guessing', () => {
    expect(() =>
      execFileSync('bash', [SCRIPT, '--classify', 'agent/issue-1', 'MERGEABLE'], { encoding: 'utf-8' }),
    ).toThrow();
  });
});

// #1894 — a fork PR's headRefName means nothing against the BASE repo's `origin`:
// resolving `origin/<headRefName>` there either fails harmlessly (no such branch) or,
// when the base repo happens to have a same-named branch (ordinary under this repo's
// fix/*, feat/*, agent/* conventions), silently pushes agent commits to that unrelated
// branch while reporting success against the PR. `same_repo` is the pure comparison
// the call site gates on before ever touching `origin/$BRANCH`.
function checkSameRepo(headOwner: string, headRepo: string, baseRepo: string): boolean {
  try {
    execFileSync('bash', [SCRIPT, '--check-same-repo', headOwner, headRepo, baseRepo], { encoding: 'utf-8' });
    return true;
  } catch (e: any) {
    if (e.status === 1) return false;
    throw e;
  }
}

describe('remediate-pr.sh --check-same-repo: fork-PR guard (#1894)', () => {
  it('same owner and repo → true (the ordinary, same-repo PR)', () => {
    expect(checkSameRepo('AIClarityAU', 'minspec', 'AIClarityAU/minspec')).toBe(true);
  });

  it('a different owner (a fork) → false, even when the repo NAME matches', () => {
    expect(checkSameRepo('someoutsidecontributor', 'minspec', 'AIClarityAU/minspec')).toBe(false);
  });

  it('a different repo name under the same owner → false', () => {
    expect(checkSameRepo('AIClarityAU', 'minspec-fork', 'AIClarityAU/minspec')).toBe(false);
  });

  it('is case-insensitive, matching GitHub login/repo-name semantics', () => {
    expect(checkSameRepo('aiclarityau', 'MinSpec', 'AIClarityAU/minspec')).toBe(true);
  });

  it('an empty/unresolved head owner or repo name → false, never guessed as a match', () => {
    expect(checkSameRepo('', 'minspec', 'AIClarityAU/minspec')).toBe(false);
    expect(checkSameRepo('AIClarityAU', '', 'AIClarityAU/minspec')).toBe(false);
  });

  it('rejects a malformed arity rather than guessing', () => {
    expect(() =>
      execFileSync('bash', [SCRIPT, '--check-same-repo', 'AIClarityAU', 'minspec'], { encoding: 'utf-8' }),
    ).toThrow();
  });
});

describe('remediate-pr.sh: the fork-PR guard is wired into the main flow (#1894)', () => {
  const code = fs.readFileSync(SCRIPT, 'utf-8');

  it('requests headRepository and headRepositoryOwner from the PR fetch — the exact filed repro (`grep headRepository` used to return nothing)', () => {
    expect(code).toMatch(/--json number,state,isDraft,headRefName,headRefOid,headRepository,headRepositoryOwner,/);
  });

  it('calls same_repo before the worktree is ever created against origin/$BRANCH', () => {
    const guardIdx = code.indexOf('if ! same_repo "$HEAD_OWNER" "$HEAD_REPO_NAME" "$REPO"');
    const worktreeIdx = code.indexOf('git worktree add --detach "$WORKTREE" "origin/${BRANCH}"');
    expect(guardIdx).toBeGreaterThan(-1);
    expect(worktreeIdx).toBeGreaterThan(-1);
    expect(guardIdx).toBeLessThan(worktreeIdx);
  });

  it('refuses silently-wrong (side-effect-free exit 0), never a network write, on mismatch', () => {
    const guardBlock = code.slice(
      code.indexOf('if ! same_repo "$HEAD_OWNER" "$HEAD_REPO_NAME" "$REPO"'),
      code.indexOf('if ! same_repo "$HEAD_OWNER" "$HEAD_REPO_NAME" "$REPO"') + 400,
    );
    expect(guardBlock).toMatch(/exit 0/);
    expect(guardBlock).not.toMatch(/git push|gh pr edit|gh label create/);
  });
});

describe('remediate-pr.sh: the drain honours the owner gate without extra wiring', () => {
  const code = fs.readFileSync(SCRIPT, 'utf-8');

  it('derives the work item from the branch and asks issue-lease reclaim?', () => {
    expect(code).toMatch(/BRANCH" =~ issue-\(\[0-9\]\+\)/);
    expect(code).toMatch(/issue-lease\.sh' 'reclaim\?'|issue-lease\.sh" 'reclaim\?'/);
  });

  it('fails CLOSED: any nonzero reclaim? means hands off', () => {
    // reclaim? exits nonzero for BOTH "a live claim exists" and "could not enumerate".
    // Treating only the former as owned would let a network blip race a live owner.
    expect(code).toMatch(/if ! MINSPEC_LEASE_REPO="\$REPO" bash .*'reclaim\?' "\$ITEM"[^\n]*\n\s*LIVE_NONSELF_CLAIM=yes/);
  });

  it('takes no side effect on a live-owned PR — no label, comment, or attempt', () => {
    const arm = code.slice(code.indexOf('  skip-live-owned)'), code.indexOf('  skip-conflict)'));
    expect(arm).not.toMatch(/gh pr edit|gh pr comment|--add-label/);
    expect(arm).toMatch(/exit 0/);
  });
});

// #3023 — the ready-to-merge gate is not fixable by code: it is green only when a verified
// ai-review:pass sits on the current head, and its job runs the BASE branch's guard.
describe('remediate-pr.sh --derive-failing: ready-to-merge gate is not a code-fixable red (#3023)', () => {
  function derive(rollup: unknown[]): string {
    return execFileSync('bash', [SCRIPT, '--derive-failing'], {
      encoding: 'utf-8',
      input: JSON.stringify({ statusCheckRollup: rollup }),
    }).trim();
  }

  it('the gate job of the ready-to-merge workflow alone failing → no', () => {
    expect(derive([
      { name: 'test', workflowName: 'ci', conclusion: 'SUCCESS' },
      { name: 'gate', workflowName: 'ready-to-merge', conclusion: 'FAILURE' },
    ])).toBe('no');
  });

  it('a ready-to-merge status context alone failing → no', () => {
    expect(derive([{ context: 'ready-to-merge', state: 'FAILURE', conclusion: 'FAILURE' }])).toBe('no');
  });

  it('a real red check alongside the gate still → yes', () => {
    expect(derive([
      { name: 'gate', workflowName: 'ready-to-merge', conclusion: 'FAILURE' },
      { name: 'lint', workflowName: 'ci', conclusion: 'FAILURE' },
    ])).toBe('yes');
  });

  it('a differently-named job called gate in another workflow is still fixable → yes', () => {
    expect(derive([{ name: 'gate', workflowName: 'ci', conclusion: 'FAILURE' }])).toBe('yes');
  });

  // #3030 — superseded runs stay in the rollup; only the latest per check counts.
  it('CANCELLED older + SUCCESS newer for one check → no (#3030)', () => {
    expect(derive([
      { name: 'DR id uniqueness', workflowName: 'dr', conclusion: 'CANCELLED', startedAt: '2026-10-22T23:20:00Z', completedAt: '2026-10-22T23:23:55Z' },
      { name: 'DR id uniqueness', workflowName: 'dr', conclusion: 'SUCCESS', startedAt: '2026-10-22T23:30:00Z', completedAt: '2026-10-22T23:31:00Z' },
    ])).toBe('no');
  });

  it('order in the array does not matter: SUCCESS listed first, CANCELLED older → no (#3030)', () => {
    expect(derive([
      { name: 'x', workflowName: 'ci', conclusion: 'SUCCESS', startedAt: '2026-10-22T23:30:00Z' },
      { name: 'x', workflowName: 'ci', conclusion: 'CANCELLED', startedAt: '2026-10-22T23:20:00Z' },
    ])).toBe('no');
  });

  it('SUCCESS older + FAILURE newer for one check → yes (latest wins both ways)', () => {
    expect(derive([
      { name: 'x', workflowName: 'ci', conclusion: 'SUCCESS', startedAt: '2026-10-22T23:20:00Z' },
      { name: 'x', workflowName: 'ci', conclusion: 'FAILURE', startedAt: '2026-10-22T23:30:00Z' },
    ])).toBe('yes');
  });

  it('same name in different workflows is NOT deduped together → yes', () => {
    expect(derive([
      { name: 'gate', workflowName: 'a', conclusion: 'FAILURE', startedAt: '2026-10-22T23:20:00Z' },
      { name: 'gate', workflowName: 'b', conclusion: 'SUCCESS', startedAt: '2026-10-22T23:30:00Z' },
    ])).toBe('yes');
  });

  // #3174 — a commit StatusContext carries `state`, never `conclusion`; reading conclusion
  // alone read a red status context as passing, so a BEHIND PR stranded as failing_checks=no.
  it('a status context failing via `state` only (no conclusion) → yes (#3174)', () => {
    expect(derive([
      { name: 'test', workflowName: 'ci', conclusion: 'SUCCESS' },
      { context: 'MinSpec SDD validation', state: 'FAILURE' },
    ])).toBe('yes');
  });

  it('classified end to end: BEHIND PR with a state-only red context is remediated, not parked (#3174)', () => {
    const failing = derive([{ context: 'lint', state: 'ERROR' }]);
    const action = execFileSync('bash', [SCRIPT, '--classify', 'agent/issue-2274', 'MERGEABLE', 'BEHIND', '', failing, 'no'], { encoding: 'utf-8' }).trim();
    expect(failing).toBe('yes');
    expect(action).not.toBe('skip-awaiting-merge-turn');
  });

  it('a pending/success status context is not a failure (#3174)', () => {
    expect(derive([
      { context: 'a', state: 'PENDING' },
      { context: 'b', state: 'SUCCESS' },
    ])).toBe('no');
  });

  it('a red ai-review/pass status context (context, no name) is not code-fixable → no (#3174 review)', () => {
    expect(derive([{ context: 'ai-review/pass', state: 'FAILURE' }])).toBe('no');
    expect(derive([{ context: 'ai-review/pass', state: 'ERROR' }])).toBe('no');
    expect(derive([{ context: 'ai-review', state: 'FAILURE' }])).toBe('no');
  });

  it('a real red status context still counts beside a red ai-review/pass (#3174 review)', () => {
    expect(derive([
      { context: 'ai-review/pass', state: 'FAILURE' },
      { context: 'lint', state: 'FAILURE' },
    ])).toBe('yes');
  });

  it('a red ai-review/pass context yields no rerun run id (#3174 review)', () => {
    const ids = execFileSync('bash', [SCRIPT, '--derive-failed-runs'], {
      encoding: 'utf-8',
      input: JSON.stringify({ statusCheckRollup: [
        { context: 'ai-review/pass', state: 'FAILURE', targetUrl: 'https://github.com/o/r/actions/runs/111' },
        { context: 'lint', state: 'FAILURE', targetUrl: 'https://github.com/o/r/actions/runs/222' },
      ] }),
    }).trim();
    expect(ids).toBe('222');
  });

  it('FAILED_NAMES shares the same gate exclusion as derive_failing_non_review (#3174 review)', () => {
    const src = fs.readFileSync(SCRIPT, 'utf-8');
    const block = src.slice(src.indexOf('FAILED_NAMES=$(jq'));
    expect(block.slice(0, block.indexOf('CONTEXT=$('))).toContain('select(self_cert_gate | not)');
  });

  it('ai-review red stays excluded; in-flight check is not a failure', () => {
    expect(derive([
      { name: 'ai-review', conclusion: 'FAILURE' },
      { name: 'test', status: 'IN_PROGRESS' },
    ])).toBe('no');
  });
});

// #3042 — rerun-first gate: a red check caused by an outside-service fault (rate limit,
// network) must clear on ONE rerun before any paid agent is spent.
describe('remediate-pr.sh rerun-first gate (#3042)', () => {
  const RUN_URL = 'https://github.com/AIClarityAU/minspec/actions/runs/123456/job/789';
  function runIds(rollup: unknown[]): string[] {
    const out = execFileSync('bash', [SCRIPT, '--derive-failed-runs'], {
      encoding: 'utf-8',
      input: JSON.stringify({ statusCheckRollup: rollup }),
    }).trim();
    return out === '' ? [] : out.split('\n');
  }
  function decide(markers: string, ids: string): string {
    return execFileSync('bash', [SCRIPT, '--rerun-decision', markers, ids], { encoding: 'utf-8' }).trim();
  }

  it('a red check with no prior rerun marker and a run id → rerun, not an agent', () => {
    expect(decide('0', '123456')).toBe('rerun');
  });

  it('a rerun already spent on this PR → agent (bounded: never a second rerun)', () => {
    expect(decide('1', '123456')).toBe('agent');
  });

  it('no run id to rerun (status context) → agent', () => {
    expect(decide('0', '')).toBe('agent');
  });

  // #3546 — generated-file drift fails identically on every rerun: never spend the free rerun on it.
  function isDriftLog(log: string): string {
    return execFileSync('bash', [SCRIPT, '--is-drift-log'], { encoding: 'utf-8', input: log }).trim();
  }

  it('a failed log carrying the generated-file drift verdict is recognised, so rerun-first skips it (#3546)', () => {
    expect(isDriftLog('FAIL packages/minspec/src/lib/ci-review-templates.ts: stale — drifted from its on-disk sources (#678). Run: node scripts/gen-ci-templates.mjs\n')).toBe('yes');
  });

  it('an unrelated failed log (rate limit) is not drift and still gets its rerun (#3546)', () => {
    expect(isDriftLog('HttpError: API rate limit exceeded\n')).toBe('no');
    expect(isDriftLog('')).toBe('no');
  });

  it('an unreadable marker count fails toward the old behaviour, never an endless rerun', () => {
    expect(decide('', '123456')).toBe('agent');
    expect(decide('x', '123456')).toBe('agent');
  });

  it('extracts the unique run id of each latest red non-review check', () => {
    expect(runIds([
      { name: 'Fetch threat catalogs', workflowName: 'scan', conclusion: 'FAILURE', detailsUrl: RUN_URL },
      { name: 'other', workflowName: 'scan', conclusion: 'FAILURE', detailsUrl: RUN_URL },
      { name: 'lint', workflowName: 'ci', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/42/job/1' },
      { name: 'ai-review', conclusion: 'FAILURE', detailsUrl: 'https://github.com/o/r/actions/runs/99/job/1' },
      { name: 'ok', workflowName: 'ci', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/o/r/actions/runs/7/job/1' },
    ])).toEqual(['123456', '42']);
  });

  it('a superseded red run whose rerun is green contributes no id', () => {
    expect(runIds([
      { name: 'x', workflowName: 'ci', conclusion: 'FAILURE', startedAt: '2026-10-23T21:30:00Z', detailsUrl: RUN_URL },
      { name: 'x', workflowName: 'ci', conclusion: 'SUCCESS', startedAt: '2026-10-23T21:40:00Z', detailsUrl: RUN_URL },
    ])).toEqual([]);
  });

  it('a red status context with no actions URL yields no id', () => {
    expect(runIds([{ context: 'ci/legacy', conclusion: 'FAILURE', targetUrl: 'https://ci.example/build/5' }])).toEqual([]);
  });

  it('the main flow reruns BEFORE the agent path and spends no attempt (source order)', () => {
    const code = fs.readFileSync(SCRIPT, 'utf-8');
    const rerun = code.indexOf('gh run rerun "$RUN_ID"');
    const attempt = code.indexOf('echo "  Attempt $((ATTEMPTS + 1))');
    const agent = code.indexOf('PROMPT=$(cat <<PROMPT');
    expect(rerun).toBeGreaterThan(-1);
    expect(rerun).toBeLessThan(attempt);
    expect(attempt).toBeLessThan(agent);
    // marker posted before the rerun, so a lost marker cannot loop reruns
    expect(code.indexOf('post_marked_comment "$RERUN_MARKER"')).toBeLessThan(rerun);
    // the rerun marker is in the isolation gate
    expect(code).toMatch(/assert_markers_isolated "\$ATTEMPT_MARKER" "\$CRASH_MARKER" "\$CAPPED_MARKER" "\$RERUN_MARKER"/);
  });
});

describe('remediate-pr.sh --classify: sweep defers witnessed-pass BEHIND PRs (#3069, #4078)', () => {
  // #4078: the 9th argument is the witness (a `ready-to-merge` success posted by GitHub
  // Actions on the head, scripts/lib/ready-witness.sh). The label no longer decides.
  const sweep = (
    labels: string,
    mergeState = 'BEHIND',
    failing: 'yes' | 'no' = 'no',
    bad: 'yes' | 'no' = 'no',
    witnessed: 'yes' | 'no' = labels.includes('ai-review:pass') ? 'yes' : 'no',
  ) =>
    execFileSync(
      'bash',
      [SCRIPT, '--classify', 'agent/issue-1', 'MERGEABLE', mergeState, labels, failing, bad, 'no', 'yes', witnessed],
      { encoding: 'utf-8' },
    ).trim();

  it('#4078: a bare ai-review:pass label with NO witness does not defer — the builder cannot steer the sweep', () => {
    expect(sweep('ai-review:pass', 'BEHIND', 'no', 'no', 'no')).toBe('rebase-only');
  });
  it('#4078: the witness defers even without the label (the label is not what is trusted)', () => {
    expect(sweep('', 'BEHIND', 'no', 'no', 'yes')).toBe('skip-awaiting-merge-turn');
  });

  it('a sweep over three green witnessed-pass BEHIND PRs issues zero rebase-only actions', () => {
    const actions = [1, 2, 3].map(() => sweep('ai-review:pass'));
    expect(actions.filter((a) => a === 'rebase-only')).toHaveLength(0);
    expect(actions).toEqual(Array(3).fill('skip-awaiting-merge-turn'));
  });
  it('still rebases a BEHIND PR that has no ai-review verdict yet', () => {
    expect(sweep('')).toBe('rebase-only');
  });
  it('still routes red checks / review changes ahead of the deferral', () => {
    expect(sweep('ai-review:pass', 'BEHIND', 'yes')).toBe('agent-remediate-checks');
    expect(sweep('ai-review:changes,ai-review:pass', 'BEHIND', 'no', 'yes')).toBe('agent-remediate-review');
  });
  it('conflicts are still surfaced', () => {
    expect(sweep('ai-review:pass', 'DIRTY')).toBe('skip-conflict');
  });
  it('the creator-shepherd contract (no 8th arg) still rebases a pass+BEHIND PR', () => {
    expect(classify('agent/issue-1', 'MERGEABLE', 'BEHIND', 'ai-review:pass', 'no', 'no')).toBe('rebase-only');
  });
});

describe('remediate-pr.sh: delegated-approval branches (dlg-approve/*) — mechanical actions only (#3036)', () => {
  const dlg = 'dlg-approve/SPEC-130';

  it('a red check on a dlg-approve PR is rerun, never agent-remediated', () => {
    expect(classify(dlg, 'MERGEABLE', 'UNSTABLE', '', 'yes', 'no')).toBe('dlg-rerun');
  });
  it('a red ai-review, or an ai-review:changes label, is a re-review rerun, never an agent', () => {
    expect(classify(dlg, 'MERGEABLE', 'BLOCKED', '', 'no', 'yes')).toBe('dlg-rerun');
    expect(classify(dlg, 'MERGEABLE', 'BLOCKED', 'ai-review:changes', 'no', 'no')).toBe('dlg-rerun');
  });
  it('BEHIND is a mechanical branch update; conflicts stay human; clean is left alone', () => {
    expect(classify(dlg, 'MERGEABLE', 'BEHIND', '', 'no', 'no')).toBe('rebase-only');
    expect(classify(dlg, 'CONFLICTING', 'DIRTY', '', 'yes', 'no')).toBe('skip-conflict');
    expect(classify(dlg, 'MERGEABLE', 'CLEAN', 'ai-review:pass', 'no', 'no')).toBe('skip-clean');
  });
  it('a live claim still wins (orphan-fallback only)', () => {
    expect(classify(dlg, 'MERGEABLE', 'UNSTABLE', '', 'yes', 'no', 'yes')).toBe('skip-live-owned');
  });
  it('lookalike prefixes stay out of scope', () => {
    expect(classify('dlg-approver/x', 'MERGEABLE', 'UNSTABLE', '', 'yes', 'no')).toBe('skip-not-automation');
    expect(classify('dlg-approve-x', 'MERGEABLE', 'UNSTABLE', '', 'yes', 'no')).toBe('skip-not-automation');
  });
  it('non-dlg branches never get dlg-rerun', () => {
    expect(classify('fix/1-x', 'MERGEABLE', 'UNSTABLE', '', 'yes', 'no')).toBe('agent-remediate-checks');
  });

  const allowed = (branch: string, action: string): string =>
    execFileSync('bash', [SCRIPT, '--content-push-allowed', branch, action], { encoding: 'utf-8' }).trim();
  it('refuses any agent content push on dlg-approve/*, allows mechanical actions', () => {
    expect(allowed(dlg, 'agent-remediate-checks')).toBe('no');
    expect(allowed(dlg, 'agent-remediate-review')).toBe('no');
    expect(allowed(dlg, 'rebase-only')).toBe('yes');
    expect(allowed(dlg, 'dlg-rerun')).toBe('yes');
    expect(allowed('fix/1-x', 'agent-remediate-checks')).toBe('yes');
  });

  it('--derive-failed-runs keeps a red ai-review run only with-review; never ready-to-merge', () => {
    const roll = JSON.stringify({
      statusCheckRollup: [
        // Production's shape (read on #3382): the App posts `ai-review` with its homepage as the
        // URL; the run id is on the `runner` job of the review workflow.
        { name: 'ai-review', workflowName: '', conclusion: 'FAILURE', detailsUrl: 'https://minspec.dev/', startedAt: '2026-01-01T00:00:00Z' },
        { name: 'runner', workflowName: 'ai-review-runner', conclusion: 'SUCCESS', detailsUrl: 'https://x/actions/runs/111/job/1', startedAt: '2026-01-01T00:00:00Z' },
        { name: 'test', conclusion: 'FAILURE', detailsUrl: 'https://x/actions/runs/222/job/2', startedAt: '2026-01-01T00:00:00Z' },
        { name: 'gate', workflowName: 'ready-to-merge', conclusion: 'FAILURE', detailsUrl: 'https://x/actions/runs/333/job/3', startedAt: '2026-01-01T00:00:00Z' },
      ],
    });
    const run = (extra: string[]) =>
      execFileSync('bash', [SCRIPT, '--derive-failed-runs', ...extra], { encoding: 'utf-8', input: roll }).trim().split('\n');
    expect(run([])).toEqual(['222']);
    expect(run(['with-review'])).toEqual(['111', '222']);
  });
});

// #4052 — ai_review_bad must read the ai-review:changes LABEL: on a machinery PR the
// ai-review check is forced NEUTRAL, so the check alone is a blind witness.
describe('remediate-pr.sh --derive-ai-review-bad: label OR red check (#4052)', () => {
  const neutral = { name: 'ai-review', workflowName: 'ai-review', status: 'COMPLETED', conclusion: 'NEUTRAL' };
  const green = { name: 'test', workflowName: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' };
  function derive(labels: string[], rollup: unknown[]): string {
    return execFileSync('bash', [SCRIPT, '--derive-ai-review-bad'], {
      encoding: 'utf-8',
      input: JSON.stringify({ labels: labels.map((name) => ({ name })), statusCheckRollup: rollup }),
    }).trim();
  }

  it('machinery PR: ai-review:changes + NEUTRAL ai-review check → yes', () => {
    expect(derive(['ai-review:changes', 'ai-review:pending', 'needs-human-review'], [neutral, green])).toBe('yes');
  });

  it('ai-review:changes with no ai-review check at all → yes', () => {
    expect(derive(['ai-review:changes', 'ai-review:pending', 'needs-human-review'], [green])).toBe('yes');
  });

  it('ai-review:pass + NEUTRAL check → no', () => {
    expect(derive(['ai-review:pass'], [neutral, green])).toBe('no');
  });

  it('a red ai-review check without the label → yes', () => {
    expect(derive([], [{ ...neutral, conclusion: 'FAILURE' }, green])).toBe('yes');
  });

  it('parity: drain and dispatch-issue.sh both derive through the shared helper', () => {
    const drain = fs.readFileSync(SCRIPT, 'utf-8');
    const dispatch = fs.readFileSync(path.resolve(__dirname, '../../../scripts/dispatch-issue.sh'), 'utf-8');
    expect(drain).toMatch(/AI_REVIEW_BAD=\$\(derive_ai_review_bad "\$PR_JSON"\)/);
    expect(dispatch).toMatch(/remediate-pr\.sh" --derive-ai-review-bad/);
  });
});

// #4364 / mg1210 Architect finding: a cos/<job> branch carries no issue number, so the
// issue-lease owner gate (SPEC-044 FR-6/INV-4) derives ITEM="" and never asks anything.
// The runner's own job records are the owner witness for cos/* instead. Every case here
// builds its own fixture runner state in a temp dir; none reads the real runner.
describe('remediate-pr.sh --runner-hold: a live runner job owns its cos/* branch (#4364)', () => {
  // proc_start as the PRODUCER records it (cos-runner-job.sh line ~163, `awk '{print $22}'
  // /proc/<pid>/stat`): field 22 of a whitespace split of the whole line. The literal-line
  // cases further down pin the script's reading against fixed values, so this helper is
  // only a convenience for the real node process, not the proof.
  const procStart = (pid: number): string =>
    fs.readFileSync(`/proc/${pid}/stat`, 'utf-8').trim().split(/\s+/)[21];

  const mkRunner = (): string => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remediate-runner-'));
    fs.mkdirSync(path.join(root, 'jobs', 'done'), { recursive: true });
    return path.join(root, 'jobs');
  };

  // A worktree-shaped dir whose `.git` FILE points at a gitdir with the given HEAD.
  const mkWorktree = (jobs: string, name: string, head: string): string => {
    const wt = path.join(jobs, '..', 'wt', name);
    const gitdir = path.join(jobs, '..', 'gitdirs', name);
    fs.mkdirSync(wt, { recursive: true });
    fs.mkdirSync(gitdir, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gitdir}\n`);
    fs.writeFileSync(path.join(gitdir, 'HEAD'), `${head}\n`);
    return wt;
  };

  interface JobOpts {
    branch: string;
    done?: boolean;
    exited?: boolean;
    live?: boolean;
    cwd?: string;
  }
  const mkJob = (jobs: string, id: string, o: JobOpts): void => {
    const d = o.done ? path.join(jobs, 'done', id) : path.join(jobs, id);
    fs.mkdirSync(d, { recursive: true });
    const pid = process.pid;
    const rec = {
      id,
      pid,
      // A live job's recorded start matches the process; a dead/lost one's does not.
      proc_start: o.live ? procStart(pid) : '1',
      cwd: o.cwd ?? path.join(jobs, '..', 'gone', id),
      worktree: `MinSpecPro/${id}`,
      branch: o.branch,
    };
    fs.writeFileSync(path.join(d, 'job.json'), JSON.stringify(rec, null, 1));
    if (o.exited) fs.writeFileSync(path.join(d, 'exit'), '0\n');
  };

  const hold = (branch: string, jobsDir: string | null, extra: NodeJS.ProcessEnv = {}): string => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
    if (jobsDir === null) delete env.MINSPEC_RUNNER_JOBS_DIR;
    else env.MINSPEC_RUNNER_JOBS_DIR = jobsDir;
    return execFileSync('bash', [SCRIPT, '--runner-hold', branch], { encoding: 'utf-8', env }).trim();
  };

  it('a RUNNING job on the cos/* branch holds it (not remediated)', () => {
    const jobs = mkRunner();
    mkJob(jobs, 'mg1210-1208', { branch: 'cos/mg1210-1208', live: true });
    const out = hold('cos/mg1210-1208', jobs);
    expect(out).toMatch(/^yes: /);
    expect(out).toMatch(/mg1210-1208.*running/);
  });

  // rv-4363 finding 1: the runner never removes a job's worktree (reap moves only the
  // record), so 100+ leftover worktrees sit on their cos/* branches. A leftover worktree
  // is NOT a live job; holding on it would skip every stuck cos/* PR forever. Only the
  // producer's own job_state predicate (cos-runner-job.sh:165-170) decides "running".
  it.each([
    ['finished, unreaped (exit recorded, pid still alive)', { exited: true, live: true }],
    ['reaped (moved to done/)', { done: true, exited: true, live: true }],
    ['lost (no exit, process gone)', { live: false }],
  ])('a %s job whose leftover worktree still has the branch checked out does NOT hold it', (_l, o) => {
    const jobs = mkRunner();
    const wt = mkWorktree(jobs, 'a1', 'ref: refs/heads/cos/a1');
    mkJob(jobs, 'a1', { branch: 'cos/a1', cwd: wt, ...o });
    expect(hold('cos/a1', jobs)).toBe('no');
  });

  it('a RUNNING job holds its branch whether or not its worktree is on it', () => {
    const jobs = mkRunner();
    const wt = mkWorktree(jobs, 'a2', 'ref: refs/heads/main');
    mkJob(jobs, 'a2', { branch: 'cos/a2', live: true, cwd: wt });
    expect(hold('cos/a2', jobs)).toBe('yes: runner job a2 is running on cos/a2');
  });

  // rv-4363 finding 4: `IFS=$'\t' read` collapses an empty field, so an empty id shifted
  // pid/proc_start along and a live job read as not running (failing open).
  it('a RUNNING job with an empty id still holds (no field shift)', () => {
    const jobs = mkRunner();
    // writeRecord/procStart are defined in this describe; tests run after it is evaluated.
    const rec = { id: '', pid: process.pid, proc_start: procStart(process.pid), cwd: '', branch: 'cos/a3' };
    writeRecord(jobs, 'a3', JSON.stringify(rec, null, 1));
    const out = hold('cos/a3', jobs);
    expect(out).toMatch(/^yes: /);
    expect(out).toMatch(/is running on cos\/a3$/);
  });

  it('a record naming the branch that does not parse holds it, saying so (fail closed)', () => {
    const jobs = mkRunner();
    const f = writeRecord(jobs, 'a4', '{"id": "a4", "branch": "cos/a4", "pid": ');
    const out = hold('cos/a4', jobs);
    expect(out).toMatch(/^yes: /);
    expect(out).toContain(f);
  });

  it('no job for the branch -> free (remediated as an orphan)', () => {
    const jobs = mkRunner();
    mkJob(jobs, 'other', { branch: 'cos/other', live: true });
    expect(hold('cos/mg1210-1208', jobs)).toBe('no');
  });

  it('a finished job (exit recorded, even if its pid is still alive) -> free', () => {
    const jobs = mkRunner();
    mkJob(jobs, 'b1', { branch: 'cos/b1', exited: true, live: true });
    expect(hold('cos/b1', jobs)).toBe('no');
  });

  it('a reaped job (moved to done/) whose worktree is gone or on another branch -> free', () => {
    const jobs = mkRunner();
    mkJob(jobs, 'c1', { branch: 'cos/c1', done: true, exited: true, live: true });
    const wt = mkWorktree(jobs, 'c2', 'ref: refs/heads/main');
    mkJob(jobs, 'c2', { branch: 'cos/c2', done: true, exited: true, cwd: wt });
    expect(hold('cos/c1', jobs)).toBe('no');
    expect(hold('cos/c2', jobs)).toBe('no');
  });

  it('a lost job (no exit, its process gone) with no worktree left -> free', () => {
    const jobs = mkRunner();
    mkJob(jobs, 'd1', { branch: 'cos/d1', live: false });
    expect(hold('cos/d1', jobs)).toBe('no');
  });

  it('runner configured but its jobs dir missing -> held, naming the unreadable witness', () => {
    const jobs = path.join(mkRunner(), 'nope');
    const out = hold('cos/x', jobs);
    expect(out).toMatch(/^yes: /);
    expect(out).toContain(jobs);
  });

  it('runner configured but a matching job record is corrupt -> held (fail closed)', () => {
    const jobs = mkRunner();
    fs.mkdirSync(path.join(jobs, 'e1'));
    fs.writeFileSync(path.join(jobs, 'e1', 'job.json'), '{"branch": "cos/e1", ');
    const out = hold('cos/e1', jobs);
    expect(out).toMatch(/^yes: /);
    expect(out).toContain(path.join(jobs, 'e1', 'job.json'));
  });

  it('an unreaped job dir with no job.json yet (a job mid-start) -> held (fail closed)', () => {
    const jobs = mkRunner();
    fs.mkdirSync(path.join(jobs, 'f1'));
    const out = hold('cos/anything', jobs);
    expect(out).toMatch(/^yes: /);
    expect(out).toContain(path.join(jobs, 'f1'));
  });

  it('runner explicitly configured off (empty value) -> no runner, free', () => {
    expect(hold('cos/x', '')).toBe('no');
  });

  it.each(['agent/issue-1', 'fix/489-x', 'feat/thing', 'fix-886-x'])(
    'control: %s is never asked about the runner, even with a live job on it or an unreadable runner',
    (branch) => {
      const jobs = mkRunner();
      mkJob(jobs, 'g1', { branch, live: true });
      expect(hold(branch, jobs)).toBe('no');
      expect(hold(branch, path.join(jobs, 'nope'))).toBe('no');
    },
  );

  // ── Skeptic finding on 293e0a17: the reader was only checked against invented records ──
  // A fake /proc for the literal-stat cases (MINSPEC_PROC_DIR; default /proc).
  const mkProc = (jobs: string, pid: number | string, statLine: string): string => {
    const proc = path.join(jobs, '..', 'proc');
    fs.mkdirSync(path.join(proc, String(pid)), { recursive: true });
    fs.writeFileSync(path.join(proc, String(pid), 'stat'), `${statLine}\n`);
    return proc;
  };
  const writeRecord = (jobs: string, id: string, body: string, done = false): string => {
    const d = done ? path.join(jobs, 'done', id) : path.join(jobs, id);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'job.json'), body);
    return path.join(d, 'job.json');
  };
  // A stat line for comm "claude": field 22 (starttime) is 131123552, the real record's.
  const STAT_PLAIN =
    '2031377 (claude) S 2031300 2031377 2031377 0 -1 4194560 100 0 0 0 5 3 0 0 20 0 9 0 131123552 12345678 999 18446744073709551615';
  // A stat line whose comm holds spaces and parens: "(a (b) c)". The kernel's field 22
  // (starttime) is 55555555; a whitespace split (awk $22, what the producer records)
  // lands on field 20 (num_threads) instead, which is 3.
  const STAT_ODD =
    '777 (a (b) c) S 1 777 777 0 -1 4194560 100 0 0 0 5 3 0 0 20 0 3 0 55555555 12345678 999 18446744073709551615';

  it('control: the literal stat lines carry the field values the cases below assert', () => {
    // Checked with awk itself, the producer's own reader, not with a helper of the script.
    const awk22 = (line: string): string =>
      execFileSync('awk', ['{print $22}'], { input: `${line}\n`, encoding: 'utf-8' }).trim();
    expect(awk22(STAT_PLAIN)).toBe('131123552');
    expect(awk22(STAT_ODD)).toBe('3');
  });

  it.each([
    ['verbatim (compact)', (r: string) => r],
    ['as the producer writes it (json.dump indent=1)', (r: string) => JSON.stringify(JSON.parse(r), null, 1)],
  ])('PRODUCER-TRUE record, %s: a live job holds its cos branch', (_label, shape) => {
    const jobs = mkRunner();
    writeRecord(jobs, 'fix4363-1208', shape(COS_RUNNER_JOB_RECORD));
    const proc = mkProc(jobs, 2031377, STAT_PLAIN);
    const out = hold('cos/fix4363-1208', jobs, { MINSPEC_PROC_DIR: proc });
    expect(out).toBe('yes: runner job fix4363-1208 is running on cos/fix4363-1208');
  });

  it('producer agreement: a comm with spaces and parens reads field 22 the way awk $22 does', () => {
    // The producer recorded awk $22 ("3") for this process, and its own job_state calls it
    // running by recomputing the same. The reader must agree, or a live job reads as not
    // running and its branch is released (the push race, failing open).
    const jobs = mkRunner();
    const rec = { ...JSON.parse(COS_RUNNER_JOB_RECORD), id: 'odd1', pid: 777, proc_start: '3', branch: 'cos/odd1', cwd: path.join(jobs, '..', 'gone') };
    writeRecord(jobs, 'odd1', JSON.stringify(rec, null, 1));
    const proc = mkProc(jobs, 777, STAT_ODD);
    expect(hold('cos/odd1', jobs, { MINSPEC_PROC_DIR: proc })).toBe('yes: runner job odd1 is running on cos/odd1');
  });

  it('control: a recorded start the producer would never write (the kernel field, not awk $22) is not a live match', () => {
    const jobs = mkRunner();
    const rec = { ...JSON.parse(COS_RUNNER_JOB_RECORD), id: 'odd2', pid: 777, proc_start: '55555555', branch: 'cos/odd2', cwd: path.join(jobs, '..', 'gone') };
    writeRecord(jobs, 'odd2', JSON.stringify(rec, null, 1));
    const proc = mkProc(jobs, 777, STAT_ODD);
    expect(hold('cos/odd2', jobs, { MINSPEC_PROC_DIR: proc })).toBe('no');
  });

  it('control: the producer-true record, reaped and its worktree gone, holds nothing', () => {
    const jobs = mkRunner();
    const rec = { ...JSON.parse(COS_RUNNER_JOB_RECORD), cwd: path.join(jobs, '..', 'gone') };
    writeRecord(jobs, 'fix4363-1208', JSON.stringify(rec, null, 1), true);
    expect(hold('cos/fix4363-1208', jobs)).toBe('no');
    expect(hold('cos/other', jobs)).toBe('no');
  });

  // Schema drift: an UNREAPED record not in the producer's shape holds EVERY cos/* PR,
  // naming the record. Each case mutates the producer-true record one way.
  const base = (): Record<string, unknown> => JSON.parse(COS_RUNNER_JOB_RECORD);
  const drift: Array<[string, (r: Record<string, unknown>) => unknown]> = [
    ['branch key renamed', (r) => { r.git_branch = r.branch; delete r.branch; return r; }],
    ['branch key missing', (r) => { delete r.branch; return r; }],
    ['branch not a string', (r) => { r.branch = 5; return r; }],
    ['id missing', (r) => { delete r.id; return r; }],
    ['id not a string', (r) => { r.id = 7; return r; }],
    ['pid a string', (r) => { r.pid = '2031377'; return r; }],
    ['pid a path', (r) => { r.pid = '../self'; return r; }],
    ['pid fractional', (r) => { r.pid = 1.5; return r; }],
    ['pid negative', (r) => { r.pid = -1; return r; }],
    ['pid missing', (r) => { delete r.pid; return r; }],
    ['proc_start a number', (r) => { r.proc_start = 131123552; return r; }],
    ['proc_start empty', (r) => { r.proc_start = ''; return r; }],
    ['proc_start not digits', (r) => { r.proc_start = '13x'; return r; }],
    ['cwd missing', (r) => { delete r.cwd; return r; }],
    ['not an object', (r) => [r]],
  ];
  it.each(drift)('schema drift (%s) in an unreaped record holds every cos/* PR, naming the record', (_l, mutate) => {
    const jobs = mkRunner();
    const f = writeRecord(jobs, 'drift1', JSON.stringify(mutate(base()), null, 1));
    for (const b of ['cos/fix4363-1208', 'cos/unrelated', 'cos-x']) {
      const out = hold(b, jobs);
      expect(out).toMatch(/^yes: /);
      expect(out).toContain(f);
    }
  });

  it('schema drift in a REAPED record that names the branch holds that branch (renamed key never releases)', () => {
    const jobs = mkRunner();
    const r = base();
    r.git_branch = r.branch;
    delete r.branch;
    const f = writeRecord(jobs, 'fix4363-1208', JSON.stringify(r, null, 1), true);
    const out = hold('cos/fix4363-1208', jobs);
    expect(out).toMatch(/^yes: /);
    expect(out).toContain(f);
  });

  it('control: a damaged REAPED record that does not name the branch holds nothing else', () => {
    const jobs = mkRunner();
    writeRecord(jobs, 'old', '{"id": "old", "pid": "x"', true);
    expect(hold('cos/fix4363-1208', jobs)).toBe('no');
  });

  it('control: branch null (a job with no worktree) is in the producer shape and holds nothing', () => {
    const jobs = mkRunner();
    const r = { ...base(), branch: null, worktree: null, cwd: path.join(jobs, '..', 'gone') };
    writeRecord(jobs, 'nobranch', JSON.stringify(r, null, 1));
    expect(hold('cos/fix4363-1208', jobs)).toBe('no');
  });

  it.each(['agent/issue-1', 'fix/489-x', 'feat/thing', 'fix-886-x'])(
    'control: %s is unaffected by a drifted runner record',
    (branch) => {
      const jobs = mkRunner();
      writeRecord(jobs, 'drift2', JSON.stringify({ ...base(), branch: undefined, git_branch: branch }, null, 1));
      expect(hold(branch, jobs)).toBe('no');
    },
  );

  it('an internal command failing (jq absent) still prints one line and exits 0, holding', () => {
    const jobs = mkRunner();
    writeRecord(jobs, 'fix4363-1208', COS_RUNNER_JOB_RECORD);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'remediate-nojq-'));
    const noJq = pathWithoutTools(['jq'], process.env.PATH ?? '', scratch);
    // execFileSync throws on a non-zero exit, so returning at all proves exit 0.
    const out = hold('cos/fix4363-1208', jobs, { PATH: noJq });
    expect(out.split('\n')).toHaveLength(1);
    expect(out).toMatch(/^yes: /);
  });

  it('the drain wires the runner hold into the owner gate, for cos/* only, before classifying', () => {
    const code = fs.readFileSync(SCRIPT, 'utf-8');
    const gate = code.slice(code.indexOf('LIVE_NONSELF_CLAIM=no'), code.indexOf('ACTION=$(classify_pr'));
    expect(gate).toMatch(/RUNNER_HOLD=\$\(runner_hold "\$BRANCH"\)/);
    expect(gate).toMatch(/LIVE_NONSELF_CLAIM=yes/);
    // The issue-lease arm for agent/fix/feat branches is still there, unchanged.
    expect(gate).toMatch(/if \[\[ -n "\$ITEM" && "\$\{MINSPEC_CLAIM_OFF:-0\}" != "1" \]\]; then/);
  });
});
