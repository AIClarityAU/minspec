/**
 * #1208 — the drain's dispatch fan-out.
 *
 * WHY THIS EXISTS: dispatch was a strictly serial walk, so backlog burn-down was
 * bounded by wall-clock rather than by quota. Widening it is only safe because
 * SPEC-044/DR-067 already built the concurrency invariants (per-item flock,
 * claim-unique worktree paths, PR-per-head CAS, D12 sequential gate) that the
 * serial loop simply never exercised.
 *
 * The risk the tests below guard is NOT "does bash spawn jobs" — it is that
 * widening the fan-out silently weakens the autocompact circuit-breaker. That
 * breaker has now caught a real systemic outage twice (#912, and again post-fix
 * per #1203), so its rule is tested directly rather than inferred from a live run.
 *
 * Serially the rule was "N CONSECUTIVE thrashed dispatches". Under fan-out
 * "consecutive" is ill-defined, so it becomes "the last N COMPLETIONS were all
 * thrash", ordered by completion. For width 1 the two are identical — that
 * equivalence is asserted below, because it is what makes the default path's
 * meaning provably unchanged.
 */

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { drainBaseEnv, useHostileAmbientDrainKnobs } from './helpers/drain-env';
import { useShellTimeout } from './helpers/shell-timeout';
import { GH_BOT_STUB_ENV } from './helpers/gh-bot-env';

// #1385 — this suite runs the real drain loop in bash; process startup scales with machine
// load, so the 5s default flakes (ENOENT/timeouts under a loaded box). Declared once at
// module scope so the intent is visible, not tuned per case.
useShellTimeout();

// Module scope: nothing in this file may depend on drain or quota knobs in the surrounding
// environment, so it runs with hostile ones planted there (#2574, helpers/drain-env.ts).
// Also closes #2583: before this, drain-concurrency.test.ts inherited `process.env` wholesale
// into its real `--once` cycles, so an ambient MINSPEC_DRAIN_QUEUE_LIMIT silently capped the
// "width 4 genuinely overlaps four real dispatches" case to fewer than 4.
useHostileAmbientDrainKnobs();

function findRepoRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, 'scripts')) && fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('repo root not found from ' + __dirname);
}
const DRAIN = path.join(findRepoRoot(), 'scripts', 'drain-inbox.sh');

/**
 * The width a test runs at is whatever that test passes, never whatever the
 * machine running the suite happens to export. The suite is routinely run INSIDE
 * a live drain (the dispatcher re-runs it as the merge gate), and that drain
 * exports its own MINSPEC_DRAIN_CONCURRENCY — so inheriting it made "defaults to
 * 1" assert the operator's setting instead of the script's default (#2369). Scrubs
 * every MINSPEC_DRAIN_ and MINSPEC_QUOTA_ knob, not just that one (#2583).
 */
function baseEnv(): NodeJS.ProcessEnv {
  return drainBaseEnv();
}

function sh(args: string[], env: NodeJS.ProcessEnv = {}): string {
  return execFileSync('bash', [DRAIN, ...args], {
    encoding: 'utf-8',
    env: { ...baseEnv(), ...env },
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

describe('#1208 dispatch fan-out — width validation', () => {
  it('defaults to 1, so parallelism is opt-in and never inherited', () => {
    expect(sh(['--concurrency'])).toBe('1');
  });

  it('honours an explicit width', () => {
    expect(sh(['--concurrency'], { MINSPEC_DRAIN_CONCURRENCY: '4' })).toBe('4');
  });

  it('caps the width rather than trusting an absurd value', () => {
    expect(sh(['--concurrency'], { MINSPEC_DRAIN_CONCURRENCY: '99' })).toBe('8');
  });

  it.each(['abc', '0', '-2', '2.5', ''])(
    'fails SAFE to 1 on malformed width %j (a silently-ignored knob would be a gate that lies)',
    (bad) => {
      expect(sh(['--concurrency'], { MINSPEC_DRAIN_CONCURRENCY: bad })).toBe('1');
    },
  );
});

describe('#1208 autocompact breaker — survives the widening', () => {
  const decide = (halt: string, csv: string) => sh(['--breaker-decide', halt, csv]);

  it('halts when the last N completions all thrashed', () => {
    expect(decide('3', '1,1,1')).toBe('halt');
    expect(decide('3', '0,0,1,1,1')).toBe('halt');
  });

  it('does not halt when a clean completion breaks the run', () => {
    expect(decide('3', '1,0,1,1')).toBe('continue');
    expect(decide('3', '1,1,0')).toBe('continue');
  });

  it('does not halt before N completions exist', () => {
    expect(decide('3', '1,1')).toBe('continue');
    expect(decide('3', '')).toBe('continue');
  });

  it('is disabled by halt=0 (the documented kill-switch)', () => {
    expect(decide('0', '1,1,1,1,1')).toBe('continue');
  });

  it('is EQUIVALENT to the old consecutive rule at width 1', () => {
    // Reference implementation of the pre-#1208 serial semantics.
    const consecutive = (halt: number, outcomes: number[]) => {
      let run = 0;
      for (const o of outcomes) {
        run = o === 1 ? run + 1 : 0;
        if (run >= halt) return 'halt';
      }
      return 'continue';
    };
    const cases = ['1,1,1', '1,0,1,1', '0,1,1,1', '1,1', '1,0,1,0,1', '1,1,0,1,1,1', '0,0,0'];
    for (const csv of cases) {
      const outcomes = csv.split(',').filter(Boolean).map(Number);
      // Serial replay: the breaker is consulted after every completion and stops
      // at the first halt, exactly as the loop does.
      let seen: number[] = [];
      let rolling = 'continue';
      for (const o of outcomes) {
        seen.push(o);
        if (decide('3', seen.join(',')) === 'halt') { rolling = 'halt'; break; }
      }
      expect(rolling, `rolling-window disagreed with consecutive on [${csv}]`)
        .toBe(consecutive(3, outcomes));
    }
  });
});

describe('#1208 fan-out drives the REAL loop', () => {
  // These drive `drain-inbox.sh --once` itself with a stubbed `gh` and a stubbed
  // dispatcher, rather than re-implementing the launch/reap shape in the test. A
  // test that replays its own idea of the algorithm proves only that the test is
  // self-consistent - it would stay green while the shipped loop was broken.
  interface Harness { dir: string; bin: string; log: (w: string) => string; flight: string; quota: string }

  function makeHarness(issues: number[], dispatchBody: string): Harness {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drain-conc-'));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(path.join(dir, 'root'), { recursive: true });
    // The stub answers ONLY the dispatch-queue query (`issue list --label agent-ready`).
    // It used to answer EVERY `issue list` with the test issues, so the Step-0
    // reconcilers saw them as `agent-running` claims and as `agent-done` issues with no
    // merged PR, and issued `gh issue edit` WRITES before dispatch ever began. A write
    // goes through gh-bot's identity check, which mints a token with whatever minter the
    // environment names; with a real host minter that is a network call, and with none
    // the cycle aborts, so the fan-out tests dispatched nothing (measured: peak 0, every
    // real-loop test red). Either way the outcome depended on the machine, not on the
    // fan-out under test (#1702). Every other label now reads as an empty queue, and
    // every call is recorded in gh.calls so the hermetic test below can prove it.
    fs.writeFileSync(path.join(bin, 'gh'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${path.join(dir, 'gh.calls')}"
if [[ "$1" == "issue" && "$2" == "list" ]]; then
  prev=""
  for a in "$@"; do
    if [[ "$prev" == "--label" && "$a" == "agent-ready" ]]; then printf '${issues.join('\\n')}\\n'; exit 0; fi
    prev="$a"
  done
fi
exit 0
`);
    // Identity ranker: keeps the queue order, so the real tsx ranker (a cold TypeScript
    // start plus a whole-workspace read, under a 180 s timeout, retried once) never runs.
    fs.writeFileSync(path.join(bin, 'rank.sh'), '#!/usr/bin/env bash\ncat\n');
    fs.writeFileSync(path.join(bin, 'dispatch.sh'), dispatchBody.replace(/__DIR__/g, dir));
    fs.chmodSync(path.join(bin, 'gh'), 0o755);
    fs.chmodSync(path.join(bin, 'rank.sh'), 0o755);
    fs.chmodSync(path.join(bin, 'dispatch.sh'), 0o755);
    const quota = path.join(dir, 'quota.json');
    // A FRESH, well-under-the-bar reading — never a missing file. The gate now fails
    // CLOSED on an absent/stale reading (#1775), so a missing file would defer every
    // cycle before dispatch even starts, and every test below would see zero dispatches.
    fs.writeFileSync(quota, JSON.stringify({
      used_percentage: 1,
      resets_at: Math.floor(Date.now() / 1000) + 3600,
      observed_at: Math.floor(Date.now() / 1000),
    }));
    return { dir, bin, log: (w) => path.join(dir, `log.${w}`), flight: path.join(dir, 'flight'), quota };
  }

  // MINSPEC_QUOTA_FILE must be isolated too, and pointed at the FRESH reading makeHarness
  // just wrote. The quota gate reads it before dispatching, so without this the suite
  // reads the machine's REAL ~/.claude/quota.json and its result depends on how much of
  // the human's 5h window happens to be spent: above the bar the drain correctly defers
  // and dispatches nothing, and the test fails with `expected +0 to be 1`. Caught exactly
  // that way at 95% used. Pointing at a file that does not exist would ALSO defer now
  // (#1775: a missing or stale reading fails CLOSED, never open), so these tests need a
  // real, current, low-usage reading to get the deterministic admit they need.
  // MINSPEC_DRAIN_LOCK must be isolated alongside MINSPEC_DRAIN_LOG. The drain is a
  // singleton keyed on that lock (drain-inbox.sh:110), so without the override these
  // tests contend with any real drain running on the machine — including the live
  // --auto one. The loser exits 0 at the singleton check BEFORE creating its log, and
  // the test then fails as `ENOENT: log.N`, which reads like a launch-loop bug rather
  // than a lock collision. Overriding LOG but not LOCK made the suite pass or fail
  // depending on whether another drain happened to be alive.
  // MINSPEC_DRAIN_RUN_DIR="" must be paired with MINSPEC_DRAIN_SELF_REFRESH=0. Before
  // #2238, drain-inbox.sh's `${MINSPEC_DRAIN_RUN_DIR:-/tmp/minspec-drain-run}` treated
  // an empty value the same as unset, so this "" silently fell back to
  // /tmp/minspec-drain-run — the LIVE drain's run dir on a machine running one — and
  // ensure_fresh_run_dir would `git reset --hard origin/main` that tree mid-flight.
  // The explicit SELF_REFRESH=0 here is belt-and-braces: it disables ensure_fresh_run_dir
  // outright regardless of how DRAIN_RUN_DIR's fallback is implemented.
  //
  // All of the above previously worked only because they were set as `VAR=val` prefixes
  // INSIDE the `bash -c` command string — execFileSync was given no `env:` at all, so it
  // inherited `process.env` wholesale, and every knob NOT named above (MINSPEC_DRAIN_
  // QUEUE_LIMIT chief among them, per #2583) leaked straight through into the real
  // `--once` cycle. Building the env explicitly from drainBaseEnv(), the same base the
  // other drain-*.test.ts files use, makes the result depend only on what this harness
  // sets, never on what happens to be exported around the test run.
  //
  // The remaining overrides make the cycle HERMETIC (#1702). Without them a cycle ran
  // host-dependent paths that are irrelevant to the fan-out: whatever App-token minter
  // the environment named, the real tsx issue ranker, the quota-reading refresh command,
  // and the shared-checkout sync. Each is load- and host-sensitive, and each spends the
  // cycle's budget before dispatch starts. The minter is pinned to the committed stub
  // (GH_BOT_STUB_ENV) rather than removed: with a stub minter a stray write is not
  // aborted inside gh-bot but reaches the gh stub, where gh.calls records it, so the
  // hermetic test below can see it.
  /** Run one real `--once` cycle at the given width and wait for the disowned loop. */
  function runCycle(h: Harness, width: string): { elapsedMs: number; log: string; flightAtExit: string } {
    const t0 = Date.now();
    const env: NodeJS.ProcessEnv = {
      ...drainBaseEnv(),
      PATH: `${h.bin}:${process.env.PATH}`,
      MINSPEC_DRAIN_DISPATCH: path.join(h.bin, 'dispatch.sh'),
      MINSPEC_DRAIN_CONCURRENCY: width,
      MINSPEC_DRAIN_RUN_DIR: '',
      MINSPEC_DRAIN_SELF_REFRESH: '0',
      MINSPEC_DRAIN_REMEDIATE_PRS: '0',
      MINSPEC_DRAIN_PRIMARY_ROOT: path.join(h.dir, 'root'),
      MINSPEC_DRAIN_LOG: h.log(width),
      MINSPEC_DRAIN_LOCK: path.join(h.dir, 'lock'),
      MINSPEC_QUOTA_FILE: h.quota,
      MINSPEC_QUOTA_REFRESH: '0',
      MINSPEC_DRAIN_GATED_FF: '0',
      MINSPEC_ISSUE_RANKER: path.join(h.bin, 'rank.sh'),
      ...GH_BOT_STUB_ENV,
    };
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    delete env.MINSPEC_GH_BOT_TOKEN_STAMP;
    // The wait is BOUNDED (#1666). An unbounded `kill -0` spin cannot fail, only hang:
    // if the spawned loop never exits (e.g. it is stuck behind something a foreign drain
    // holds), the spin runs in a child shell outside vitest's per-test timer and
    // `npm test` produces no output at all. A deadline turns that into a named failure.
    const deadlineSec = 60;
    let out: string;
    try {
      out = execFileSync('bash', ['-c', `
        pid=$(bash "${DRAIN}" --once 2>&1 | grep -oP 'PID \\K[0-9]+')
        end=$((SECONDS + ${deadlineSec}))
        while kill -0 "$pid" 2>/dev/null; do
          if (( SECONDS >= end )); then
            echo "drain loop PID $pid still alive after ${deadlineSec}s; drains on machine: $(pgrep -af 'drain-inbox.sh' | tr '\\n' ';')" >&2
            kill "$pid" 2>/dev/null
            exit 124
          fi
          sleep 0.05
        done
        if [[ -f "${h.flight}" ]]; then cat "${h.flight}"; fi
      `], {
        encoding: 'utf-8', env, stdio: ['ignore', 'pipe', 'pipe'],
        // Backstop outside the shell: kills bash itself if even the deadline logic wedges.
        timeout: (deadlineSec + 15) * 1000,
      });
    } catch (e) {
      const err = e as { stderr?: string; message: string };
      throw new Error(`drain --once cycle did not finish: ${err.stderr?.trim() || err.message}`);
    }
    // `out` is the flight record snapshotted the moment the drain process exited,
    // before any orphaned dispatch could append to it afterwards.
    return { elapsedMs: Date.now() - t0, log: fs.readFileSync(h.log(width), 'utf-8'), flightAtExit: out };
  }

  /** Peak simultaneous dispatches, reconstructed from timestamps the stub recorded. */
  function peakInFlight(h: Harness): number {
    if (!fs.existsSync(h.flight)) return 0;
    const ev = fs.readFileSync(h.flight, 'utf-8').trim().split('\n').filter(Boolean)
      .map((l) => l.split(' '))
      .filter((p) => p.length === 3)
      .map((p) => ({ t: Number(p[2]), d: p[0] === 'start' ? 1 : -1 }))
      .sort((a, b) => a.t - b.t);
    let cur = 0, mx = 0;
    for (const e of ev) { cur += e.d; mx = Math.max(mx, cur); }
    return mx;
  }

  const TIMED_STUB = `#!/usr/bin/env bash
echo "start $1 $(date +%s%N)" >> "__DIR__/flight"
sleep 0.5
echo "end $1 $(date +%s%N)" >> "__DIR__/flight"
echo "dispatched $1"
`;

  /**
   * The recorded gh calls that gh-bot.sh classifies as WRITES. The classifier is the
   * shipped one (`_gh_bot_is_write`, sourced, not re-implemented), so this list cannot
   * drift from the write vocabulary the runtime and the attribution guard share.
   */
  const GH_BOT = path.join(findRepoRoot(), 'scripts', 'lib', 'gh-bot.sh');
  function recordedWrites(h: Harness): string[] {
    const calls = path.join(h.dir, 'gh.calls');
    if (!fs.existsSync(calls)) return [];
    return execFileSync('bash', ['-c', `
      source "$1"
      while IFS= read -r line; do
        read -ra a <<< "$line"
        _gh_bot_is_write "\${a[@]}" && printf '%s\\n' "$line"
      done < "$2"
      exit 0
    `, 'x', GH_BOT, calls], { encoding: 'utf-8' }).split('\n').filter(Boolean);
  }

  it('a harness cycle stays hermetic: no GitHub write, no host ranker (#1702)', () => {
    // Part of the flake's mechanism was the harness reaching host-dependent paths. Pin it
    // shut: a cycle may only READ from the stub, and the dispatch order must come from the
    // identity ranker, not from a failed real ranker falling back to numeric order.
    const h = makeHarness([903, 901, 902], TIMED_STUB);
    const { log } = runCycle(h, '1');
    const writes = recordedWrites(h);
    expect(writes, `harness cycle issued GitHub writes:\n${writes.join('\n')}`).toEqual([]);
    expect(log).not.toContain('issue ranker FAILED');
    expect(log).not.toContain('gh-bot:');
    expect(log).toContain('dispatch order ranked by value (#2196): 901 902 903');
    fs.rmSync(h.dir, { recursive: true, force: true });
  }, 60000);

  // Width 1 keeps the timed stub: a loaded box only LENGTHENS each 0.5 s hold, which can
  // only make an unwanted overlap MORE visible, so load cannot turn this one red.
  it('width 1 dispatches strictly one at a time (default behaviour unchanged)', () => {
    const h = makeHarness([901, 902, 903], TIMED_STUB);
    const { log } = runCycle(h, '1');
    expect(peakInFlight(h)).toBe(1);
    expect(log).toContain('concurrency=1');
    expect(log).toContain('cycle done');
    fs.rmSync(h.dir, { recursive: true, force: true });
  }, 60000);

  // Overlap is proven by a BARRIER, not by a sleep (#1702). With a fixed 0.5 s sleep the
  // assertion held only if the drain launched all four jobs within 0.5 s of the first;
  // under a loaded suite each launch (a quota-gate read, mktemp, a fork) can take longer,
  // and once the first job finishes before the fourth starts the measured peak is 3, a
  // red that says nothing about the loop. Here every job records its start and then holds
  // until four starts are on record, so a correct loop reaches a peak of 4 as long as all
  // four launches land within one job's 20 s wait (400 polls of 0.05 s, about 40 times
  // the old 0.5 s margin). Load can still cause a false red, but only if the launches
  // spread past that window. A loop that never runs four at once never fills the
  // barrier: each job gives up at its deadline, the peak stays below 4, and the test fails.
  const BARRIER_STUB = (n: number) => `#!/usr/bin/env bash
echo "start $1 $(date +%s%N)" >> "__DIR__/flight"
for _ in $(seq 1 400); do
  (( $(grep -c '^start ' "__DIR__/flight") >= ${n} )) && break
  sleep 0.05
done
echo "end $1 $(date +%s%N)" >> "__DIR__/flight"
echo "dispatched $1"
`;

  it('width 4 genuinely overlaps four real dispatches', () => {
    const h = makeHarness([901, 902, 903, 904], BARRIER_STUB(4));
    const { log } = runCycle(h, '4');
    expect(peakInFlight(h)).toBe(4);
    expect(log).toContain('in flight: 4/4');
    fs.rmSync(h.dir, { recursive: true, force: true });
  }, 60000);

  it('a quota signal pauses the cycle at width 1 without dispatching the rest', () => {
    const h = makeHarness([901, 902, 903], `#!/usr/bin/env bash
echo "RAN $1"
[[ "$1" == "901" ]] && echo "Claude usage limit reached. Your limit will reset at 3pm."
`);
    const { log } = runCycle(h, '1');
    expect(log).toContain('usage-limit signal');
    expect(log).not.toContain('dispatching #903');
    fs.rmSync(h.dir, { recursive: true, force: true });
  }, 60000);

  it('a quota signal DRAINS in-flight work before pausing, never orphans it', () => {
    // An abandoned build would hold its SPEC-044 claim until the TTL lapsed and
    // leave its worktree behind, so the parallel path must stop LAUNCHING, not kill.
    //
    // The log line alone cannot prove that: a loop that killed or abandoned its in-flight
    // jobs could print "draining" all the same. So the proof is ordering-based (#1702):
    // every dispatch that STARTED must have recorded its END before the drain process
    // exited. #901 carries the signal; the others hold until #901 has ended and then
    // stay in flight a further 2 s, so a loop that stops waiting on the signal exits
    // with their end markers missing. A correct loop just waits; load cannot make it
    // red, it can only make it slower.
    const h = makeHarness([901, 902, 903, 904], `#!/usr/bin/env bash
echo "start $1 $(date +%s%N)" >> "__DIR__/flight"
echo "RAN $1"
if [[ "$1" == "901" ]]; then
  sleep 0.3
  echo "end $1 $(date +%s%N)" >> "__DIR__/flight"
  echo "Claude usage limit reached. Your limit will reset at 3pm."
  exit 0
fi
for _ in $(seq 1 400); do grep -q '^end 901 ' "__DIR__/flight" && break; sleep 0.05; done
sleep 2
echo "end $1 $(date +%s%N)" >> "__DIR__/flight"
`);
    const { log, flightAtExit } = runCycle(h, '2');
    expect(log).toMatch(/usage-limit signal.*draining \d+ in-flight/);
    const marks = flightAtExit.trim().split('\n').filter(Boolean).map((l) => l.split(' '));
    const started = marks.filter((m) => m[0] === 'start').map((m) => m[1]).sort();
    const ended = marks.filter((m) => m[0] === 'end').map((m) => m[1]).sort();
    expect(started.length, 'the signal arrived with nothing else in flight').toBeGreaterThan(1);
    expect(ended, 'a dispatch was still running when the drain exited (orphaned)').toEqual(started);
    fs.rmSync(h.dir, { recursive: true, force: true });
  }, 60000);
});
