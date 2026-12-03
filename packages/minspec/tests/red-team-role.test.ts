/**
 * T1 - feature (#129): the two reality-check lenses from docs/red-team-role-design.md §7.
 *   - scripts/roles/red-team.md ("find the bug") and scripts/roles/spec-defender.md
 *     ("defend the spec") are SEPARATE files (design §2: shared prompt text would defeat
 *     the decorrelation SPEC-016 FR-4 exists for).
 *   - review-approvable.sh accepts --role red-team / spec-defender and still rejects a typo.
 *   - Neither role file names an output schema (design §3: SPEC-016 OQ-1 stays open).
 *   - The merge-gating ai-review panel stays exactly reviewer/security/architect/skeptic
 *     (design §5: the lenses are advisory, never a merge voter).
 *
 * The prompt-text assertions prove each requirement is PRESENT in the prompt, not that a
 * model obeys it: model behaviour is not deterministically testable here.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

const ROOT = path.resolve(__dirname, '../../..');
const SCRIPTS = path.join(ROOT, 'scripts');
const REVIEW = path.join(SCRIPTS, 'review-approvable.sh');
const LENSES = ['red-team', 'spec-defender'] as const;

const roleText = (role: string) =>
  fs.readFileSync(path.join(SCRIPTS, 'roles', `${role}.md`), 'utf-8');

let tmp: string;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'red-team-role-'));
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Run review-approvable.sh with the reviewer stubbed (same seam as review-approvable.test.ts). */
function review(role: string): { stdout: string; stderr: string; status: number } {
  const doc = path.join(tmp, 'spec.md');
  fs.writeFileSync(doc, '---\nid: SPEC-999\ntype: requirements\nstatus: specifying\ntier: T3\n---\n\n# A spec\n');
  const envelope = JSON.stringify({
    result: 'stub review prose',
    structured_output: { verdict: 'pass', blocking: 0, summary: 'stub' },
  });
  try {
    const stdout = execFileSync('bash', [REVIEW, doc, '--role', role], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, REVIEW_APPROVABLE_REVIEWER_CMD: `printf '%s\\n' '${envelope}'` },
    });
    return { stdout, stderr: '', status: 0 };
  } catch (e: any) {
    return {
      stdout: (e.stdout ?? '').toString(),
      stderr: (e.stderr ?? '').toString(),
      status: e.status ?? 1,
    };
  }
}

describe('review-approvable.sh runs both lenses (#129, design §7 test 1)', () => {
  for (const role of LENSES) {
    it(`--role ${role} gets past role validation and reaches the reviewer`, () => {
      const r = review(role);
      expect(r.stderr).not.toContain('must be one of');
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('REVIEW_VERDICT_BEGIN');
    });
  }

  it('a typo (--role red-teem) still exits 1 with the "must be one of" message', () => {
    const r = review('red-teem');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('must be one of');
    expect(r.stdout).not.toContain('REVIEW_VERDICT_BEGIN');
  });
});

describe('role prompts meet the design contract (#129, design §4, test 2)', () => {
  for (const role of LENSES) {
    describe(role, () => {
      const body = roleText(role);

      it('P1: frames the caller envelope as untrusted DATA (DR-030)', () => {
        expect(body).toContain('UNTRUSTED DATA');
        expect(body).toContain('<untrusted_');
      });
      it('P2: honours an <exclusions> block and does not fail without one', () => {
        expect(body).toContain('<exclusions>');
        expect(body).toMatch(/do not fail for lack\s+of one/);
      });
      it('P4: evidence or drop', () => {
        expect(body).toContain('## Evidence or drop');
        expect(body).toContain('A finding with no anchor is dropped.');
      });
      it('P5: advisory only', () => {
        expect(body).toContain('advisory input to a human');
      });
      it('P6: keeps the ESCALATE clause', () => {
        expect(body).toContain('ESCALATE: <one-line reason>');
      });
      it('P7: has a Provenance section', () => {
        expect(body).toContain('## Provenance');
      });
      it('§3: names no output schema and defers to the caller', () => {
        expect(body).toContain('Return your verdict in the format the caller specifies.');
        expect(body).not.toMatch(/^##+ Output format/m);
        expect(body).not.toMatch(/REVIEW_VERDICT_BEGIN|structured_output|"verdict"\s*:/);
      });
    });
  }

  it('the lenses are separate prompts: neither file carries the other lens', () => {
    const red = roleText('red-team');
    const def = roleText('spec-defender');
    expect(red).not.toMatch(/defend or concede/i);
    expect(def).toMatch(/defend or concede/i);
    expect(red).not.toMatch(/Lens B/);
  });

  it('red-team aims at the four attack targets and cross-FR interaction', () => {
    const red = roleText('red-team');
    for (const s of [
      'Omitted risk',
      'Specific-but-wrong mitigation',
      'Unconsidered failure mode',
      'Missing alternative',
      'Cross-FR interaction',
    ]) {
      expect(red).toContain(s);
    }
    expect(red).toContain('assume the spec is incomplete');
  });

  it('spec-defender refuses a mention-only anchor as a defence (§2.1)', () => {
    const def = roleText('spec-defender');
    expect(def).toContain('`conceded`');
    expect(def).toMatch(/NOT defended because it merely \*mentions\* an anchor/);
  });
});

describe('the lenses stay off the merge panel (#129, design §5, test 3)', () => {
  it('ai-review.yml runs exactly reviewer, security, architect and skeptic', () => {
    const yml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ai-review.yml'), 'utf-8');
    const voters = new Set([...yml.matchAll(/^\s*run_voter\s+([a-z-]+)\s*&/gm)].map((m) => m[1]));
    expect([...voters].sort()).toEqual(['architect', 'reviewer', 'security', 'skeptic']);
  });

  it('review-branch.sh (the diff reviewer) does not gain the lenses', () => {
    const rb = fs.readFileSync(path.join(SCRIPTS, 'review-branch.sh'), 'utf-8');
    expect(rb).not.toMatch(/red-team|spec-defender/);
  });
});
