#!/usr/bin/env bash
# drain-inbox.sh — dispatch all ready issues in background
#   ready = `agent-ready` (full build) OR `agent-ready-specify` (auto-buildable
#   T3/T4 — Specify phase only; DR-076 / #1169)
#
# Called from session-start.sh hook so inbox work piggybacks onto active
# sessions without blocking the user. Each issue is dispatched sequentially
# (not in parallel) to respect subscription quota.
#
# Two scheduling modes share ONE dispatch cycle (triage inbox → dispatch every
# resulting agent-ready issue → sweep open PRs and auto-remediate fixable problems
# such as ai-review:changes, failing CI checks, or a branch behind main):
#   • one-shot   — run the cycle once and exit (the original behaviour; still the
#                  default for a MANUAL `scripts/drain-inbox.sh` invocation).
#   • continuous — repeat the cycle on an interval for as long as the launching
#                  Claude session is alive, so newly-arriving agent-ready work is
#                  drained opportunistically (#239). This is the default for the
#                  hook's `--auto` path. It is NOT a daemon: the loop is tied to
#                  the session process and self-terminates when the session ends
#                  (see "Session-lifetime tie" below). It is also quota-aware
#                  (#609): a Claude usage-limit signal pauses the loop and backs
#                  off until the window resets, instead of hard-failing. Only the
#                  CLI's OWN limit line is a signal, and a fresh meter reading that
#                  contradicts it shortens the pause to a brief backoff (#2233).
#
# Usage:
#   scripts/drain-inbox.sh              # triage + dispatch ONCE now (manual)
#   scripts/drain-inbox.sh --dry-run    # report count, no dispatch
#   scripts/drain-inbox.sh --continuous # continuous loop, tied to THIS shell
#   scripts/drain-inbox.sh --once       # force a single cycle (opt out of loop)
#   scripts/drain-inbox.sh --enable-auto    # opt in: auto-drain every session start
#   scripts/drain-inbox.sh --disable-auto   # opt out
#   scripts/drain-inbox.sh --auto       # drain ONLY if opted in (the hook calls this)
#   scripts/drain-inbox.sh --pause      # idle the RUNNING loop at the next cycle boundary (#1187)
#   scripts/drain-inbox.sh --resume     # remove the marker; the loop resumes within one poll
#
# Testable decision seams (pure — no gh/git/claude; used by the loop + unit tests):
#   scripts/drain-inbox.sh --session-alive <pid>            # exit 0 alive / 1 gone
#   scripts/drain-inbox.sh --should-continue <pid> <epoch>  # exit 0 continue / 1 stop
#   scripts/drain-inbox.sh --self-drift <start-hash>        # exit 0 script differs from <start-hash> / 1 same (#3397)
#   scripts/drain-inbox.sh --paused                         # exit 0 paused / 1 not (#1187)
#   scripts/drain-inbox.sh --zai-key-note                   # where the z.ai key comes from (never its value; zaikey23)
#   scripts/drain-inbox.sh --unlaned    (<json on stdin)    # issue numbers carrying no lane label (#3355)
#   scripts/drain-inbox.sh --is-quota   (<text on stdin)    # exit 0 iff the CLI's OWN limit line is in it
#   scripts/drain-inbox.sh --resolve-session-pid            # print session anchor PID
#   scripts/drain-inbox.sh --quota-gate                     # exit 0 admit / 42 defer
#   scripts/drain-inbox.sh --quota-cap                      # "open|closed 7d U% vs C%; 5h U% vs C% | <gate>", 0 / 42
#   scripts/drain-inbox.sh --quota-sleep                    # secs to wait for the window
#   scripts/drain-inbox.sh --quota-signal-sleep [<streak>]  # "<secs> <verdict> <meter>" after a TEXT signal
#   scripts/drain-inbox.sh --quota-gate-sleep               # "<secs> <cleared|held> <meter>" after the gate deferred (#3466)
#
# Env knobs (all optional):
#   MINSPEC_DRAIN_CONTINUOUS=0     — force pure one-shot even on --auto/--continuous
#                                    (the "keep it a one-shot" opt-out).
#   MINSPEC_DRAIN_SPECIFY=0        — leave the `agent-ready-specify` queue alone: no
#                                    spec-writing dispatches (#2582). Triage, `agent-ready`
#                                    builds and pull request remediation carry on, and
#                                    each cycle says how many such issues it left.
#                                    Default 1. Anything else is read as 0, and said so.
#   MINSPEC_DRAIN_SPECIFY_MAX_HELD=10 — with spec-writing on, pause it for any cycle in
#                                    which this many or more of the drain's own PRs
#                                    (`agent/issue-*`) sit at `needs-human-review` (#2939).
#                                    An unreadable count pauses too. Anything but a whole
#                                    number is read as 0, and said so.
#   MINSPEC_DRAIN_SPECIFY_MAX_PENDING=40 — with spec-writing on, also pause it while this many
#                                    specs on main are `new` or `specifying` (#3344).
#   MINSPEC_DRAIN_INTERVAL=1200   — seconds between cycles (default 20 min).
#   MINSPEC_DRAIN_QUOTA_BACKOFF=1800 — seconds to pause after a quota signal (30 min).
#                  Now only a FALLBACK: when ~/.claude/quota.json carries a live
#                  reset time, the loop sleeps to that instead of guessing, or to
#                  the moment a ramped cap would next admit, whichever is sooner.
#   MINSPEC_QUOTA_FILE=~/.claude/quota.json — the published reading: how much of the 5h
#                                    window is used and when it resets, and the same
#                                    for the weekly window when the producer sees it.
#   The admission cap, one per window (#2514). The gate holds at or above the cap, and
#   it is asked before every cycle and before every dispatch in it (#2573). A cap that
#   is SET is fixed. Left unset, which is the default, it RAMPS toward the reset:
#       cap = min(100, max(floor, 100 - rate x time left to that window's reset))
#   so the drain leaves headroom early in a window and uses what is left near its end.
#   MINSPEC_QUOTA_ADMIT_PCT=<n>    — 5h window: a fixed cap of n%.
#   MINSPEC_QUOTA_ADMIT_PCT_7D=<n> — weekly window: the same. 0 holds every reading that
#                                    reports that window, which is how a drain has been
#                                    paused. It is not a complete pause: a reading with
#                                    no weekly figure is judged on the 5h window alone,
#                                    and the verdict says when that happened (#2586).
#   MINSPEC_QUOTA_RAMP_FLOOR=60    — 5h ramp: the cap never goes below this.
#   MINSPEC_QUOTA_RAMP_PER_HOUR=8  — 5h ramp: % held back per hour still to run
#                                    (60 until five hours are left, 92 with one left).
#   MINSPEC_QUOTA_RAMP_FLOOR_7D=60 — weekly ramp: its floor.
#   MINSPEC_QUOTA_RAMP_PER_DAY_7D=10 — weekly ramp: % held back per day still to run
#                                    (60 until four days are left, 80 at two, 90 at
#                                    one, 95 at twelve hours, over 99 in the last hour).
#                                    A reading with no usable reset time gets the floor.
#                                    Any of the six that is not a whole number holds
#                                    everything and says which, rather than guess a cap.
#   MINSPEC_QUOTA_BOOST_FILE=<primary>/.git/minspec/drain-quota-boost — a time-bounded
#                                    RAISE of a ramped cap (in72), read at every judgment,
#                                    so no restart is needed and none is needed to end it:
#                                        until=2026-10-29T17:00:00Z
#                                        cap_7d=100
#                                        cap_5h=100
#                                    Until that moment a ramped cap is max(ramp, cap_*);
#                                    from it on, the ramp alone, with nobody acting. It
#                                    never lowers a cap and never moves a fixed one. A file
#                                    that cannot be read or parsed, or whose `until` is more
#                                    than 8 days off, is ignored and the line says so.
#                                    The same file may also hold the weekly cap AT a figure
#                                    (in81), for a reserve the ramp would otherwise spend in
#                                    the last hours of the week:
#                                        ceiling_7d=95
#                                    Until `until` a ramped or boosted weekly cap is
#                                    min(that cap, ceiling_7d); from it on, gone like the
#                                    boost. It never raises a cap and never moves a fixed
#                                    one. `until` and `ceiling_7d` alone is a valid file.
#   MINSPEC_QUOTA_STALE_SEC=900    — ignore a reading older than this (fails CLOSED — defers).
#   MINSPEC_QUOTA_BOOTSTRAP_ADMITS=3 — admits granted while NO reading has EVER existed,
#                                    before the gate refuses outright (#1775 bootstrap
#                                    carve-out; see quota_gate). 0 disables bootstrap
#                                    entirely (pure fail-closed on every unknown).
#   MINSPEC_QUOTA_CONTRADICTED_BACKOFF=60 — the short rest after a usage-limit TEXT signal
#                                    that a fresh meter reading contradicts (#2233), in
#                                    place of the sleep to the published reset.
#   MINSPEC_QUOTA_CONTRADICT_MAX=1 — how many signals IN A ROW the meter may contradict
#                                    before the drain stops believing it and fails closed
#                                    (a cap the meter cannot see), until a cycle completes
#                                    cleanly. 0 disables the veto.
#   MINSPEC_DRAIN_POLL=30          — session-liveness poll granularity while waiting.
#   MINSPEC_DRAIN_WALL_JUMP_SLACK=60 — seconds a wait chunk may overrun on the WALL clock
#                                    before the loop logs it as a suspend/freeze (#3064).
#   MINSPEC_DRAIN_PAUSE_FILE       — pause marker (default <primary>/.minspec/drain-pause).
#                                    Present => the loop finishes the cycle in flight, then
#                                    idle-polls instead of starting the next; removed =>
#                                    resumes within one POLL. Absent/unreadable = not paused.
#   MINSPEC_DRAIN_MAX_LIFETIME=28800 — hard wall-clock cap on a loop (8 h backstop).
#   MINSPEC_DRAIN_MAX_FAILURES=3   — stop after N consecutive non-quota cycle errors.
#   MINSPEC_SESSION_PID=<pid>      — explicit session anchor (else auto-resolved).
#   MINSPEC_DRAIN_SELF_REFRESH=0   — run the pipeline in place from SCRIPT_DIR
#                                    instead of a self-synced run dir (#773 opt-out).
#   MINSPEC_DRAIN_GATED_FF=0       — disable the presence-gated sync step ENTIRELY
#                                    (DR-065): the early return precedes the fetch, so
#                                    neither the dormant-checkout fast-forward NOR the
#                                    read-only origin fetch runs.
#   MINSPEC_DRAIN_DELEGATED_APPROVAL=0 — skip Step 0b, recording delegated approvals for
#                                    merged content (#2981, DR-108). On by default.
#   MINSPEC_DRAIN_DELEGATED_APPROVAL_MAX=5 — approval PRs opened per cycle at most.
#   MINSPEC_DRAIN_RUN_DIR=<path>   — where the self-synced run-dir worktree lives
#                                    (default /tmp/minspec-drain-run). Set to "" (not
#                                    just unset) to explicitly disable self-refresh —
#                                    an empty value is honoured, not defaulted.
#
# Opt-in is the once-off permission gate (#239): set it once with --enable-auto,
# then the session-start hook drains automatically thereafter. The pref lives in
# .minspec/auto-drain (gitignored — machine-local, never inherited by teammates).
#
# ── Session-lifetime tie (how the continuous loop dies WITH the session) ──────
# The loop runs in a backgrounded, `disown`ed subshell so it outlives the fast
# session-start hook (the hook must return immediately, it cannot block on a
# long-running loop). `disown` means no SIGHUP reaches it, and being reparented
# to init keeps it running — so it is NOT killed for free. What makes it die with
# the session is an EXPLICIT liveness poll, not process-tree luck:
#   1. Before forking, the FOREGROUND resolves SESSION_PID — the Claude Code
#      session process, which is an ancestor of this hook and lives exactly as
#      long as the session (normal close, crash, or kill all end it). Matched by
#      comm=claude OR by the versioned per-release binary every current install
#      runs as (comm is just the version number there, e.g. "2.1.283" — matched
#      via its args/exe path instead; #2215). Resolution walks up from $PPID; it
#      must happen in the foreground while that ancestry is still intact (after
#      the fork+disown the loop is reparented and $PPID no longer points at the
#      session). When the walk finds no Claude ancestor it falls back to $PPID
#      and the banner says so, instead of printing a bare pid that looks just as
#      plausible as a real match.
#   2. The disowned loop polls `kill -0 $SESSION_PID` every MINSPEC_DRAIN_POLL
#      seconds (both between cycles and before each cycle). When the session
#      process is gone the poll fails and the loop exits within one poll interval.
#      => no orphaned daemon survives the session.
#   3. Backstop: a hard MINSPEC_DRAIN_MAX_LIFETIME cap bounds the loop even in the
#      pathological case where the anchor PID is stale/reused, so termination is
#      GUARANTEED, never merely best-effort.
#
# Pause, and what a restart costs (#1187):
#   * Pause: `--pause` writes the marker, `--resume` removes it. It is read every
#     POLL and at the top of each iteration, so it takes effect BETWEEN cycles: a cycle
#     in flight is never interrupted, and the loop's lock, session tie and lifetime cap
#     stay in force while it idles. `--disable-auto` is different: it only changes what
#     the NEXT session start does and does not touch a loop that is already running.
#   * SIGTERM (e.g. a container stop): the loop logs "stopping on SIGTERM",
#     TERMs any child it started, removes its lock and exits 143. (SIGINT is not
#     trapped: bash cannot trap a signal a backgrounded non-interactive shell inherits as
#     ignored, and nothing delivers one to a detached loop.) Waits run
#     as `sleep & wait`, so the signal is handled at once there; a foreground command
#     in a cycle delays the handler until it returns.
#   * Recovery contract: drain state lives in GitHub labels and work-item leases, not in
#     the loop. A killed drain therefore loses only the in-flight dispatch (its lease
#     lapses on its TTL, and is released at once when the dispatch's own EXIT trap ran),
#     and the next session-start hook restarts the loop.

set -euo pipefail

REPO="AIClarityAU/minspec"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# The pure seam quota_publish_wall delegates reset-time parsing to (#1062).
GUARD="${SCRIPT_DIR}/../.github/scripts/ai-review-guard.js"
# The reconcilers below write to GitHub (close, remove-label, add-label). Those are
# AGENT writes, so they must carry the App identity rather than the human's — a write
# made as the human auto-subscribes them to the thread forever and makes the audit
# trail record a person as having done what the drain did (minspec#995, #1355). Arming
# the wrapper once here covers every `gh` call in the process: reads pass through
# untouched, and the first WRITE mints a bot token or aborts.
# shellcheck source=scripts/lib/gh-bot.sh
source "${SCRIPT_DIR}/lib/gh-bot.sh"
gh_bot_init
# launcher_worktree_git, for sync_shared_checkouts: git in a checkout an agent may have
# been in, by the repository's own record of it (#1203).
# shellcheck source=scripts/lib/agent-worktree.sh
source "${SCRIPT_DIR}/lib/agent-worktree.sh"
# Env-overridable for the same reason as MINSPEC_DRAIN_PRIMARY_ROOT below: the
# #1208 concurrency harness points it at a hermetic stub so the fan-out can be
# proven to actually overlap without launching real build agents.
DISPATCH="${MINSPEC_DRAIN_DISPATCH:-${SCRIPT_DIR}/dispatch-issue.sh}"
# Env-overridable for the same reason as DISPATCH above and REMEDIATE below: with no
# seam, a hermetic test that lists an inbox issue runs the real triager, which launches
# claude. Only a test has a use for it (#2582: "triage still runs with spec-writing off").
# The issue ranker is looked for beside TRIAGE (run_cycle), so a test that sets this
# sets MINSPEC_ISSUE_RANKER as well, or gets the loud numeric-order fallback.
TRIAGE="${MINSPEC_DRAIN_TRIAGE:-${SCRIPT_DIR}/triage-inbox.sh}"
# Env-overridable like DISPATCH, so a hermetic test can drive the PR sweep through a
# stub rather than the real remediator (#2233: the 18:11 false pause was on this path).
REMEDIATE="${MINSPEC_DRAIN_REMEDIATE:-${SCRIPT_DIR}/remediate-pr.sh}"
# The opt-in is per REPOSITORY, not per checkout (#2715): every session starts in a
# worktree (rule #8), and the pref file is gitignored, so a per-checkout path meant
# only the primary checkout ever saw "on" and the drain never restarted. Resolve the
# pref beside the repo's common git dir (the primary checkout root), falling back to
# this checkout's root when not in a git repo or the common dir is not a `.git`.
_checkout_root="$(cd "${SCRIPT_DIR}/.." && pwd)"
_common_dir="$(git -C "$SCRIPT_DIR" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"  # swallow-ok: not a git repo / old git → falls back to this checkout's root
if [[ -n "$_common_dir" && "$(basename "$_common_dir")" == ".git" ]]; then
  PREF_ROOT="$(dirname "$_common_dir")"
else
  PREF_ROOT="$_checkout_root"
fi
PREF_FILE="${PREF_ROOT}/.minspec/auto-drain"
unset _checkout_root _common_dir
DRY_RUN=false
CONTINUOUS=false
# Default lock/log paths; env-overridable so hermetic tests can point them at a
# temp dir instead of the shared /tmp file (behaviour is identical otherwise).
LOCK="${MINSPEC_DRAIN_LOCK:-/tmp/minspec-drain-inbox.lock}"
PAUSE_FILE="${MINSPEC_DRAIN_PAUSE_FILE:-${PREF_ROOT}/.minspec/drain-pause}"
LOG="${MINSPEC_DRAIN_LOG:-/tmp/minspec-drain-inbox.log}"

# ── Self-refreshing run directory (#773) ─────────────────────────────────────
# The drain is launched from the SHARED primary checkout, which goes stale as main
# advances (rule #8 forbids pulling it) — and auto-merge makes main advance faster.
# The old behaviour self-TERMINATED on staleness (rc 43 → loop exit), so the drain
# died and auto-fix/dispatch never ran. Instead, each cycle runs the pipeline
# scripts from a DEDICATED worktree hard-synced to origin/main: fresh by
# construction, self-healing, and NEVER touching the primary's HEAD/working tree
# (rule #8). Overridable for tests; opt out with MINSPEC_DRAIN_SELF_REFRESH=0.
# NOTE the unset-only default (`-`, not `:-`): an explicitly EMPTY
# MINSPEC_DRAIN_RUN_DIR="" must stay empty so the `[[ -z "$DRAIN_RUN_DIR" ]]` guard
# in ensure_fresh_run_dir below can actually fire and disable self-refresh (#2238).
# With `:-` an empty value was indistinguishable from unset, so it silently fell
# back to /tmp/minspec-drain-run — the LIVE drain's run dir — and a test setting
# it to "" without also passing MINSPEC_DRAIN_SELF_REFRESH=0 would hard-reset that
# live tree instead of getting the "self-refresh disabled" behaviour its warning
# text claimed.
DRAIN_RUN_DIR="${MINSPEC_DRAIN_RUN_DIR-/tmp/minspec-drain-run}"
# The repository's PRIMARY checkout (its main worktree) - NOT the checkout this script
# runs from, which is a linked worktree when a session starts the drain (#4221). When
# git cannot say, it is PRIMARY_ROOT_UNKNOWN, never this checkout. Env-overridable so the FR-14 parity harness (and unit tests)
# can point it at a hermetic fixture without a full git clone.
# shellcheck source=scripts/lib/primary-root.sh
source "${SCRIPT_DIR}/lib/primary-root.sh"
PRIMARY_ROOT="${MINSPEC_DRAIN_PRIMARY_ROOT:-$(resolve_primary_root "$SCRIPT_DIR" || printf '%s' "$PRIMARY_ROOT_UNKNOWN")}"

# short_sha: 7-char display of a SHA, but a non-SHA sentinel (norun/noorigin) is
# printed whole - truncating it to "noorigi" read as a mangled SHA (#2006).
short_sha() {
  if [[ "$1" =~ ^[0-9a-f]{40,64}$ ]]; then printf '%s' "${1:0:7}"; else printf '<unresolved:%s>' "$1"; fi
}

# assert_primary_is_worktree: PRIMARY_ROOT is used as a git repo throughout. If it
# is not one, every `git -C "$PRIMARY_ROOT" rev-parse origin/main` fails and the
# #773 freshness comparison can never succeed - a configuration error, so say so
# loudly (once per call) instead of hiding it behind a sentinel (#2006). Returns 1
# when it is not a work tree; callers keep their fail-safe fallback.
assert_primary_is_worktree() {
  if [[ "$(git -C "$PRIMARY_ROOT" rev-parse --is-inside-work-tree 2>/dev/null)" == "true" ]]; then
    return 0
  fi
  echo "[drain] ERROR: PRIMARY_ROOT ($PRIMARY_ROOT) is not a git work tree - configuration error (check MINSPEC_DRAIN_PRIMARY_ROOT / the script's checkout). The origin/main freshness check cannot succeed until fixed (#2006)." >&2
  return 1
}

# ── Continuous-loop tunables (env-overridable) ───────────────────────────────
INTERVAL="${MINSPEC_DRAIN_INTERVAL:-1200}"           # 20 min between cycles
QUOTA_BACKOFF="${MINSPEC_DRAIN_QUOTA_BACKOFF:-1800}"  # 30 min pause on a quota hit
POLL="${MINSPEC_DRAIN_POLL:-30}"                     # liveness-poll granularity
WALL_JUMP_SLACK="${MINSPEC_DRAIN_WALL_JUMP_SLACK:-60}" # wall-clock overrun that is logged (#3064)
[[ "$WALL_JUMP_SLACK" =~ ^[0-9]+$ ]] || WALL_JUMP_SLACK=60
MAX_LIFETIME="${MINSPEC_DRAIN_MAX_LIFETIME:-28800}"  # 8 h hard cap (backstop)
MAX_CONSEC_FAIL="${MINSPEC_DRAIN_MAX_FAILURES:-3}"   # stop after N straight errors

# ── 5-hour quota window: admission control against a DEADLINE ────────────────
# The statusline publishes {used_percentage, resets_at, observed_at} to
# ~/.claude/quota.json on every render. We consume it to answer one question
# before spending anything: is there enough window left to finish a cycle?
#
# The failure this prevents is NOT "a cycle gets interrupted mid-flight". It is a
# cycle ADMITTED into a window too small to finish, which then dies having spent
# everything and produced nothing. Measured instance: a two-agent fan-out started
# near the wall burned 317,898 tokens across 111 tool calls and returned nothing.
#
# Deliberately a DEADLINE, never a paused/unpaused flag. A flag needs someone to
# clear it, which needs a resume signal, which is read on the very channel the
# pause is meant to gate — so it is acted on after the condition already flipped
# (the loop tries to pause exactly when it should be resuming). An epoch needs
# nobody: we compare `now` to resets_at right here, at the moment it matters, and
# the gate opens because time passed. There is no resume path to get wrong.
#
# Fails CLOSED on every unknown — missing, stale, unparseable, or no jq (#1775,
# reversing this gate's original fail-OPEN design). A reading we do not have
# must never read as permission to spend a build agent's quota; it always
# names WHICH unknown, because a silent throttle is indistinguishable from a
# quiet week (constitution invariant 2: no silent gate).
#
# The one carve-out is BOOTSTRAP, not fail-open: a machine that has NEVER once
# produced a reading is a different state from one whose signal went missing or
# stale, because the only reactive producer for a headless/VS Code machine
# (quota_publish_wall, below) fires from INSIDE a dispatch that fail-closed
# would otherwise prevent from ever running — a permanent deadlock, not caution.
# See QUOTA_BOOTSTRAP_ADMITS and quota_gate's "no reading" arm for the small,
# explicit, one-time allowance and its worst case.
QUOTA_FILE="${MINSPEC_QUOTA_FILE:-$HOME/.claude/quota.json}"
# ── The cap: how much of a window the drain may use (#2514) ──────────────────
# One cap per window, and the gate holds at or above it. Each is in one of two modes,
# chosen by whether its knob is SET:
#
#   fixed    MINSPEC_QUOTA_ADMIT_PCT (5h) / MINSPEC_QUOTA_ADMIT_PCT_7D (weekly) is set:
#            that number is the cap, whatever the clock says. 0 holds every reading
#            that reports the window.
#   ramped   it is unset (the default): the cap is 100% less a reserve that shrinks as
#            the window's reset approaches, and never below a floor.
#
# A fixed cap forces a bad choice, and #2514 records both halves of it. Left at the old
# defaults (90 and 95) the drain spent the week's headroom early, and the founder hit
# the weekly wall a day before the reset. Capped at a flat 60 by hand, it strands 40%
# of the window at every reset unless someone remembers to lift it. The reserve does
# what a person does without thinking: careful while the reset is days away, generous
# in the last hours, when anything unspent is about to be lost anyway.
#
# The two windows are independent and the weekly one can bind FIRST: it is invisible
# in the 5h reading, and 5h at 30% while 7d sits at 61% is a real observed state.
#
# An EMPTY knob is the same as an unset one (`:-`), so a window can be put back on the
# ramp by clearing its variable. 0 is a cap like any other: it holds at 0% used.
QUOTA_ADMIT_PCT="${MINSPEC_QUOTA_ADMIT_PCT:-}"            # 5h: the fixed cap, if any
QUOTA_ADMIT_PCT_7D="${MINSPEC_QUOTA_ADMIT_PCT_7D:-}"      # weekly: the fixed cap, if any
QUOTA_RAMP_FLOOR="${MINSPEC_QUOTA_RAMP_FLOOR:-60}"        # 5h ramp: never below this %
QUOTA_RAMP_PER_HOUR="${MINSPEC_QUOTA_RAMP_PER_HOUR:-8}"   # 5h ramp: % held back per hour left
QUOTA_RAMP_FLOOR_7D="${MINSPEC_QUOTA_RAMP_FLOOR_7D:-60}"  # weekly ramp: never below this %
QUOTA_RAMP_PER_DAY_7D="${MINSPEC_QUOTA_RAMP_PER_DAY_7D:-10}"  # weekly ramp: % held back per day left
# The boost (in72): a raise with an end date, kept outside the working tree so it never
# dirties the primary checkout and outlives a container restart. Loaded fresh at every
# judgment by _quota_boost_load; _quota_cap applies it. The file's ceiling (in81) is the
# opposite move with the same end date.
QUOTA_BOOST_FILE="${MINSPEC_QUOTA_BOOST_FILE:-${PREF_ROOT}/.git/minspec/drain-quota-boost}"
QUOTA_BOOST_MAX_AHEAD=691200   # 8 days: a weekly window and a day of slack, no further
QBOOST_5H=""; QBOOST_7D=""; QBOOST_CEIL_7D=""; QBOOST_UNTIL=""; QBOOST_LEFT=0; QBOOST_NOTE=""
QUOTA_STALE_SEC="${MINSPEC_QUOTA_STALE_SEC:-900}"    # older reading proves nothing
QUOTA_SLEEP_MAX="${MINSPEC_QUOTA_SLEEP_MAX:-21600}"  # 6 h clamp vs a corrupt epoch
QUOTA_SLEEP_MIN="${MINSPEC_QUOTA_SLEEP_MIN:-60}"     # never spin
QUOTA_SLEEP_MARGIN="${MINSPEC_QUOTA_SLEEP_MARGIN:-15}"  # settle past the boundary

# ── Refreshing the witness, not just reading it (#1859) ─────────────────────
# The reading's only producers are INTERACTIVE surfaces (a rendering statusline), so
# a headless drain could never satisfy QUOTA_STALE_SEC on its own: INTERVAL (1200s)
# and QUOTA_BACKOFF (1800s) both EXCEED that 900s limit, so every wake read a value
# that had aged out during the sleep. The gate then failed closed, correctly, and
# held forever — autonomy gated on a witness that only exists while a human watches.
# Measured 2026-09-09: the file was 49h stale while holding "3% used".
#
# So the drain refreshes before it consults. Freshness becomes a property of the
# CHECK rather than of who happened to be looking.
QUOTA_REFRESH="${MINSPEC_QUOTA_REFRESH:-1}"          # 0 disables (e.g. in tests)
QUOTA_REFRESH_CMD="${MINSPEC_QUOTA_REFRESH_CMD:-python3 $HOME/.claude/scripts/cos.py quota --refresh}"
QUOTA_REFRESH_TIMEOUT="${MINSPEC_QUOTA_REFRESH_TIMEOUT:-60}"
# Don't re-observe a reading that is still comfortably fresh. Half the staleness
# limit keeps every wake inside the window without hammering the producer.
QUOTA_REFRESH_MIN_AGE="${MINSPEC_QUOTA_REFRESH_MIN_AGE:-$(( QUOTA_STALE_SEC / 2 ))}"

# The bootstrap allowance (see quota_gate's "no reading" arm, below). Default 3
# matches this file's other small-and-bounded defaults (MAX_CONSEC_FAIL, the
# autocompact ac_halt) — not a magic number, a reused convention. Sidecar
# defaults next to QUOTA_FILE so it inherits the same per-environment isolation
# (tests point MINSPEC_QUOTA_FILE at a fresh tmp dir; production writes beside
# ~/.claude/quota.json, which is already writable by the statusline).
QUOTA_BOOTSTRAP_ADMITS="${MINSPEC_QUOTA_BOOTSTRAP_ADMITS:-3}"
QUOTA_BOOTSTRAP_FILE="${MINSPEC_QUOTA_BOOTSTRAP_FILE:-${QUOTA_FILE}.bootstrap}"
# The value graduation pins the sidecar at, taken ONCE, here. The readers
# (_quota_meter_admits, quota_cap_line) run quota_gate with QUOTA_BOOTSTRAP_ADMITS=0 so
# that one ask spends no admit, and graduation used to write that same variable: a
# reader on a real reading therefore re-pinned the sidecar at 0, and the next ask with
# no reading was handed a fresh blind allowance (in41, reproduced 2026-10-22). The
# per-ask allowance and the pin are two values; they now have two names.
QUOTA_BOOTSTRAP_PIN="$QUOTA_BOOTSTRAP_ADMITS"

# ── A text signal is one witness; the meter is the second (#2233) ─────────────
# A usage-limit line in a child's output used to force the pause AND its length on
# its own: quota_sleep_secs then slept to the 5h resets_at whenever that lay in the
# future, never reading the percentage beside it. Measured 2026-09-30: a false match
# slept 17061s on a reading of 5h 0% / 7d 26%, observed 861s earlier.
#
# So the meter now gets a vote before the long sleep. When a FRESH reading shows room
# in every window it can see (exactly the readings quota_gate would admit on), the
# signal is contradicted: the drain says so and rests QUOTA_CONTRADICTED_BACKOFF
# instead. A stale or missing reading cannot contradict anything, so it keeps the old
# behaviour and fails closed.
#
# The veto is BOUNDED. A cap the meter does not report (a per-model limit, say) walls
# every launch while the meter keeps reading low, and each such launch strands an
# issue. So after QUOTA_CONTRADICT_MAX contradicted signals in a row, the drain stops
# believing the meter and fails closed to the published reset, and it stays that way
# until a cycle completes cleanly. A meter-blind cap therefore costs QUOTA_CONTRADICT_MAX
# extra launches in all, not per long sleep: after that the drain probes it exactly as
# it did before #2233, once per sleep.
QUOTA_CONTRADICTED_BACKOFF="${MINSPEC_QUOTA_CONTRADICTED_BACKOFF:-$QUOTA_SLEEP_MIN}"
QUOTA_CONTRADICT_MAX="${MINSPEC_QUOTA_CONTRADICT_MAX:-1}"
# Loop state, not configuration. QUOTA_PAUSE_CAUSE says what made run_cycle return 42:
# `gate` (quota_gate itself deferred, so the meter already said hold) or `signal` (a
# child's text alone). QUOTA_CONTRADICTED_STREAK counts contradicted signals since the
# last clean cycle.
QUOTA_PAUSE_CAUSE=""
# 1 once any child's usage-limit TEXT was seen this cycle, whatever QUOTA_PAUSE_CAUSE says: the
# cause keeps an earlier `gate` (the `:-signal` assignments never overwrite it), so on its own
# it cannot tell a gate hold from a gate hold PLUS a real limit notice. Reset at cycle start.
QUOTA_TEXT_SEEN=0
QUOTA_CONTRADICTED_STREAK=0
# Neither configuration nor loop state: where _quota_cap and _quota_admit_wait leave
# their answers. They are asked some twenty times in a row when the gate works out how
# long a hold will last, so they set these instead of printing, which would cost a fork
# per ask.
QCAP_TENTHS=0      # the cap in force, in tenths of a percent
QCAP_MODE=""       # fixed | ramped | boosted | ceiling
QWAIT_SECS=0       # seconds until that cap would admit the usage asked about
QWAIT_WHY=""       # ramp (it admits before the reset) | ceiling (it admits when the boost
                   # file's ceiling ends, before the reset) | reset (it does not)
# What the last quota_gate judged, per window, for quota_cap_line (in41). Empty means
# that window was not judged: the gate held before reaching it, or it was not reported.
QG_USED7=""; QG_CAP7=""; QG_MODE7=""   # weekly: used %, cap in tenths, QCAP_MODE
QG_USED5=""; QG_CAP5=""; QG_MODE5=""   # 5h: the same, or QG_USED5=reset when it has turned over

# Dispatch fan-out (#1208). Default 1 = the historical strictly-sequential walk,
# byte-for-byte: parallelism is OPT-IN, never inherited. >1 dispatches up to N
# issues concurrently, which is what turns spare quota into backlog throughput —
# wall-clock, not budget, is the binding constraint on a serial drain.
#
# Safe because SPEC-044/DR-067 already built the concurrency invariants and the
# serial loop simply never exercised them: a per-item flock (D11/FR-11),
# claim-unique worktree paths ${BASE}/issue-N-<sessionId> (D11/INV-7, the fix for
# the R7 shared-directory corruption), the PR-per-head CAS, and the D12 sequential
# gate where at-most-one-merge across time actually rests. A racer that loses any
# of those stands down cleanly (exit 0) rather than colliding.
#
# NOT solved here, and deliberately so: two queued issues that touch the SAME file
# still produce competing PRs, because each agent branches from origin/main and
# cannot see an unmerged sibling. That is true serially too (it is just slower to
# hit), so it is tracked separately rather than pretended away — keep the default
# at 1 until same-file serialisation exists, and de-duplicate the queue first.
# (The host drain service defaults to 8 instead: DR-114.)
# (assigned below, once _validated_concurrency is defined)

# ── Pure decision helpers (no gh/git/claude — safe to unit-test in isolation) ──

# _validated_concurrency <raw>: echo a usable fan-out width. A malformed or absurd
# value FAILS SAFE to 1 and says so on stderr — a silently-ignored knob would be a
# gate that lies about what it is doing. Capped at 8: past that the box, not the
# model, is the bottleneck, and every extra racer multiplies worktree disk churn.
_validated_concurrency() {
  local raw="${1-}"
  if [[ ! "$raw" =~ ^[1-9][0-9]*$ ]]; then
    [[ -n "$raw" && "$raw" != "1" ]] && \
      echo "[drain] WARNING: MINSPEC_DRAIN_CONCURRENCY='${raw}' is not a positive integer — falling back to 1." >&2
    echo 1; return 0
  fi
  if (( raw > 8 )); then
    echo "[drain] WARNING: MINSPEC_DRAIN_CONCURRENCY=${raw} exceeds the cap of 8 — using 8." >&2
    echo 8; return 0
  fi
  echo "$raw"
}

# _breaker_decide <halt> <outcomes-csv>: the autocompact circuit-breaker, made a
# pure function so concurrency cannot quietly weaken it (#912/#1203 — it has now
# caught a REAL systemic outage twice, so it must stay honest).
#
# Serially the rule was "N consecutive thrashed dispatches". Under fan-out
# "consecutive" is ill-defined, so the rule becomes "the last N COMPLETIONS were
# all thrash", ordered by completion. For width 1 the two are identical, which is
# why the default path keeps exactly its old meaning. Outcomes are `1` (thrash) /
# `0` (not), oldest first. halt=0 disables the breaker.
_breaker_decide() {
  local halt="${1:-3}" csv="${2-}"
  [[ "$halt" == "0" ]] && { echo continue; return 0; }
  local -a o=(); IFS=',' read -r -a o <<<"$csv"
  local n=${#o[@]}
  (( n < halt )) && { echo continue; return 0; }
  local i
  for (( i = n - halt; i < n; i++ )); do
    [[ "${o[$i]}" == "1" ]] || { echo continue; return 0; }
  done
  echo halt
}

# ── Did a dispatch start anything? (#2641) ────────────────────────────────────
# The dispatcher exits 0 both when it ran a build and when it declined to start one: the
# issue is not dispatchable any more, or another session owns it. The queue limit is a
# budget of builds, so run_cycle has to tell the two apart. It could not, and counted a
# refusal as a dispatch: with the top of the ranking refused, every slot of the limit
# went to a refusal on every cycle, and the drain started nothing for 8.5 hours while
# logging "cycle done" (#2641).
#
# So run_cycle ASKS (MINSPEC_DISPATCH_OUTCOME_STATUS=1 on the dispatcher's own command),
# and the dispatcher answers with its exit status. These two numbers are the dispatcher's
# DISPATCH_RC_DECLINED and DISPATCH_RC_STARTED, and a test holds the two files to them.
#
# The exit status is the ONLY thing read. Nothing is written down between the two
# processes, so there is nothing for a dispatched agent to write: the first version of
# this used a file named in the environment, and an agent could find the name
# (/proc/<pid>/environ of the dispatcher) and mark its own build "not started", which
# gave the slot back and let a cycle run past its limit. Nor is the dispatcher's output
# read for this: agent prose travels on it (#2233). A status is also never stale. It is
# what `wait` returns for the process this cycle launched for this issue.
_DISPATCH_RC_DECLINED=75
_DISPATCH_RC_STARTED=76
# The dispatcher's own first `gh` call got a 401, before any claim (#3176). Told by status
# alone, never by the dispatcher's output, which carries the build agent's prose (#2233).
_DISPATCH_RC_AUTH_FAILED=78
# The dispatcher's build was killed at its time bound while the quota meter said the window
# was closed (#1713). A quota pause, never a failure: a build that waits out a usage limit
# prints no notice for the text classifier, so the dispatcher answers by status.
_DISPATCH_RC_QUOTA_PAUSED=79

# _dispatch_own_status <dispatcher's status> [<status of each later stage>...]
# Prints the one status to judge a dispatch by, from the PIPESTATUS of
# `dispatcher | tee [| sed]`. That is the dispatcher's own status when every later stage
# succeeded, and 1 otherwise: a capture that failed is a failed dispatch, as it always
# was under `pipefail`, and it must never pass for an answer the dispatcher did not give.
# No status at all, or one that is not a number, is 1 for the same reason.
_dispatch_own_status() {
  local own="${1-}" s
  [[ "$own" =~ ^[0-9]+$ ]] || { printf '1'; return 0; }
  shift
  for s in "$@"; do
    [[ "$s" == "0" ]] || { printf '1'; return 0; }
  done
  printf '%s' "$own"
}

# _dispatch_outcome <status>: what one finished dispatch came to.
#
#   declined     the dispatcher refused the issue before starting anything.
#   started      it won its claim, and ended as it used to end on exit 0.
#   unanswered   exit 0 and NO answer: a dispatcher from before the question, an exit in
#                it that nobody taught to answer, or a question that never reached it.
#   failed       any other status.
#
# `unanswered` is its own outcome because the two things that read this want opposite
# defaults from it, and folding it into either neighbour gets one of them wrong:
#
#   the queue limit     counts it. Unknown is treated as spent, so a missing answer can
#                       never make a cycle launch more than its limit.
#   "did anything run"  does NOT count it. Unknown is not evidence of work. The first
#                       version of this read it as a dispatch that ran, and a cycle of
#                       refusals that left no answer ended "cycle done." again.
_dispatch_outcome() {
  case "${1-}" in
    "$_DISPATCH_RC_DECLINED") printf 'declined' ;;
    "$_DISPATCH_RC_STARTED")  printf 'started' ;;
    "$_DISPATCH_RC_QUOTA_PAUSED") printf 'quota' ;;
    0)                        printf 'unanswered' ;;
    *)                        printf 'failed' ;;
  esac
}

# _dispatch_auth_failed <status>: did the dispatcher say, by its own exit status, that its
# first `gh` call got a 401? That is a `failed` outcome like any other for every count; this
# only marks the one the cycle can act on (#3176). The status is the dispatcher's own
# (_dispatch_own_status), so nothing the build agent writes can produce it.
_dispatch_auth_failed() {
  [[ "${1-}" == "$_DISPATCH_RC_AUTH_FAILED" ]]
}

DISPATCH_CONCURRENCY="$(_validated_concurrency "${MINSPEC_DRAIN_CONCURRENCY:-1}")"

# ── Is the Claude CLI itself saying it hit a limit? (#2233) ───────────────────
# The drain classifies a child's ENTIRE `2>&1` stream, and most of that stream is not
# the CLI talking. It carries the issue title (dispatch-issue.sh echoes it), git's
# `HEAD is now at <sha> <subject>`, git's diffstat, and the model's own prose. This
# used to go through ai-review-guard.js's isQuotaExhaustion, a content regex for text
# the harness wrote: a bare `quota`, `429`, `rate limit`, `too many requests`. Fed
# this stream it paused the drain three times on 2026-09-30 (an issue title, a commit
# subject, an agent quoting `too many requests`) while the meter read 5h 0%.
#
# review-branch.sh solved the same bug (#1131, #1155) in its quota_failure, which
# judges the reviewer's stderr loosely and its stdout only with the strict variant.
# The drain cannot split streams that way: dispatch-issue.sh and remediate-pr.sh have
# already merged the CLI's two streams into their own output before the drain sees it. What survives the merge is
# the SHAPE of the CLI's notice. The CLI prints it as a line of its own, starting at
# column 0, in a small closed set of forms. The drain's own echoes always put a prefix
# in front of any text they carry. So this matches the CLI's lines, anchored, and
# nothing else.
#
# The forms, so the next reader can re-derive them rather than trust this list:
#   * `You've hit your <limit>` / `You've reached your <limit>`: the current CLI builds
#     every wall line with one function (`You've hit your ${limitName}${reset}`) and
#     classifies its OWN messages by that prefix (Claude Code 2.1.283's wall-prefix
#     list). #1785's .agent.log, the one genuine wall on 2026-09-30, is exactly
#       You've hit your session limit · resets 11:20am (Australia/Sydney)
#   * The rest of that list, the CLI's refusals on usage or entitlement grounds: `You're
#     out of usage credits|extra usage`, `Your org is out of usage`, `Your seat type
#     doesn't include …`, `Your usage allocation has been disabled …`, `Your group's usage
#     limit is set to $0`, `Fable … requires usage credits.`, `This service is disabled
#     for your org`. Some never reset on their own, and they pause the drain anyway: a
#     drain that keeps launching into a refusal strands one issue per launch, while a
#     paused one probes once per sleep (see the bounded veto below).
#   * `Claude AI usage limit reached|<epoch>`, `Claude usage limit reached. Your limit
#     will reset at 3pm.`, `5-hour limit reached ∙ resets 3pm`: older CLIs.
#   * `API Error: 429 …` / `API Error: 529 Overloaded…` / `API Error: Request rejected
#     (429) · …` / `Repeated 529 Overloaded errors` / `<model> is experiencing high
#     load…`: the CLI's rate-limit and overload lines. Transient, NOT-your-code, so
#     they pause too, as they always have.
# Deliberately absent: the CLI's WARNINGS (`You've used 90% of your …`, `You're close
# to …`, `Approaching …`) and its switch-over notices (`You're now using usage credits
# …`). The run carries on past those, so they are not a wall. New launches in that
# state are quota_gate's job, and it defers them from the meter reading.
#
# This departs, deliberately, from SPEC-074 (dispatch quota classification, approved).
# Its FR-1 and AC-6 assume the dispatch log and this drain's input are harness-only
# text, to be classified by ai-review-guard.js's isQuotaExhaustion, and they pin the
# dispatch check to "the SAME function" as this drain's is_quota. #2233 refuted that
# premise, because both carry agent prose. Do not "fix" this back to isQuotaExhaustion:
# that restores the false pauses above. Amending SPEC-074 is a founder decision, tracked
# in #2237. When SPEC-074 is built, dispatch can share this one matcher through the pure
# seam `drain-inbox.sh --is-quota`.
#
# Two exclusions that the anchor alone would miss. A line inside a markdown code
# fence is quoted content: the CLI never fences its notice, and when this was written
# (2026-09-30) a scan of this machine's session transcripts found exactly one
# model-authored line in these forms, which was a fenced quote.
# Fences are PAIRED in order, and only a closed pair fences anything. An unclosed
# fence (a first run's prose cut off mid-block, say) must not hide the retry's genuine
# wall printed after it, which toggling on every fence line would do. A CR ends a
# line, as it does on a terminal, so a CRLF stream still matches.
#
# Honest limit: an UNFENCED column-0 copy of a CLI line in model prose still matches.
# That residue is what the meter check (quota_signal_sleep_decision) is for.
_quota_notice_forms=(
  "You've (hit|reached) your ([^ ]+ ){0,4}(limit|budget)([^a-z]|\$)"
  "You're out of (usage credits|extra usage)"
  "Your org is out of usage"
  "Your seat type doesn't include (usage|extra usage)"
  "Your usage allocation has been disabled by your admin"
  "Your group's usage limit is set to \\\$0"
  "Fable( [A-Za-z0-9.]+){0,4} requires usage credits"
  "This service is disabled for your org"
  "Claude (AI )?usage limit reached"
  "([0-9]+-hour|session|weekly|daily|opus|sonnet|opus weekly|sonnet weekly) limit reached"
  "API Error: (429|529)([^0-9]|\$)"
  "API Error: Request rejected \\(429\\)"
  "API Error: Server is temporarily limiting requests"
  "(API Error: )?Repeated 529 Overloaded"
  "(Opus|Sonnet|Haiku|Fable)( [0-9.]+)? is experiencing high load"
)
QUOTA_NOTICE_RE="^($(IFS='|'; printf '%s' "${_quota_notice_forms[*]}"))"
unset _quota_notice_forms

# quota_notice_lines: print the lines of stdin that are the CLI's own limit notice;
# exit 0 iff there is at least one. LC_ALL=C and `grep -a` so a stray invalid byte in
# a capture can never turn the answer into "Binary file matches".
quota_notice_lines() {
  LC_ALL=C tr '\r' '\n' \
    | LC_ALL=C awk '
        { line[NR] = $0; if ($0 ~ /^ ? ? ?(```|~~~)/) fence[++nf] = NR }
        END {
          for (i = 1; i + 1 <= nf; i += 2) for (j = fence[i]; j <= fence[i + 1]; j++) quoted[j] = 1
          for (k = 1; k <= NR; k++) if (!(k in quoted)) print line[k]
        }' \
    | LC_ALL=C grep -aiE -- "$QUOTA_NOTICE_RE"
}

# is_quota: read a child's combined output on stdin; exit 0 iff the Claude CLI itself
# reported a usage limit, rate limit or overload in it. Content that merely MENTIONS
# one (an issue title, a commit subject, an agent's prose) is not a signal (#2233).
is_quota() {
  quota_notice_lines >/dev/null
}

# session_alive <pid>: exit 0 while the session process is alive, 1 once it is
# gone. `kill -0` sends no signal — it only probes existence/permission.
session_alive() { kill -0 "${1:?session_alive needs a pid}" 2>/dev/null; }

# ── Session-presence reader (SPEC-026 FR-4 / the sync gate) ────────────────────
# These shell constants MUST equal presence.ts HEARTBEAT_SECS / STALE_SECS
# (SPEC-026 FR-3/FR-14). threshold = 4 × heartbeat. Change BOTH or neither — the
# golden-fixture parity test (FR-14 family) fails on drift.
PRESENCE_HEARTBEAT_SECS=30                 # MUST equal presence.ts HEARTBEAT_SECS
PRESENCE_STALE_SECS=120                    # MUST equal presence.ts STALE_SECS (= 4 × PRESENCE_HEARTBEAT_SECS)
SESSIONS_DIR_REL=".minspec/sessions"

# checkout_occupied <checkout_root>
#   exit 0 → OCCUPIED (fail-safe): caller stays fetch-only.
#   exit 1 → PROVABLY DORMANT: caller may fast-forward.
# Sets the global OCCUPIED_REASON to why it answered "occupied" (empty when dormant),
# naming the session record where one decided it (#4234). Report-only: the verdict
# never depends on it.
# Mirrors presence.ts isCheckoutOccupied EXACTLY (jq-free, grep/sed per the FR-12
# hook idiom; parses the atomic pretty-printed records, one field per line).
# FAIL-SAFE: missing dir / empty / unreadable / unparseable / date/kill error ⇒
# exit 0. Positive dormancy = (≥1 LIVE record ANYWHERE) AND (0 live records for
# this root). "Nobody demonstrably live" is treated as occupied, not ff-able.
# Each session writes into ITS OWN worktree's .minspec/sessions/ (presence.ts
# writeHeartbeat), NOT the primary's — so BOTH conditions scan EVERY worktree's own
# sessions dir. Reading only PRIMARY_ROOT would miss a live on-main sibling and ff
# a live tree (PR #846). Enumerate worktrees via `git worktree list --porcelain`;
# ALWAYS include PRIMARY_ROOT; dedup by canonical path; git failure ⇒ just primary.
checkout_occupied() {
  local target now f body wt seen pid seen_epoch age wt_canon root sdir wt_line p pcanon
  local live_total=0 claims=0 claim=""
  OCCUPIED_REASON=""
  local -a roots=() files=()
  local seen_roots=" "
  target="$(readlink -m -- "${1:?checkout_occupied needs a root}" 2>/dev/null || echo "$1")"
  now="$(date -u +%s 2>/dev/null)" || { OCCUPIED_REASON="could not read the clock"; return 0; }

  # Collect every worktree root (canonical, deduped), ALWAYS including PRIMARY_ROOT.
  while IFS= read -r wt_line; do
    p="${wt_line#worktree }"
    [[ -n "$p" ]] || continue
    pcanon="$(readlink -m -- "$p" 2>/dev/null || echo "$p")"
    [[ "$seen_roots" == *" $pcanon "* ]] && continue
    seen_roots+="$pcanon "
    roots+=( "$pcanon" )
  done < <(git -C "$PRIMARY_ROOT" worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p')
  pcanon="$(readlink -m -- "$PRIMARY_ROOT" 2>/dev/null || echo "$PRIMARY_ROOT")"
  [[ "$seen_roots" == *" $pcanon "* ]] || roots+=( "$pcanon" )   # ALWAYS include primary

  # Gather *.session.json across EVERY worktree's own sessions dir.
  shopt -s nullglob
  for root in "${roots[@]}"; do
    sdir="${root}/${SESSIONS_DIR_REL}"
    [[ -d "$sdir" ]] || continue
    files+=( "$sdir"/*.session.json )
  done
  shopt -u nullglob
  (( ${#files[@]} > 0 )) || { OCCUPIED_REASON="no session record in any worktree, so dormancy cannot be proved"; return 0; }   # no records anywhere ⇒ occupied

  for f in "${files[@]}"; do
    body="$(cat "$f" 2>/dev/null)" || { OCCUPIED_REASON="unreadable session record $f"; return 0; }
    wt="$(  sed -n 's/.*"worktreeRoot"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' <<<"$body" | head -n1)"
    seen="$(sed -n 's/.*"lastSeen"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p'     <<<"$body" | head -n1)"
    pid="$( sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p'      <<<"$body" | head -n1)"
    [[ -n "$wt" && -n "$seen" && -n "$pid" ]] || { OCCUPIED_REASON="malformed session record $f"; return 0; }      # malformed ⇒ occupied
    seen_epoch="$(date -u -d "$seen" +%s 2>/dev/null)" || { OCCUPIED_REASON="unparseable lastSeen in session record $f"; return 0; }
    [[ -n "$seen_epoch" ]] || { OCCUPIED_REASON="unparseable lastSeen in session record $f"; return 0; }
    age=$(( now - seen_epoch ))
    (( age < PRESENCE_STALE_SECS )) || continue                # stale ⇒ dead
    kill -0 "$pid" 2>/dev/null      || continue                # pid gone ⇒ dead
    live_total=$(( live_total + 1 ))
    wt_canon="$(readlink -m -- "$wt" 2>/dev/null || echo "$wt")"
    if [[ "$wt_canon" == "$target" ]]; then
      claims=$(( claims + 1 ))
      [[ -n "$claim" ]] || claim="$f (pid ${pid}, lastSeen ${seen})"
    fi
  done
  (( live_total > 0 )) || { OCCUPIED_REASON="no live session record anywhere, so dormancy cannot be proved"; return 0; }     # nobody demonstrably live ⇒ occupied
  (( claims == 0 )) && return 1        # dormant → safe to ff
  OCCUPIED_REASON="claimed by ${claims} live session record(s), first: ${claim}"
  return 0                             # a live peer claims it ⇒ occupied
}

# report_parked_primary <root> <branch> <origin_ref> (#1901). G1/G4 refuse to move a
# primary that is off the default branch — exactly the state that needs moving — so that
# skip is made LOUD instead: one line per cycle on stderr (never deduplicated), naming the
# repo, the branch, whether work is stranded on it, and the one command that returns it.
# Report-only: the tree-level HEAD move stays a human act (DR-065).
# Stranded asks one question: would merging HEAD into <origin_ref> change its tree?
# `git merge-tree --write-tree` answers it in the object store alone (it may add
# unreferenced objects there; it moves no ref, index or working tree):
#   same tree → no; another tree → yes (a deletion, mode change or binary counts too);
#   anything else → unknown: a conflict, unrelated histories, an unreadable HEAD or ref,
#   a git too old for --write-tree (before 2.38), or an empty answer.
# Not a two-dot diff: that counts lines <origin_ref> edited after the fork as this
# branch's work. NEVER `git cherry`, which is blind to squash merges. Only committed work
# is judged; uncommitted changes are not looked at, and the line says so.
# Detached HEAD is reported as "(detached)", a HEAD git could not read as "(unknown)".
report_parked_primary() {
  local root="$1" branch="$2" origin_ref="$3" origin_tree merged_tree ahead stranded="unknown"
  [[ "$branch" == "HEAD" ]] && branch="(detached)"
  [[ -z "$branch" ]] && branch="(unknown)"
  ahead="$(launcher_worktree_git "$PRIMARY_ROOT" "$root" rev-list --count "${origin_ref}..HEAD" 2>/dev/null)" || ahead="?"
  if origin_tree="$(launcher_worktree_git "$PRIMARY_ROOT" "$root" rev-parse --verify -q "${origin_ref}^{tree}" 2>/dev/null)" \
     && merged_tree="$(launcher_worktree_git "$PRIMARY_ROOT" "$root" merge-tree --write-tree --no-messages "$origin_ref" HEAD 2>/dev/null)" \
     && [[ -n "$origin_tree" && -n "$merged_tree" ]]; then
    if [[ "$merged_tree" == "$origin_tree" ]]; then stranded="no"; else stranded="yes"; fi
  fi
  echo "[drain] WARNING: PARKED PRIMARY $root is on '${branch}', not ${origin_ref#origin/} — the drain will not move it (G1). Stranded work: ${stranded} (${ahead} commit(s) ahead of ${origin_ref}; committed work only, judged by whether merging it would change ${origin_ref}, not git cherry). Return it with: git -C '$root' switch ${origin_ref#origin/}" >&2
}

# report_stale_skip <root> <origin_ref> <guard> <reason> (#4234). One line when a guard
# holds back a checkout that is behind <origin_ref>, so a stale checkout can be explained
# from the drain log. Silent when it is not behind. A count git cannot give is reported
# as "unknown", never taken to mean current. Report-only.
report_stale_skip() {
  local root="$1" origin_ref="$2" guard="$3" reason="$4" behind
  behind="$(launcher_worktree_git "$PRIMARY_ROOT" "$root" rev-list --count "HEAD..${origin_ref}" 2>/dev/null)" || behind="unknown"
  [[ "$behind" == "0" ]] && return 0
  echo "[drain] SKIPPED stale checkout $root (behind ${origin_ref} by ${behind:-unknown} commit(s)) — ${guard}: ${reason}" >&2
}

# sync_shared_checkouts (#168 / DR-051 §4a; reconciles "keep checkouts current"
# with rule #8 "never mutate a live session's tree"). For EACH checkout git tracks,
# ff to origin/<default> ONLY when ALL hold; else fetch-only:
#   G1 on the default branch (HEAD == main) — never touch a feature-branch WIP tree
#   G2 content-clean (`git status --porcelain` empty) — no WIP to stomp
#   G3 NOT presence-occupied (checkout_occupied → exit 1: provably dormant)
#   G4 a TRUE fast-forward (HEAD is an ancestor of origin/<default>) — never a
#      merge commit, never reset/rebase (no commit/WIP loss).
# Fetch is read-only (never moves HEAD) ⇒ always safe, runs unconditionally.
# FAIL-SAFE: any doubt (occupied / dirty / off-main / diverged / git error) ⇒
# fetch-only. A guard that holds back a checkout behind origin/<default> says so
# (report_stale_skip; a parked primary has its own line). Skipped ff ⇒ stale checkout (harmless, retried); wrong ff ⇒ live-WIP
# corruption (unrecoverable). Kill-switch MINSPEC_DRAIN_GATED_FF=0.
sync_shared_checkouts() {
  [[ "${MINSPEC_DRAIN_GATED_FF:-1}" == "0" ]] && return 0
  local db origin_ref root head_sha origin_sha base cur_branch dirty
  # `|| true` inside the substitution: under `set -euo pipefail` an unset origin/HEAD
  # makes symbolic-ref exit 128, which would otherwise abort the whole drain.
  db="$(git -C "$PRIMARY_ROOT" symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null | sed 's#^origin/##' || true)"  # swallow-ok: the next line defaults empty to main via ${db:-main}, so a failed lookup and an unset origin/HEAD land on the same correct default
  db="${db:-main}"                                   # origin/HEAD often unset locally → main
  origin_ref="origin/${db}"
  if [[ "$PRIMARY_ROOT" == "$PRIMARY_ROOT_UNKNOWN" ]]; then
    echo "[drain] WARNING: the primary checkout is unknown (git named no main worktree) - shared checkouts not synced (#4221)." >&2
    return 0
  fi
  # GIT_TERMINAL_PROMPT=0: this loop is disowned/background — a checkout without
  # cached credentials must fail fast, never block the cycle on a hidden prompt.
  GIT_TERMINAL_PROMPT=0 git -C "$PRIMARY_ROOT" fetch origin "$db" -q 2>/dev/null || true   # read-only; safe on occupied trees
  origin_sha="$(git -C "$PRIMARY_ROOT" rev-parse "$origin_ref" 2>/dev/null)" || return 0
  [[ -n "$origin_sha" ]] || return 0

  # The real primary is git's first worktree record, never PRIMARY_ROOT: that is only the
  # checkout the script runs from, which is a linked worktree when a session starts the
  # drain (#1901, Refs #4221). Empty on a git failure, so nothing is reported.
  local real_primary
  real_primary="$(git -C "$PRIMARY_ROOT" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p')" || real_primary=""
  git -C "$PRIMARY_ROOT" worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p' \
  | while IFS= read -r root; do
      [[ -n "$root" && -d "$root" ]] || continue
      # never touch the drain's own detached run-dir (hard-reset elsewhere)
      [[ "$(readlink -m -- "$root" 2>/dev/null)" == "$(readlink -m -- "$DRAIN_RUN_DIR" 2>/dev/null)" ]] && continue
      # Every checkout the repository lists is visited, and some are worktrees an agent
      # was given. So git is never asked through "$root"'s own `.git` file, which says
      # whatever was last written to it: launcher_worktree_git takes the git directory
      # from THIS repository's record of the worktree and the hooks from this tree
      # (lib/agent-worktree.sh, #1203). A root with no such record is skipped.
      launcher_worktree_git_dir "$PRIMARY_ROOT" "$root" >/dev/null || continue
      cur_branch="$(launcher_worktree_git "$PRIMARY_ROOT" "$root" rev-parse --abbrev-ref HEAD 2>/dev/null)" || cur_branch=""
      if [[ "$cur_branch" != "$db" ]]; then
        # G1 skips this checkout by design; the skip must not be silent for the PRIMARY (#1901).
        if [[ -n "$real_primary" && "$(readlink -m -- "$root" 2>/dev/null)" == "$(readlink -m -- "$real_primary" 2>/dev/null)" ]]; then
          report_parked_primary "$root" "$cur_branch" "$origin_ref"
        else
          report_stale_skip "$root" "$origin_ref" G1 "not on ${db} (HEAD: ${cur_branch:-unreadable})"
        fi
        continue   # G1
      fi
      dirty="$(launcher_worktree_git "$PRIMARY_ROOT" "$root" status --porcelain 2>/dev/null)"
      if [[ -n "$dirty" ]]; then                                # G2
        report_stale_skip "$root" "$origin_ref" G2 "uncommitted changes, first: ${dirty%%$'\n'*}"
        continue
      fi
      if checkout_occupied "$root"; then                        # G3 (occupied ⇒ skip)
        report_stale_skip "$root" "$origin_ref" G3 "$OCCUPIED_REASON"
        continue
      fi
      head_sha="$(launcher_worktree_git "$PRIMARY_ROOT" "$root" rev-parse HEAD 2>/dev/null)" || continue
      [[ "$head_sha" == "$origin_sha" ]] && continue          # already current
      base="$(launcher_worktree_git "$PRIMARY_ROOT" "$root" merge-base HEAD "$origin_ref" 2>/dev/null)" || base=""
      if [[ "$base" != "$head_sha" ]]; then                   # G4: diverged (local commits) ⇒ skip, never reset
        report_stale_skip "$root" "$origin_ref" G4 "HEAD has local commits (or no merge base), so it cannot fast-forward"
        continue
      fi
      launcher_worktree_git "$PRIMARY_ROOT" "$root" merge --ff-only "$origin_ref" -q 2>/dev/null \
        && echo "[drain] fast-forwarded DORMANT checkout $root → ${origin_ref} (${origin_sha:0:7})." \
        || echo "[drain] WARNING: ff of $root refused by git — left as-is (fetch-only)." >&2
    done || true   # never let the loop pipeline's exit status trip `set -e`
  return 0
}

# resolve_session_anchor: sets globals SESSION_ANCHOR_PID (the resolved pid) and
# SESSION_ANCHOR_FALLBACK (1 when the walk found no Claude ancestor and fell back
# to $PPID, 0 when it genuinely matched a Claude process or an explicit
# MINSPEC_SESSION_PID override). MUST be called in the FOREGROUND, before any
# fork/disown, while $PPID still chains up to the session.
#
# The walk matches THREE independent signals, any one of which is sufficient
# (#2215 — none of comm/args alone is reliable on every install shape):
#   • comm contains "claude" (older/system installs, e.g. a `claude` wrapper)
#   • args contain the old marker strings (`claude-code` / `anthropic.claude`)
#   • args OR /proc/<pid>/exe contain "/claude/versions/" — the versioned
#     per-release binary every current Claude Code install runs as (its `comm`
#     is just the version number, e.g. "2.1.283", and `args` may truncate or
#     omit the full path depending on how the launcher set argv[0], so the
#     literal binary at /proc/<pid>/exe is the one signal argv spoofing/
#     truncation cannot hide).
resolve_session_anchor() {
  SESSION_ANCHOR_PID="$PPID"
  SESSION_ANCHOR_FALLBACK=1
  if [[ -n "${MINSPEC_SESSION_PID:-}" ]] && kill -0 "${MINSPEC_SESSION_PID}" 2>/dev/null; then
    SESSION_ANCHOR_PID="$MINSPEC_SESSION_PID"
    SESSION_ANCHOR_FALLBACK=0
    return 0
  fi
  local pid="$PPID" guard=0 comm args exe
  while [[ -n "$pid" && "$pid" != "0" && "$pid" != "1" && "$guard" -lt 20 ]]; do
    comm="$(ps -o comm= -p "$pid" 2>/dev/null | tr -d ' \t' || true)"  # swallow-ok: ps exits non-zero precisely when the pid is gone, which is the same conclusion the test below draws
    args="$(ps -o args= -p "$pid" 2>/dev/null || true)"  # swallow-ok: ps exits non-zero precisely when the pid is gone, which is the same conclusion the test below draws
    exe=""
    [[ -r "/proc/$pid/exe" ]] && exe="$(readlink -f "/proc/$pid/exe" 2>/dev/null || true)"  # swallow-ok: unreadable/raced exe just leaves exe empty, falling through to the other two signals
    if [[ "$comm" == *claude* || "$args" == *claude-code* || "$args" == *anthropic.claude* \
          || "$args" == *"/claude/versions/"* || "$exe" == *"/claude/versions/"* ]]; then
      SESSION_ANCHOR_PID="$pid"
      SESSION_ANCHOR_FALLBACK=0
      return 0
    fi
    pid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' \t' || true)"
    guard=$((guard + 1))
  done
  SESSION_ANCHOR_PID="$PPID"
  SESSION_ANCHOR_FALLBACK=1
  return 0
}

# resolve_session_pid: back-compat/CLI wrapper — prints just the resolved pid
# (the `--resolve-session-pid` seam and any scripted consumer expect a bare
# numeric pid on stdout, not the fallback flag). Callers that need to know
# WHETHER it fell back (to annotate a banner, #2215) call resolve_session_anchor
# directly and read SESSION_ANCHOR_FALLBACK — command substitution runs in a
# subshell, so a flag set only as a side effect here would not survive `$(...)`.
resolve_session_pid() {
  resolve_session_anchor
  printf '%s' "$SESSION_ANCHOR_PID"
  return 0
}

# session_anchor_note: human-readable suffix for a banner line that names
# SESSION_PID, appended only when resolve_session_anchor fell back to $PPID
# without finding a Claude ancestor — so a bare pid in the log is never
# mistaken for a confirmed Claude Code session (#2215).
session_anchor_note() {
  [[ "${SESSION_PID_FALLBACK:-0}" == "1" ]] && printf ' (anchored to the calling shell, not a Claude session)'
  return 0
}

# provision_run_dir_modules: give the run dir its OWN node_modules, installed offline
# from the npm cache, instead of a symlink to the primary checkout's tree.
#
# Why not the symlink (#3048 linked the primary's tree): that tree is shared with every
# worktree that links it, and `npm ci` (npm 10, lib/commands/ci.js) reads the entries
# of node_modules THROUGH a symlink and deletes each one. On 2026-10-28 an agent
# worktree linked the primary's tree and ran `npm ci`; the primary's node_modules was
# emptied, the run dir's link then pointed at an empty tree, and the old `-d` check
# passed it every cycle in silence, so the delegated-merge judge held every merge as
# judge-unrunnable. Owning the tree takes the drain's gates out of that blast radius.
#
# Order: (1) the tree is ours, has a runnable tsx and matches package-lock.json - done;
# (2) unlink any shared tree FIRST (npm ci over a link would empty its target), then
# `npm ci --offline --ignore-scripts` - never a network fetch; (3) if that fails, link a
# tree that actually has a runnable tsx (primary checkout, then the primary worktree);
# (4) otherwise WARN visibly. A missing tsx keeps every tsx gate failing CLOSED; this
# function never fakes a runner.
#
# `--ignore-scripts` skips the root `prepare`, the only step that builds @aiclarity/shared
# into the gitignored packages/shared/out (its package "main"). So after the install we
# build it explicitly: render-review-signals imports it, and dispatch-issue.sh hides that
# import's stderr, so an unbuilt package drops the review-signals block from every PR
# summary in silence. tsc is a local devDependency, so the build needs no network. A failed
# build WARNs, leaves the stamp unwritten (the next cycle retries) and never touches tsx.
provision_run_dir_modules() {
  local run="$DRAIN_RUN_DIR" nm="${DRAIN_RUN_DIR}/node_modules"
  local stamp="${nm}/.minspec-run-dir-lock" lock_sum="" ws
  # No lockfile (or an unreadable one) leaves lock_sum empty, which skips the install
  # below and goes straight to the tsx-gated fallback.
  if [[ -r "${run}/package-lock.json" ]]; then
    lock_sum="$(sha256sum "${run}/package-lock.json" | cut -d' ' -f1)" || lock_sum=""
  fi
  if [[ -n "$lock_sum" && ! -L "$nm" && -x "${nm}/.bin/tsx" \
        && -f "${run}/packages/shared/out/index.js" \
        && "$(cat "$stamp" 2>/dev/null)" == "$lock_sum" ]]; then
    return 0
  fi

  # Remove links ONLY (rm -f on a symlink never touches its target). A real directory
  # left here is our own earlier install, which npm ci replaces.
  [[ -L "$nm" ]] && rm -f "$nm"
  for ws in "${run}"/packages/*/node_modules; do
    [[ -L "$ws" ]] && rm -f "$ws"
  done

  local npm_err=""
  if [[ -n "$lock_sum" ]] \
     && npm_err="$(cd "$run" && npm ci --offline --ignore-scripts --no-audit --no-fund 2>&1 >/dev/null)" \
     && [[ -x "${nm}/.bin/tsx" ]]; then
    echo "[drain] run dir node_modules installed offline from the npm cache (own tree, not linked)."
    local build_err=""
    if build_err="$(cd "$run" && npm run build --workspace=@aiclarity/shared 2>&1 >/dev/null)" \
       && [[ -f "${run}/packages/shared/out/index.js" ]]; then
      printf '%s\n' "$lock_sum" > "$stamp"
    else
      echo "[drain] WARNING: @aiclarity/shared build failed in the run dir: $(printf '%s\n' "${build_err:-no packages/shared/out/index.js after build}" | tail -n 1) - review-signals will be missing from PR summaries until it builds; retrying next cycle." >&2
    fi
    return 0
  fi
  echo "[drain] WARNING: offline npm ci failed in the run dir: $(printf '%s\n' "${npm_err:-no package-lock.json, or no tsx after install}" | tail -n 1)" >&2

  # Fallback: link a tree that HAS a runnable tsx. Gate on tsx, not on `-d`: an emptied
  # node_modules directory still passes `-d` (the 2026-10-28 incident).
  local src="" first_wt="" cand
  first_wt="$(git -C "$PRIMARY_ROOT" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p')"
  for cand in "$PRIMARY_ROOT" "$first_wt"; do
    [[ -n "$cand" && -x "${cand}/node_modules/.bin/tsx" ]] && { src="$cand"; break; }
  done
  if [[ -z "$src" ]]; then
    echo "[drain] WARNING: no runnable tsx for the run dir (own install failed; ${PRIMARY_ROOT}/node_modules and ${first_wt:-the primary worktree}/node_modules have no .bin/tsx) - the delegated-merge judge, auto-merge gate and ranker fail closed until \`npm ci\` succeeds in ${run}." >&2
    return 0
  fi
  # A partial own install is a real directory; `ln -sfn` onto a directory would nest
  # the link inside it, so remove it first (rm -rf does not follow links inside it).
  [[ -d "$nm" && ! -L "$nm" ]] && rm -rf "$nm"
  ln -sfn "${src}/node_modules" "$nm" 2>/dev/null || true
  if [[ -d "${src}/packages/minspec/node_modules" ]]; then
    [[ -d "${run}/packages/minspec/node_modules" && ! -L "${run}/packages/minspec/node_modules" ]] \
      && rm -rf "${run}/packages/minspec/node_modules"
    ln -sfn "${src}/packages/minspec/node_modules" "${run}/packages/minspec/node_modules" 2>/dev/null || true
  fi
  echo "[drain] NOTE: linked node_modules from ${src} (has tsx); the run dir retries its own offline install next cycle." >&2
  return 0
}

# scripts_tree_current <exec-root> (#3747): exit 0 iff every file under scripts/ in the
# run dir's HEAD (origin/main once verified) has the same content under <exec-root>/scripts,
# the tree this process sources its libs from and resolves sibling scripts against.
# Comparing drain-inbox.sh alone missed a stale lib it sources. A file present only in
# <exec-root> is not compared: nothing on main can reach it. A missing or unreadable file
# makes hash-object fail, which counts as NOT current (fail closed). Read-only: no -w.
scripts_tree_current() {
  local exec_root="$1" listing want got
  listing="$(git -C "$DRAIN_RUN_DIR" ls-tree -r HEAD -- scripts 2>/dev/null)" || return 1
  [[ -n "$listing" ]] || return 1
  want="$(awk '$2 == "blob" { print $3 }' <<<"$listing")"
  got="$(awk -F'\t' -v root="$exec_root/" '{ split($1, m, " "); if (m[2] == "blob") print root $2 }' <<<"$listing" \
    | git -C "$DRAIN_RUN_DIR" hash-object --no-filters --stdin-paths 2>/dev/null)" || return 1
  [[ -n "$want" && "$want" == "$got" ]]
}

# RUN_DIR_RESTART (#3747): set by ensure_fresh_run_dir when THIS process executes from the
# run dir and origin/main has moved past it. The run dir is then left untouched (a reset
# would rewrite the files a running bash reads incrementally and the libs it sources), the
# cycle is skipped and the loop ends, so drain-service.sh refreshes the run dir while no
# drain runs from it and starts the new code.
RUN_DIR_RESTART=false

# ensure_fresh_run_dir (#773): guarantee the pipeline scripts we run this cycle are
# CURRENT, by maintaining a dedicated worktree hard-synced to origin/main and
# repointing TRIAGE/DISPATCH/REMEDIATE at ITS copies. This replaces the old
# terminal "die on staleness" (rc 43) with self-healing: staleness is impossible by
# construction because we resync every cycle.
#
# RULE #8 SAFETY (load-bearing): every git op targets an EXPLICIT dir via `-C`.
# `git -C "$PRIMARY_ROOT" fetch` is read-only (never moves HEAD). `git worktree add`
# creates a SEPARATE worktree — it does not switch the primary's branch. `git -C
# "$DRAIN_RUN_DIR" reset --hard` acts on the RUN DIR only. NONE of these touch the
# shared primary checkout's HEAD or working tree, so concurrent sessions are safe.
#
# Fails OPEN, never fatal: if the worktree can't be created/synced (git/network),
# it logs and falls back to the in-place SCRIPT_DIR scripts (whose own #481 guard
# then applies) — the loop keeps going and retries next cycle. Opt out entirely
# with MINSPEC_DRAIN_SELF_REFRESH=0 (runs in place, pre-#773 behaviour).
ensure_fresh_run_dir() {
  [[ "${MINSPEC_DRAIN_SELF_REFRESH:-1}" == "0" ]] && return 0
  [[ -z "$DRAIN_RUN_DIR" ]] && { echo "[drain] WARNING: MINSPEC_DRAIN_RUN_DIR is empty — self-refresh disabled, running in place." >&2; return 0; }

  # With no known primary the "outside the primary" guard below proves nothing, and the
  # reset could land on the real primary (#4221).
  if [[ "$PRIMARY_ROOT" == "$PRIMARY_ROOT_UNKNOWN" ]]; then
    echo "[drain] WARNING: the primary checkout is unknown (git named no main worktree) - self-refresh disabled, running in place (#4221)." >&2
    return 0
  fi

  # SAFETY (rule #8): the run dir must resolve OUTSIDE the primary checkout — we
  # hard-reset and may remove it. CANONICALIZE both paths first (readlink -m resolves
  # symlinks + `..`/`.`/`//` without requiring existence), so a run dir symlinked or
  # relatively-pointed INTO the primary cannot slip past a purely-lexical compare
  # (#773 review, BLOCKING). Require absolute too.
  local run_canon primary_canon
  run_canon="$(readlink -m -- "$DRAIN_RUN_DIR" 2>/dev/null || echo "$DRAIN_RUN_DIR")"
  primary_canon="$(readlink -m -- "$PRIMARY_ROOT" 2>/dev/null || echo "$PRIMARY_ROOT")"
  case "$run_canon" in
    "$primary_canon"|"$primary_canon"/*)
      echo "[drain] WARNING: MINSPEC_DRAIN_RUN_DIR ('$DRAIN_RUN_DIR' → '$run_canon') is inside the primary checkout — self-refresh disabled, running in place." >&2
      return 0 ;;
    /*) : ;;  # absolute, outside primary — ok
    *)  echo "[drain] WARNING: MINSPEC_DRAIN_RUN_DIR ('$DRAIN_RUN_DIR') must be an absolute path — self-refresh disabled." >&2
        return 0 ;;
  esac

  # Before EITHER origin/main comparison below (the run-dir path returns early, so a check
  # placed later never ran in production).
  assert_primary_is_worktree || true   # swallow-ok: it already printed a loud ERROR; the fail-safe fallback below (children re-check, #481) is the intended behaviour
  GIT_TERMINAL_PROMPT=0 git -C "$PRIMARY_ROOT" fetch origin main -q 2>/dev/null || true

  # Executing FROM the run dir (drain-service.sh starts it there, #3747): never create,
  # reset or provision it under ourselves. Rejected alternative: a fresh versioned dir per
  # refresh with an atomic switch, which costs an npm install per main commit and a
  # cleanup sweep for dirs a running process may still hold. Here, behind origin/main
  # means stop and let the supervisor refresh it between processes.
  local executing_from_run_dir=false
  [[ "$(readlink -m -- "$SCRIPT_DIR" 2>/dev/null)" == "${run_canon}/scripts" ]] && executing_from_run_dir=true
  if $executing_from_run_dir; then
    local here_head here_origin
    here_head="$(git -C "$DRAIN_RUN_DIR" rev-parse HEAD 2>/dev/null || echo 'norun')"
    here_origin="$(git -C "$PRIMARY_ROOT" rev-parse origin/main 2>/dev/null || echo 'noorigin')"
    if [[ "$here_head" != "$here_origin" ]]; then
      RUN_DIR_RESTART=true
      echo "[drain] origin/main moved (run=$(short_sha "$here_head") origin=$(short_sha "$here_origin")) and this drain executes from the run dir — not refreshing it under the running script; ending the loop so drain-service.sh refreshes it and starts the new code (#3747)."
      return 0
    fi
  fi

  # (Re)create the worktree if it is missing or not a usable checkout. Use git's own
  # worktree removal (not a blind rm) to unregister a stale/broken one; only rm a
  # leftover path when it is NOT a populated checkout, so we never nuke real content.
  if ! $executing_from_run_dir && [[ ! -e "${DRAIN_RUN_DIR}/scripts/drain-inbox.sh" ]]; then
    git -C "$PRIMARY_ROOT" worktree remove --force "$DRAIN_RUN_DIR" 2>/dev/null || true
    git -C "$PRIMARY_ROOT" worktree prune 2>/dev/null || true
    [[ -e "$DRAIN_RUN_DIR" && ! -d "${DRAIN_RUN_DIR}/scripts" ]] && rm -rf "$DRAIN_RUN_DIR" 2>/dev/null || true
    if ! git -C "$PRIMARY_ROOT" worktree add --detach "$DRAIN_RUN_DIR" origin/main 2>/dev/null; then
      echo "[drain] WARNING: could not create run-dir worktree at $DRAIN_RUN_DIR — running in place (SCRIPT_DIR)." >&2
      return 0
    fi
  fi

  # DEFENSE IN DEPTH (rule #8): even past the lexical guard, refuse to reset/repoint if
  # git reports the run dir IS the primary working tree (a symlink/bind that fooled the
  # path compare). The reset below must never touch the primary.
  local run_toplevel
  run_toplevel="$(git -C "$DRAIN_RUN_DIR" rev-parse --show-toplevel 2>/dev/null || echo '')"
  if [[ -z "$run_toplevel" || "$(readlink -m -- "$run_toplevel" 2>/dev/null || echo "$run_toplevel")" == "$primary_canon" ]]; then
    echo "[drain] WARNING: run dir resolves to the primary checkout — self-refresh disabled (rule #8), running in place." >&2
    return 0
  fi

  # Hard-sync to origin/main — the self-heal. On any git error we do NOT trust the run
  # dir (see the verify-before-repoint below); we never die.
  # Skipped when executing from the run dir: it is already at origin/main (checked above).
  if ! $executing_from_run_dir; then
    git -C "$DRAIN_RUN_DIR" reset --hard origin/main -q 2>/dev/null \
      || echo "[drain] WARNING: could not resync run-dir to origin/main." >&2

    # node/tsx helpers (delegated-merge judge, auto-merge gate, ranker,
    # render-review-signals) need the workspace's modules - see provision_run_dir_modules.
    provision_run_dir_modules
  fi

  # VERIFY the run dir is ACTUALLY at origin/main before trusting it (#773 review,
  # MAJOR). Only then repoint children + tell them freshness is validated. If the reset
  # failed (e.g. a leftover index.lock from a killed prior cycle left the run dir
  # behind), do NOT export MINSPEC_FRESHNESS_CHECKED — fall back to in-place so each
  # child's own #481 guard fires instead of silently running STALE orchestration.
  local run_head origin_head
  run_head="$(git -C "$DRAIN_RUN_DIR" rev-parse HEAD 2>/dev/null || echo 'norun')"
  origin_head="$(git -C "$PRIMARY_ROOT" rev-parse origin/main 2>/dev/null || echo 'noorigin')"
  if [[ "$run_head" == "$origin_head" && -x "${DRAIN_RUN_DIR}/scripts/dispatch-issue.sh" ]]; then
    TRIAGE="${DRAIN_RUN_DIR}/scripts/triage-inbox.sh"
    DISPATCH="${DRAIN_RUN_DIR}/scripts/dispatch-issue.sh"
    REMEDIATE="${DRAIN_RUN_DIR}/scripts/remediate-pr.sh"
    export MINSPEC_FRESHNESS_CHECKED=1
    # The run dir is verified; the code THIS process runs is not necessarily it (#3747: the
    # primary checkout, held behind main by an uncommitted approval). Say "current" only
    # when the whole scripts/ tree this process runs from (itself and every lib it
    # sources) matches origin/main's; otherwise say STALE.
    local exec_root
    exec_root="$(dirname -- "$SCRIPT_DIR")"
    if scripts_tree_current "$exec_root"; then
      echo "[drain] run dir verified at origin/main (${run_head:0:7}) — pipeline scripts are current; the executing scripts/ tree ($SCRIPT_DIR) matches origin/main."
    else
      echo "[drain] STALE: run dir verified at origin/main (${run_head:0:7}) but the executing scripts/ tree ($SCRIPT_DIR) differs from origin/main's — the drain's own logic or a lib it sources is NOT current; run it from the run dir (drain-service.sh does) (#3747)." >&2
    fi
  else
    echo "[drain] WARNING: run dir NOT verified at origin/main (run=$(short_sha "$run_head") origin=$(short_sha "$origin_head")) — running in place; children re-check freshness (#481)." >&2
  fi
  return 0
}

# run_cycle: ONE drain pass = triage inbox → dispatch every resulting agent-ready
# issue → sweep open PRs and remediate fixable problems, all sequentially. Return
# code drives the
# continuous loop's scheduling (it is ignored by the one-shot path):
#   0  — cycle completed (work done or nothing ready).
#   42 — a Claude quota/limit signal was seen mid-dispatch → loop should back off.
#   1  — a transient error → loop counts it toward MAX_CONSEC_FAIL, keeps going.
#        Also returned when EVERY dispatch attempted this cycle failed (#2140) —
#        deliberately the same code as any other transient error, so a persistent
#        credential/config fault still trips MAX_CONSEC_FAIL and stops the loop
#        loudly instead of grinding through the whole ready queue on a dead token.
# (There is no longer a terminal "stale" code: #773 self-heals the run dir each
#  cycle instead of stopping the loop when the checkout falls behind main.)
# ── Step 0 reconcilers (#1306, #1322) ────────────────────────────────────────
#
# Every other label transition in this system is written OPTIMISTICALLY at the moment
# an action starts or finishes, and nothing ever checks it again. That is why the
# board drifted so far from reality: on 2026-08-06 it showed EIGHT agents running
# when exactly one was, two of the claims three weeks old (#663, #627), and two
# issues (#1067, #1068) sat open and queued with their work already merged.
#
# These two functions are the missing second half — they compare the labels against
# something observable (a live process, a merged PR) and correct the difference. They
# are reconcilers, not gates: they never block a cycle, and every failure degrades to
# "leave the label alone", because a reconciler that guesses wrong is worse than one
# that does nothing.

# How long an `agent-running` claim may sit before it is considered orphaned. Deliberately
# well above the absolute claim lifetime so a slow-but-live dispatch is never reaped.
RECONCILE_CLAIM_STALE_SECS="${MINSPEC_RECONCILE_STALE_SECS:-21600}"   # 6 h

# Epoch seconds when `agent-running` was most recently applied to <issue>, or empty.
# The timeline is the only honest source: `updatedAt` moves on any activity at all.
#
# #2002 (found while fixing PR #1772's review on the sibling `reopened_after_close`):
# `gh api --paginate --jq F` applies F to EACH PAGE separately and prints one result
# per page (measured against api.github.com: a 19-event timeline at `per_page=2`
# printed 10 lines, not 1). The old shape's `| tail -1` guard took the LAST PAGE's
# output, not the last MATCH — so whenever the `agent-running` label event fell on an
# earlier page (any issue with 30+ timeline events since being claimed), the last page
# contributed `empty`, `iso` came back blank, and this function returned 1. The caller
# (`reconcile_stale_claims`) reads that as "claim time is unreadable — leaving it
# alone", so the #1306 orphan-claim reaper went silently inert on exactly the
# long-lived issues most likely to be carrying a stale claim.
#
# Same fix shape as the reopen veto: fetch raw with `--paginate` (no `--jq`, so gh
# prints each page's array one after another instead of a filtered result per page),
# flatten with `jq -s 'add // []'`, and reduce exactly once over the whole history.
# `--slurp` is not a way out here either: `gh` rejects `--slurp` together with `--jq`.
claim_applied_at() {
  local raw iso
  raw=$(gh api "repos/${REPO}/issues/$1/timeline" --paginate 2>/dev/null) || return 1
  [[ -n "$raw" ]] || return 1
  iso=$(printf '%s' "$raw" | jq -r -s '
      (add // []) as $events
      | if ($events | type) != "array" then ""
        else ([$events[] | select(.event=="labeled" and .label.name=="agent-running") | .created_at] | last // "")
        end' 2>/dev/null) || return 1
  [[ -n "$iso" ]] || return 1
  date -u -d "$iso" +%s 2>/dev/null || return 1
}

# Is a dispatch process for <issue> actually running? Anchored on the argument so
# `dispatch-issue.sh 88` cannot match issue 885, and matched against the process
# table rather than any string this script builds, so it cannot match itself.
dispatch_alive_for() {
  # `pgrep -f` matches with ERE, NOT BRE. In ERE `\+`, `\(`, `\|` and `\)` are the
  # LITERAL characters +, (, | and ) — a BRE-escaped pattern here matches nothing at
  # all, which reads exactly like "no dispatch is running" and silently kills this
  # witness (#1352). Keep these unescaped; `\.` is correct in both dialects.
  pgrep -f "dispatch-issue\.sh[[:space:]]+$1([[:space:]]|$)" >/dev/null 2>&1
}

# #3408 — how many times an issue may be released as an orphan before it is surfaced.
# A release leaves the issue with no lane, so the lane pass gives it `inbox` and triage
# sends it back to a dispatch; without a cap a dispatch that dies every time loops forever,
# spending quota each lap. Each release leaves a marker comment; the count is the markers.
ORPHAN_RELEASE_CAP="${MINSPEC_ORPHAN_RELEASE_CAP:-3}"
ORPHAN_RELEASE_MARKER='<!-- drain-orphan-release -->'

# orphan_release_count <issue>: prints how many marker comments the issue carries.
# Returns 1 (prints nothing) when the comments cannot be read or do not reduce to a
# number: an unreadable count is never read as zero. Fetched raw and flattened locally,
# like the timeline readers above, so pagination cannot split the count.
orphan_release_count() {
  local raw cnt
  raw=$(gh api "repos/${REPO}/issues/$1/comments" --paginate 2>/dev/null) || return 1
  [[ -n "$raw" ]] || return 1
  cnt=$(printf '%s' "$raw" | jq -r -s --arg m "$ORPHAN_RELEASE_MARKER" '
      (add // []) as $c
      | if ($c | type) != "array" then "unknown"
        else [$c[] | select((.body // "") | contains($m))] | length end' 2>/dev/null) || return 1
  [[ "$cnt" =~ ^[0-9]+$ ]] || return 1
  printf '%s\n' "$cnt"
}

# #1306 — release `agent-running` claims that no dispatch is holding.
# TWO independent witnesses must agree before anything is touched: the claim is older
# than the stale threshold AND no live dispatch process exists for it. Either one alone
# could be wrong (a long build looks old; pgrep cannot see a dispatch on another host),
# so requiring both means the reaper fails toward leaving the claim in place.
reconcile_stale_claims() {
  local running n applied age prior
  running=$(gh issue list --repo "$REPO" --state open --label "agent-running" \
    --json number --jq '.[].number' 2>/dev/null || true)  # swallow-ok: the next line returns 0 on empty, before the loop holding this function's only label edit — a failed query skips this cycle's reaping and the next retries; nothing is reaped on bad data
  [[ -n "$running" ]] || return 0

  while read -r n; do
    [[ -n "$n" ]] || continue
    if dispatch_alive_for "$n"; then continue; fi          # witness 2: genuinely live
    applied=$(claim_applied_at "$n") || {
      echo "[drain] reconcile: #$n carries agent-running but its claim time is unreadable — leaving it alone (failing toward no-op)."
      continue
    }
    age=$(( $(date -u +%s) - applied ))
    (( age >= RECONCILE_CLAIM_STALE_SECS )) || continue    # witness 1: genuinely old
    prior=0; prior=$(orphan_release_count "$n") || {
      echo "[drain] reconcile: could not read the comments of #$n, so its orphan-release count is unknown — leaving the claim as-is; the next cycle retries (#3408)."
      continue
    }
    if (( prior >= ORPHAN_RELEASE_CAP )); then
      echo "[drain] reconcile: #$n was already released as an orphan ${prior} time(s) (cap ${ORPHAN_RELEASE_CAP}) — surfacing as needs-human-review instead of re-queueing (#3408)."
      gh issue comment "$n" --repo "$REPO" --body "The drain reconciler has released this issue's orphaned \`agent-running\` claim ${prior} times (cap ${ORPHAN_RELEASE_CAP}) and will not return it to \`inbox\` again: each lap re-triages and re-dispatches it at a cost in quota. Labelled \`needs-human-review\`; a human should find out why the dispatch keeps dying. (#3408)" >/dev/null 2>&1 \
        || echo "[drain] reconcile: could not comment on #$n — continuing with the label change."
      gh issue edit "$n" --repo "$REPO" --remove-label "agent-running" --add-label "needs-human-review" 2>/dev/null \
        || echo "[drain] reconcile: could not surface #$n — it stays as-is."
      continue
    fi
    echo "[drain] reconcile: releasing orphaned agent-running on #$n (claimed ${age}s ago, no live dispatch; release $((prior + 1)) of ${ORPHAN_RELEASE_CAP}) — #1306."
    # The marker is written BEFORE the release: a release that could not be counted would
    # make the cap unenforceable, so a failed comment leaves the claim for the next cycle.
    gh issue comment "$n" --repo "$REPO" --body "${ORPHAN_RELEASE_MARKER}
Drain reconciler released this issue's orphaned \`agent-running\` claim (release $((prior + 1)) of ${ORPHAN_RELEASE_CAP}; claimed ${age}s ago, no live dispatch). (#3408)" >/dev/null 2>&1 || {
      echo "[drain] reconcile: could not record the release on #$n — leaving the claim as-is so the cap stays enforceable (#3408)."
      continue
    }
    gh issue edit "$n" --repo "$REPO" --remove-label "agent-running" 2>/dev/null \
      || echo "[drain] reconcile: could not release the claim on #$n — it stays as-is."
  done <<< "$running"
}

# #1628 — was <issue>'s most recent `reopened` event LATER than its most recent
# `closed` event? A reopen after an automated close is the strongest signal
# available that the close's inference was wrong: a human or agent looked at the
# conclusion and rejected it. REST timeline events carry `.event`
# ("closed"/"reopened"/…) and `.created_at`, both proven-working here already,
# rather than guessing at `gh issue view --json timelineItems`'s GraphQL
# field/type-discriminator shape untested elsewhere in this script. `.created_at`
# is ISO-8601 zero-padded UTC, so it sorts correctly as a plain string — no date
# parsing needed.
#
# From PR #1772's review (the timeline-pagination finding) — the reduction runs ONCE
# over the WHOLE history, which is why the timeline is fetched RAW and flattened
# locally instead of through `gh --jq`:
#
#   * `gh api --paginate --jq F` applies F to EACH PAGE separately and prints one
#     result per page (measured against api.github.com: a 19-event timeline requested
#     at `per_page=2` printed 10 lines, not 1).
#   * This question cannot be answered per page. The last `reopened` and the `closed`
#     it vetoes can straddle a page boundary, and neither page sees both halves — the
#     close page says "no", the reopen page says "yes", and the caller compares a
#     TWO-LINE string against "yes" and silently re-closes an issue a human reopened.
#     The sibling `claim_applied_at` used to guard its per-page reduction with a
#     `| tail -1` on the theory that the last page holding a match carries the answer
#     — but the *last page of the timeline* is not the same thing as *the page holding
#     the last match*, and on any issue where the `agent-running` label event wasn't on
#     the final page, that guard threw the real answer away (#2002). It now uses this
#     same raw-fetch-and-flatten shape instead of a page-position guard.
#   * `--slurp` is not a way out: `gh` rejects `--slurp` together with `--jq`.
#
# So: raw `--paginate`, then `jq -s 'add // []'` to flatten the per-page arrays into
# one — the same shape `approve-on-label.sh` already relies on against this very
# endpoint — and reduce exactly once. The issue-timeline endpoint pages at 30 events
# and `labeled`/`commented`/`cross-referenced`/`committed` all count toward it, so the
# long, argued issues most likely to carry a human's reopen are exactly the ones that
# span pages.
#
# THREE outcomes, not two — an UNKNOWN verdict is not a "no" (constitution invariant 2:
# a gate fails visibly, never best-effort; a witness that could not be read is not
# evidence that there is nothing to see):
#   0  veto     — a reopen is more recent than the last close. Do not close.
#   1  no veto  — the history was read and records no such reopen. Closing is allowed.
#   2  unknown  — the timeline could not be read, or did not reduce to a verdict.
#                 The caller must NOT close, and must say so; a `continue` skips that
#                 issue only, never the rest of the board.
# A readable-but-EMPTY history (`[]`, an issue with no events) is a normal state and
# yields 1, not 2: failing closed on the genuinely unknown must not swallow the
# ordinary case, or the reconciler stops reconciling anything.
reopened_after_close() {
  local n="$1" raw verdict
  raw=$(gh api "repos/${REPO}/issues/${n}/timeline" --paginate 2>/dev/null) || return 2
  [[ -n "$raw" ]] || return 2
  # NOTE: the `// ""` fallbacks are deliberately an empty STRING, not jq's `empty`
  # generator — `last` on a filtered-to-nothing array is `null`, and `null // empty`
  # produces ZERO output values, which makes the `as $r`/`as $c` bindings run zero
  # times and the whole filter print nothing at all (silently, for the exact "never
  # reopened" case this function exists to rule out as a veto). `// ""` keeps the
  # binding real so the trailing `if` always runs and always prints yes/no.
  verdict=$(printf '%s' "$raw" | jq -r -s '
      (add // []) as $events
      | if ($events | type) != "array" then "unknown"
        else
          ([$events[] | select(.event=="reopened") | .created_at] | last // "") as $r
          | ([$events[] | select(.event=="closed") | .created_at] | last // "") as $c
          | if ($r != "" and ($c == "" or $r > $c)) then "yes" else "no" end
        end' 2>/dev/null) || return 2
  case "$verdict" in
    yes) return 0 ;;
    no)  return 1 ;;
    *)   return 2 ;;   # empty, multi-line, or anything this function does not recognise
  esac
}

# #1322 — an OPEN issue stamped `agent-done` is a contradiction. Resolve it against
# the one observable fact that settles it: did the work actually land?
#
#   merged PR on agent/issue-<N>  → a branch named for the issue merged; close it,
#                                   citing the PR — but only if the issue's history
#                                   doesn't already contain a human's rejection of
#                                   that exact inference (#1628 reopen veto below).
#   no merged PR                  → `agent-done` is unearned. Strip it and surface,
#                                   because "we recorded completion but nothing
#                                   merged" is a real failure a human should see.
#
# The second branch is the valuable one: it is the only check anywhere that would
# catch a FALSE agent-done. Branch naming is deterministic (the dispatcher creates
# `agent/issue-<N>`), so the join needs no heuristics.
#
# #1628: the close branch used to leave `agent-done` in place, so a reopened issue
# landed straight back in the `--label agent-done` selector above and was re-closed
# on the next cycle — forever, with the identical comment, no matter how many times
# a human corrected it. Two independent fixes here: (a) strip the label on the close
# path too, so the two branches are symmetric about label hygiene; (b) skip closing
# outright when the issue's own history shows a reopen after the last close — that
# is a standing human veto on the merged-branch inference, and re-deriving the same
# conclusion from the same branch state on every cycle cannot see it otherwise.
#
# #3351 review: `awaiting-spec-signoff` is the one case where an open `agent-done` issue
# is NOT a contradiction, provided its spec PR exists. A finished specify run leaves its
# issue open on purpose to carry the build (#3348), so neither arm's inference holds: a
# merged `agent/issue-<N>` PR is the SPEC, not the build, and an open one is a spec in
# flight, not a false completion. Such an issue is left exactly as it is until sign-off
# moves it on (#3350). An unmerged branch proves nothing, and the label does not either:
# the stamp is written even when the push or `gh pr create` failed, so spec_pr_exists
# below decides.
#
# Three outcomes, as in reopened_after_close above:
#   0  awaiting — the labels were read and carry awaiting-spec-signoff. Leave it alone.
#   1  ordinary — the labels were read and do not. Reconcile as usual.
#   2  unknown  — no readable label list, or one without the `agent-done` the issue was
#                 just selected on. The caller changes nothing on this issue.
# The JSON is fetched raw and reduced here so the reduction is what a test exercises.
awaits_spec_signoff() {
  local n="$1" raw verdict
  raw=$(gh issue view "$n" --repo "$REPO" --json labels 2>/dev/null) || return 2
  verdict=$(printf '%s' "$raw" | jq -r '
      if (.labels | type) != "array" then "unknown"
      else
        [.labels[].name] as $names
        | if ($names | index("agent-done")) == null then "unknown"
          elif ($names | index("awaiting-spec-signoff")) != null then "yes"
          else "no" end
      end' 2>/dev/null) || return 2
  case "$verdict" in
    yes) return 0 ;;
    no)  return 1 ;;
    *)   return 2 ;;   # empty, multi-line, or anything this function does not recognise
  esac
}

# spec_pr_exists <n>: does this repo have an open or merged PR from `agent/issue-<n>`?
# A fork can name a branch anything, so its PRs do not count. Fetched raw and reduced
# here, as above.
#   0  yes
#   1  no — the list was read, and holds no such PR.
#   2  unknown — no readable list. Never reported as "no PR" (#1855).
spec_pr_exists() {
  local n="$1" raw verdict
  raw=$(gh pr list --repo "$REPO" --state all --head "agent/issue-${n}" --limit 100 \
    --json number,state,isCrossRepository 2>/dev/null) || return 2
  verdict=$(printf '%s' "$raw" | jq -r '
      if type != "array" or (all(.[]; (.state | type) == "string") | not) then "unknown"
      elif any(.[]; .isCrossRepository != true and (.state == "OPEN" or .state == "MERGED")) then "yes"
      else "no" end' 2>/dev/null) || return 2
  case "$verdict" in
    yes) return 0 ;;
    no)  return 1 ;;
    *)   return 2 ;;   # empty, multi-line, or anything this function does not recognise
  esac
}

# merged_pr_is_spec_only <pr>: spec and build share `agent/issue-<N>`, so a merged PR on
# that branch whose whole diff is spec corpus says nothing about a build having landed
# (#3351 review). The corpus is dispatch-issue.sh's own definition, asked rather than copied.
#   0  spec-only
#   1  touches something else
#   2  unknown — the diff was unreadable or empty.
merged_pr_is_spec_only() {
  local pr="$1" changed rc=0
  changed=$(gh pr diff "$pr" --repo "$REPO" --name-only 2>/dev/null) || return 2
  [[ -n "${changed//[$'\n\r\t ']/}" ]] || return 2
  "${SCRIPT_DIR}/dispatch-issue.sh" --specify-scope-stray <<<"$changed" >/dev/null 2>&1 || rc=$?
  case "$rc" in
    0) return 1 ;;   # a path outside the corpus
    1) return 0 ;;
    *) return 2 ;;
  esac
}

reconcile_done_issues() {
  local done_issues n pr veto rc awaiting spec_pr spec_only
  # --limit: issues awaiting sign-off stay in this selector until sign-off, so gh's default
  # 30-row page would fill with them and silently stop reconciling everything older.
  done_issues=$(gh issue list --repo "$REPO" --state open --label "agent-done" --limit 1000 \
    --json number --jq '.[].number' 2>/dev/null || true)  # swallow-known: #1855 a failed query reads as no agent-done issues
  [[ -n "$done_issues" ]] || return 0

  while read -r n; do
    [[ -n "$n" ]] || continue
    awaiting=0; awaits_spec_signoff "$n" || awaiting=$?
    case "$awaiting" in
      0)
        spec_pr=0; spec_pr_exists "$n" || spec_pr=$?
        case "$spec_pr" in
          1)
            echo "[drain] reconcile: #$n is awaiting spec sign-off but NO open or merged PR exists for agent/issue-${n} — stripping the stamp and surfacing (#3351 review)."
            gh issue edit "$n" --repo "$REPO" \
              --remove-label "agent-done,awaiting-spec-signoff" --add-label "needs-human-review" 2>/dev/null \
              || echo "[drain] reconcile: could not correct #$n — left as-is." ;;
          2)
            echo "[drain] reconcile: could not read the PRs of agent/issue-${n} — leaving #$n exactly as it is. This is NOT evidence that no spec PR exists (#1855)." ;;
        esac
        continue ;;
      2)
        echo "[drain] reconcile: could not read the labels of #$n, so it may be awaiting spec sign-off — leaving it exactly as it is (#3351 review). The rest of the board is still reconciled."
        continue ;;
    esac
    # Keep the EXIT STATUS, not just the output (#1855). An empty $pr is consumed as a
    # BRANCH below, and the else arm is the MUTATING one: it strips `agent-done`, adds
    # `needs-human-review`, and prints "NO merged PR exists". With the status swallowed,
    # "the query failed" and "nothing merged" were the same empty string — so a transient
    # API blip demoted a healthy, genuinely-finished issue and told a human it had failed.
    # An absence claim must rest on a lookup that actually ran.
    rc=0
    pr=$(gh pr list --repo "$REPO" --state merged --head "agent/issue-${n}" \
      --json number --jq '.[0].number // empty' 2>/dev/null) || rc=$?
    if (( rc != 0 )); then
      echo "[drain] reconcile: could not check agent/issue-${n} for a merged PR (gh exit ${rc}) — leaving #$n exactly as it is. This is NOT evidence that nothing merged (#1855)."
      continue
    fi
    if [[ -n "$pr" ]]; then
      spec_only=0; merged_pr_is_spec_only "$pr" || spec_only=$?
      case "$spec_only" in
        0)
          echo "[drain] reconcile: #$n is labelled agent-done but only spec-only PR #$pr merged for agent/issue-${n} — no build landed, so stripping the stamp and surfacing (#3351 review)."
          gh issue edit "$n" --repo "$REPO" \
            --remove-label "agent-done" --add-label "needs-human-review" 2>/dev/null \
            || echo "[drain] reconcile: could not correct #$n — left as-is."
          continue ;;
        2)
          echo "[drain] reconcile: could not read the diff of #$pr, so whether it is the build or only the spec is unknown — leaving #$n exactly as it is (#3351 review)."
          continue ;;
      esac
      veto=0; reopened_after_close "$n" || veto=$?
      case "$veto" in
        0)
          echo "[drain] reconcile: skipping #$n — it was reopened after a prior automated close, which vetoes the merged-branch inference; a human or agent rejected this exact conclusion once already (#1628). Leaving agent-done in place for a human to clear."
          continue ;;
        2)
          echo "[drain] reconcile: skipping #$n — its timeline could not be read, so the reopen veto (#1628) cannot be evaluated; refusing to close an issue on an unreadable witness (PR #1772 review). The rest of the board is still reconciled."
          continue ;;
      esac
      echo "[drain] reconcile: closing #$n — a branch named for it, agent/issue-${n}, merged in #$pr and nothing ever closed it (#1322)."
      if gh issue close "$n" --repo "$REPO" \
        --comment "Closed by the drain reconciler: a branch named for this issue, \`agent/issue-${n}\`, merged in #${pr}. That is an observation, not a verification that the issue's full scope is covered — a branch can merge having done only part of the work. If this doesn't fully cover the issue, reopen it; a reopen is treated as a veto and this reconciler will not re-close it (#1628). See #1322 for the root cause and the deterministic \`Closes #N\` trailer that prevents the guess going forward." \
        2>/dev/null; then
        gh issue edit "$n" --repo "$REPO" --remove-label "agent-done" 2>/dev/null \
          || echo "[drain] reconcile: closed #$n but could not strip agent-done — it may re-select next cycle unless the reopen veto (#1628) catches it first."
      else
        echo "[drain] reconcile: could not close #$n — left open."
      fi
    else
      echo "[drain] reconcile: #$n is labelled agent-done but NO merged PR exists for agent/issue-${n} — stripping the stamp and surfacing (#1322)."
      gh issue edit "$n" --repo "$REPO" \
        --remove-label "agent-done" --add-label "needs-human-review" 2>/dev/null \
        || echo "[drain] reconcile: could not correct #$n — left as-is."
    fi
  done <<< "$done_issues"
}

# ── Lane reconciler (#3355) ──────────────────────────────────────────────────
#
# triage-inbox.sh reads only `--label inbox` and the drain reads only `agent-ready*`, so
# an open issue carrying NO lane label is invisible to every producer (103 of 1029 were,
# on 2026-10-30, including the drain bug #2699). Nothing asserted that every open issue
# sits in a lane; triage validated what it was given and never that it was given all.
#
# A lane label is any label an actor reads: inbox, agent-* (ready, ready-specify, running,
# done, escalated, ...), hold:*, needs-review, needs-human-review, needs-info, blocked-by*, parked.
# unlaned_numbers is the pure decision (stdin: `gh issue list --json number,labels`,
# stdout: one number per issue with no lane label). It needs jq; without it the caller
# reports loudly instead of guessing.
unlaned_numbers() {
  jq -r '.[] | select(([.labels[].name | select(
      . == "inbox" or . == "needs-review" or . == "needs-human-review" or . == "needs-info" or . == "parked"
      or startswith("agent-") or startswith("hold:") or startswith("blocked-by")
    )] | length) == 0) | .number'
}

# Adds `inbox` to every open issue with no lane label and ALWAYS prints the count, even
# when zero (invariant 2: never silent). Never fatal: a failed query or edit is printed
# loudly and the cycle goes on; an unreadable list is NOT read as "no unlaned issues".
reconcile_unlaned_issues() {
  local json nums n count=0 failed=0
  if ! command -v jq >/dev/null 2>&1; then
    echo "[drain] lane check: jq missing — could not look for issues with no lane label (#3355)."
    return 0
  fi
  if ! json=$(gh issue list --repo "$REPO" --state open --limit 5000 --json number,labels 2>/dev/null); then
    echo "[drain] lane check: could not list open issues — NOT evidence that every issue has a lane (#3355)."
    return 0
  fi
  local listed
  listed=$(printf '%s' "$json" | jq 'length' 2>/dev/null || echo 0)
  if [[ "$listed" -ge 5000 ]]; then
    echo "[drain] lane check: open-issue list hit the 5000 limit — issues beyond it were NOT checked (#3355)."
  fi
  if ! nums=$(printf '%s' "$json" | unlaned_numbers); then
    echo "[drain] lane check: could not parse the issue list — NOT evidence that every issue has a lane (#3355)."
    return 0
  fi
  # Issues the chief-of-staff runner parked on purpose carry a comment ending "Do not
  # re-triage" (triage reads title and body only, so it would never see that comment).
  # A failed or unreadable search must not read as "nothing parked": edit nothing.
  local pjson parked
  if ! pjson=$(gh issue list --repo "$REPO" --state open --limit 5000 \
        --search '"Do not re-triage" in:comments' --json number 2>/dev/null); then
    echo "[drain] lane check: could not search for parked issues — NO edits this pass, NOT evidence that nothing is parked (#3355)."
    return 0
  fi
  if ! parked=$(printf '%s' "$pjson" | jq -r '.[].number' 2>/dev/null); then
    echo "[drain] lane check: could not parse the parked-issue search — NO edits this pass (#3355)."
    return 0
  fi
  if [[ "$(printf '%s' "$pjson" | jq 'length' 2>/dev/null || echo 0)" -ge 5000 ]]; then
    echo "[drain] lane check: parked-issue search hit the 5000 limit — some parked issues may be re-triaged (#3355)."
  fi
  # main-red reports are filed by main-red-watch for a human, and no queue reads them.
  local red
  red=$(printf '%s' "$json" | jq -r '.[] | select(any(.labels[]; .name == "main-red")) | .number' 2>/dev/null) || red=""
  local skipped_parked=0 skipped_red=0
  while read -r n; do
    [[ -n "$n" ]] || continue
    if grep -qxF "$n" <<< "$parked"; then
      skipped_parked=$((skipped_parked + 1))
      continue
    fi
    if grep -qxF "$n" <<< "$red"; then
      skipped_red=$((skipped_red + 1))
      continue
    fi
    if gh issue edit "$n" --repo "$REPO" --add-label inbox >/dev/null 2>&1; then
      count=$((count + 1))
    else
      failed=$((failed + 1))
      echo "[drain] lane check: could not add inbox to #$n — left as-is."
    fi
  done <<< "$nums"
  echo "[drain] lane check: ${count} open issue(s) had no lane label and got inbox; ${failed} could not be labelled (#3355)."
  echo "[drain] lane check: skipped ${skipped_parked} parked on purpose (Do not re-triage) and ${skipped_red} main-red report(s) (#3355)."
}

# Never fatal: a reconciler exists to reduce drift, and must not become a new way for
# a cycle to die. Failures are reported, then the cycle proceeds.
reconcile_labels() {
  reconcile_stale_claims || echo "[drain] reconcile: stale-claim pass errored — continuing."
  reconcile_done_issues  || echo "[drain] reconcile: agent-done pass errored — continuing."
  reconcile_unlaned_issues || echo "[drain] reconcile: lane check errored — continuing."
}

# record_delegated_approvals: Step 0b of a cycle (#2981, DR-108). For content that a
# MERGED pull request left without a current approval record, opens the approval pull
# request as minspec-sdd[bot] under a live delegation. Every decision is the caller's
# (scripts/lib/delegated-approval-caller.ts), which fails closed on any unreadable input
# and asks the same predicate the approval validator uses; this stage only runs it. It
# never merges, never arms auto-merge, and spends no Claude quota (no agent launches).
#
# Not a gate, so it never fails the cycle: a refused or errored run is printed LOUDLY
# with the caller's own JSON reason above it, and the cycle goes on. Uses the scripts
# the cycle runs (the verified run dir when ensure_fresh_run_dir found it current), so
# what it executes is origin/main's code. Off: MINSPEC_DRAIN_DELEGATED_APPROVAL=0.
DELEGATED_APPROVAL_CMD="${MINSPEC_DRAIN_DELEGATED_APPROVAL_CMD:-}"
record_delegated_approvals() {
  if [[ "${MINSPEC_DRAIN_DELEGATED_APPROVAL:-1}" == "0" ]]; then
    echo "[drain] delegated approval: off (MINSPEC_DRAIN_DELEGATED_APPROVAL=0)."
    return 0
  fi
  local max="${MINSPEC_DRAIN_DELEGATED_APPROVAL_MAX:-5}"
  if [[ ! "$max" =~ ^[1-9][0-9]*$ ]]; then
    echo "[drain] WARNING: delegated approval NOT run: MINSPEC_DRAIN_DELEGATED_APPROVAL_MAX='${max}' is not a positive integer." >&2
    return 0
  fi
  local scripts_dir root rc=0
  scripts_dir="$(dirname "$REMEDIATE")"
  root="$(cd "${scripts_dir}/.." && pwd)"
  local -a cmd
  if [[ -n "$DELEGATED_APPROVAL_CMD" ]]; then
    cmd=("$DELEGATED_APPROVAL_CMD")
  else
    if [[ ! -f "${scripts_dir}/lib/delegated-approval-caller.ts" ]]; then
      echo "[drain] WARNING: delegated approval NOT run: no caller at ${scripts_dir}/lib/delegated-approval-caller.ts." >&2
      return 0
    fi
    cmd=(npx --no-install tsx "${scripts_dir}/lib/delegated-approval-caller.ts")
  fi
  echo "[drain] delegated approval: recording approvals for merged, covered content (max ${max})..."
  ( cd "$root" && "${cmd[@]}" --repo-root "$root" --repo "$REPO" --max "$max" --write ) || rc=$?
  case "$rc" in
    0) echo "[drain] delegated approval: done (outcomes in the report above)." ;;
    1) echo "[drain] WARNING: delegated approval REFUSED this cycle (caller exit 1) - nothing recorded. The reason is in the report above; this is not an empty queue." >&2 ;;
    *) echo "[drain] WARNING: delegated approval FAILED for at least one artifact (caller exit ${rc}) - see the report above." >&2 ;;
  esac
  return 0
}

# close_finished_specs: Step 0d of a cycle (#1595). Nothing wrote `phases.implement: done`
# when a spec's build landed, so the implementing -> done lane never moved without a human.
# This runs scripts/lib/close-finished-specs.ts, which owns every decision: on a fresh
# worktree of origin/main it closes each spec the `implement.finished-not-closed` gate calls
# finished (approved, every task ticked, every implements: path on disk), cites the merged
# commit that ticked its list, and opens ONE pull request as minspec-sdd[bot]. It never
# merges, never arms auto-merge, never ticks a task, and spends no Claude quota.
#
# Not a gate, so it never fails the cycle: a refused or errored run is printed LOUDLY with
# the producer's JSON report above it, and the cycle goes on.
# Off: MINSPEC_DRAIN_CLOSEOUT=0. Per-cycle cap: MINSPEC_DRAIN_CLOSEOUT_MAX (default 10).
CLOSEOUT_CMD="${MINSPEC_DRAIN_CLOSEOUT_CMD:-}"
close_finished_specs() {
  if [[ "${MINSPEC_DRAIN_CLOSEOUT:-1}" == "0" ]]; then
    echo "[drain] spec close-out: off (MINSPEC_DRAIN_CLOSEOUT=0)."
    return 0
  fi
  local max="${MINSPEC_DRAIN_CLOSEOUT_MAX:-10}"
  if [[ ! "$max" =~ ^[1-9][0-9]*$ ]]; then
    echo "[drain] WARNING: spec close-out NOT run: MINSPEC_DRAIN_CLOSEOUT_MAX='${max}' is not a positive integer." >&2
    return 0
  fi
  local scripts_dir root rc=0
  scripts_dir="$(dirname "$REMEDIATE")"
  root="$(cd "${scripts_dir}/.." && pwd)"
  local -a cmd
  if [[ -n "$CLOSEOUT_CMD" ]]; then
    cmd=("$CLOSEOUT_CMD")
  else
    if [[ ! -f "${scripts_dir}/lib/close-finished-specs.ts" ]]; then
      echo "[drain] WARNING: spec close-out NOT run: no producer at ${scripts_dir}/lib/close-finished-specs.ts." >&2
      return 0
    fi
    cmd=(npx --no-install tsx "${scripts_dir}/lib/close-finished-specs.ts")
  fi
  echo "[drain] spec close-out: closing finished specs (max ${max})..."
  ( cd "$root" && "${cmd[@]}" --repo-root "$root" --repo "$REPO" --max "$max" --write ) || rc=$?
  case "$rc" in
    0) echo "[drain] spec close-out: done (outcomes in the report above)." ;;
    1) echo "[drain] WARNING: spec close-out REFUSED this cycle (producer exit 1) - nothing written. The reason is in the report above; this is not an empty lane." >&2 ;;
    *) echo "[drain] WARNING: spec close-out FAILED mid-write (producer exit ${rc}) - see the report above." >&2 ;;
  esac
  return 0
}

# arm_delegated_spec_merges: Step 0c of a cycle (#2981, DR-108). Spec PRs that step 6b
# held as needs-human-review merge without the founder once delegation DLG-001 covers
# them (queue item dlg2981, 2026-10-21: "y - my aproval is already the Alt-A"). For each
# open, held PR whose files are all under specs/, this runs dispatch-issue.sh's
# `--delegated-spec-merge <pr> --arm` seam, which owns EVERY decision (the delegation
# judge, then mayProceed on the classes left over) and arms auto-merge bound to the head
# it judged, as minspec-sdd[bot]. The prefilter here only saves a judge run on PRs that
# could never qualify; it admits nothing. Never --admin, never a merge of its own.
#
# Not a gate, so it never fails the cycle. A denial is the expected answer for most PRs
# and is printed as one line with its reason; an arm that failed after admission, an
# unreadable PR list, or a list cut off at its limit is printed LOUDLY on stderr.
# Off: MINSPEC_DRAIN_DELEGATED_MERGE=0. Per-cycle cap: MINSPEC_DRAIN_DELEGATED_MERGE_MAX.
#
# The cap ROTATES (MINSPEC_DRAIN_DELEGATED_MERGE_CURSOR, the last PR judged). The cap
# counts every judgement, held or armed, and a held PR is usually held again next cycle
# (handed to the founder, hold:human). Judged oldest-first from the top
# every cycle, the oldest held PRs took the whole cap: on 2026-10-30 seven of them filled
# seven of ten slots, twelve cycles in a row ended "0 armed of 10 judged", and 36 newer
# spec PRs were never judged. Each cycle now resumes after the last PR judged and wraps,
# so every candidate is judged within ceil(candidates / cap) cycles. The cursor only
# orders the work; it admits nothing, so an unreadable one starts from the oldest.
arm_delegated_spec_merges() {
  local cursor_file="${MINSPEC_DRAIN_DELEGATED_MERGE_CURSOR:-/tmp/minspec-drain-delegated-merge.cursor}"
  if [[ "${MINSPEC_DRAIN_DELEGATED_MERGE:-1}" == "0" ]]; then
    echo "[drain] delegated spec merge: off (MINSPEC_DRAIN_DELEGATED_MERGE=0)."
    return 0
  fi
  local max="${MINSPEC_DRAIN_DELEGATED_MERGE_MAX:-10}" limit=500
  if [[ ! "$max" =~ ^[1-9][0-9]*$ ]]; then
    echo "[drain] WARNING: delegated spec merge NOT run: MINSPEC_DRAIN_DELEGATED_MERGE_MAX='${max}' is not a positive integer." >&2
    return 0
  fi
  local rows count candidates pr out rc armed=0 tried=0 errfile gh_err="" attempt
  errfile=$(mktemp) || errfile=/dev/null
  # One retry (#3098): the read failed intermittently (2 of 9 cycles) and skipped every
  # delegated merge for the whole cycle. Each attempt's stderr is kept so a persistent
  # failure names its cause in the WARNING instead of discarding it.
  # A held spec PR carries `needs-human-review` (opened by the drain) OR `awaiting-approval`
  # (opened by a CoS/agent session outside it, #3123). `gh pr list --label` ANDs repeated
  # flags, so each hold label is its own read; the results are merged and de-duplicated by
  # PR number. Selection stays a prefilter: the seam's judge is the only decider.
  local label one_rows="" all_rows="[]"
  for label in needs-human-review awaiting-approval; do
    one_rows=""
    rc=1
    for attempt in 1 2; do
      if one_rows=$(gh pr list --repo "$REPO" --state open --label "$label" --limit "$limit" \
           --json number,isDraft,autoMergeRequest,headRefName,files 2>"$errfile"); then
        rc=0
        break
      fi
      gh_err=$(tr '\n' ' ' < "$errfile" 2>/dev/null | cut -c1-500 || true)  # swallow-ok: diagnostic text only; the failure itself is reported below
      # A failed read is the authoritative sign of a dead credential (#3400): this step runs
      # after an hour-long cycle's first reads, so the bot token is often stale here. Re-mint
      # in THIS shell (the next read, every later step and every child inherit it), exactly
      # as _read_queue does; the retry then runs at once. A broker that hands back the same
      # token re-mints nothing, and the plain sleep-and-retry below stays as it was.
      if gh_bot_reauth_read; then
        echo "[drain] the delegated-merge read (label ${label}) failed and the credential was stale — re-minted, retrying." >&2
      elif (( attempt == 1 )); then
        sleep "${MINSPEC_DRAIN_DELEGATED_MERGE_RETRY_SLEEP:-5}"
      fi
    done
    if (( rc != 0 )); then
      [[ "$errfile" == /dev/null ]] || rm -f "$errfile"
      echo "[drain] WARNING: delegated spec merge NOT run: the held PR list (label ${label}) could not be read after 2 attempts (gh stderr: ${gh_err:-<empty>}). This is not an empty queue." >&2
      return 0
    fi
    if ! count=$(printf '%s' "$one_rows" | jq 'length' 2>/dev/null); then
      [[ "$errfile" == /dev/null ]] || rm -f "$errfile"
      echo "[drain] WARNING: delegated spec merge NOT run: the held PR list (label ${label}) did not parse." >&2
      return 0
    fi
    if (( count >= limit )); then
      [[ "$errfile" == /dev/null ]] || rm -f "$errfile"
      echo "[drain] WARNING: delegated spec merge NOT run: the held PR list (label ${label}) returned ${count}, its limit; it may be cut off." >&2
      return 0
    fi
    all_rows=$(jq -n --argjson a "$all_rows" --argjson b "$one_rows" '$a + $b') || {
      [[ "$errfile" == /dev/null ]] || rm -f "$errfile"
      echo "[drain] WARNING: delegated spec merge NOT run: could not merge the held PR lists." >&2
      return 0
    }
  done
  [[ "$errfile" == /dev/null ]] || rm -f "$errfile"
  rows=$(printf '%s' "$all_rows" | jq -c 'unique_by(.number)')

  # Already-armed PRs are skipped (the arm stands); so are drafts and any PR with a
  # file outside specs/. Oldest first, so the longest-held spec goes first.
  #
  # A PR carrying a plan artifact that the judge is CERTAIN to deny is skipped too, by name.
  # On 2026-10-30, 21 of 26 candidates were plan PRs the judge refused by name (#2980), and
  # a cycle ended "0 armed of 10 judged" with #3391 waiting behind them. DR-121 (accepted
  # 2026-11-11, build #3586) admits a plan-only PR for ONE spec whose spec is approved on
  # main, so those now reach the judge: skipping them was the starvation of 2026-11-14,
  # when 27 such PRs sat "not judged" while every one of them met DR-121. A plan artifact
  # mixed with any other path, or plans for two specs, is still denied whatever else is
  # true (plan-mixed-diff, scripts/lib/delegated-merge.ts), so it still takes no slot.
  # The regexes are pinned to the judge's PLAN_ARTIFACT and SPEC_PLAN_PATH by the parity
  # test in drain-delegated-merge.test.ts. Skipping only removes: nothing here admits a PR.
  local plan_only plan_jq
  plan_jq='def plan: any(.files[]; .path | test("(^|/)(design|tasks)\\.md$"));
    def oneplan: all(.files[]; .path | test("^specs/[^/]+/SPEC-[0-9]+-[^/]+/(design|tasks)\\.md$"))
      and ([.files[].path | sub("/[^/]+$"; "")] | unique | length) == 1;
    def held: select(.isDraft | not) | select(.autoMergeRequest == null)
      | select((.files | length) > 0 and all(.files[]; .path | startswith("specs/")));'
  plan_only=$(printf '%s' "$rows" | jq -r "${plan_jq}"' [.[] | held
      | select(plan and (oneplan | not))
      | .number] | sort | map("#\(.)") | (if length > 0 then "\(length) held PR(s) mix a plan artifact with other paths or specs (#2980, DR-121 s2.2), not judged: \(join(" "))" else empty end)' 2>/dev/null) || {
    echo "[drain] WARNING: delegated spec merge NOT run: could not filter the held PR list." >&2
    return 0
  }
  [[ -z "$plan_only" ]] || echo "[drain] delegated spec merge: ${plan_only}"
  candidates=$(printf '%s' "$rows" | jq -r "${plan_jq}"' [.[] | held
      | select((plan | not) or oneplan)
      | .number] | sort | .[]' 2>/dev/null) || {
    echo "[drain] WARNING: delegated spec merge NOT run: could not filter the held PR list." >&2
    return 0
  }
  if [[ -z "$candidates" ]]; then
    echo "[drain] delegated spec merge: no held spec-only PRs."
    return 0
  fi
  # Resume after the last PR judged, then wrap to the oldest (see the header).
  local cursor="" last=""
  cursor=$(head -n 1 "$cursor_file" 2>/dev/null | tr -d '[:space:]' || true)  # swallow-ok: ordering only, an absent cursor is the first cycle
  if [[ "$cursor" =~ ^[0-9]+$ ]]; then
    candidates=$(awk -v c="$cursor" '$1 > c' <<< "$candidates"; awk -v c="$cursor" '$1 <= c' <<< "$candidates")
  fi
  # No dlg-approve ordering (#3949): every real approval PR changes the spec AND its
  # `.minspec/approvals/<path>.json` sidecar, so the spec-only prefilter above never admits
  # one, and the judge would refuse it (path-out-of-scope). Merging approval PRs belongs to
  # the DR-119 lane (#3379), not this arm.
  while read -r pr; do
    [[ -n "$pr" ]] || continue
    if (( tried >= max )); then
      echo "[drain] delegated spec merge: per-cycle cap ${max} reached; the rest wait for the next cycle."
      break
    fi
    tried=$((tried + 1))
    last="$pr"
    out=$(bash "$DISPATCH" --delegated-spec-merge "$pr" --arm 2>/dev/null) && rc=0 || rc=$?
    out=$(printf '%s\n' "$out" | grep -v '^[[:space:]]*$' | tail -n 1 || true)  # swallow-ok: grep -v exits 1 when the seam printed nothing, which is reported below as an unreadable result
    case "$rc" in
      0) armed=$((armed + 1))
         # A plan PR (DR-121 s2.4) is merged directly, not armed; the count is still one admitted.
         if [[ "$(printf '%s' "$out" | jq -r '.mergeMode // ""' 2>/dev/null || true)" == "direct" ]]; then  # swallow-ok: wording only, an unreadable mode prints "armed" and decides nothing
           echo "[drain] delegated spec merge: #${pr} merged (plan, DR-121) - $(printf '%s' "$out" | jq -r '"\(.delegationId) at \(.headSha)"' 2>/dev/null || echo "$out")"
         else
           echo "[drain] delegated spec merge: #${pr} armed - $(printf '%s' "$out" | jq -r '"\(.delegationId) at \(.headSha)"' 2>/dev/null || echo "$out")"
         fi ;;
      1) echo "[drain] delegated spec merge: #${pr} held - $(printf '%s' "$out" | jq -r '"\(.reason): \(.detail)"' 2>/dev/null || echo "unreadable verdict: ${out:-<none>}")" ;;
      *) echo "[drain] WARNING: delegated spec merge: #${pr} was admitted but NOT armed (seam exit ${rc}): ${out:-<no output>}" >&2 ;;
    esac
  done <<< "$candidates"
  if [[ -n "$last" ]] && ! { printf '%s\n' "$last" > "$cursor_file"; } 2>/dev/null; then
    echo "[drain] WARNING: delegated spec merge: could not record the cursor at ${cursor_file}; next cycle starts from the oldest PR again." >&2
  fi
  echo "[drain] delegated spec merge: ${armed} armed of ${tried} judged."
  return 0
}

# sweep_open_prs: Step 3 of a cycle. Sweep open PRs for FIXABLE problems and
# auto-remediate them (conflicts are surfaced, not touched). remediate-pr.sh owns ALL
# the decision-making — branch-prefix scope, classification, attempt caps — so the
# drain stays thin and there is ONE source of truth for what "fixable" means. We only
# enumerate open, non-draft PRs and hand each to it; a clean/out-of-scope PR self-skips
# cheaply (one gh fetch, no agent). Disable with MINSPEC_DRAIN_REMEDIATE_PRS=0.
#
# Returns 0 when the sweep is done (or switched off), and 42 when a remediation ended
# on the CLI's own limit notice, with the pause cause recorded: the caller returns
# that from run_cycle as it stands.
#
# A function, and not the tail of run_cycle it used to be, because it now has two
# callers (#2582): the end of an ordinary cycle, and a cycle whose only ready work is
# spec-writing with spec-writing switched off, which has nothing to dispatch and
# must still get here. The body is the old block, moved and not edited, so where a
# comment in it says "the dispatch loop above" it means run_cycle's.
sweep_open_prs() {
  # Globals, not locals: the callers read them after the sweep to decide whether the
  # cycle was clean (#2868).
  SWEEP_PRS_SEEN=0
  SWEEP_FETCH_FAILURES=0
  if [[ "${MINSPEC_DRAIN_REMEDIATE_PRS:-1}" != "0" ]]; then
    # The dispatch loop above may have run for hours. Same reason as the per-item
    # refresh: the sweep's own enumeration is a read, and remediate-pr.sh is a child
    # that inherits this token.
    gh_bot_warm_read
    local open_prs open_rows open_count pr rcap rout sweep_quota_verdict
    # An explicit --limit (#2975): gh's default is 30, so without one the sweep silently
    # saw half of a 61-PR pile. One row per open PR, drafts included, so the count below
    # is the count gh RETURNED and can be compared with the limit.
    local pr_limit="${MINSPEC_DRAIN_PR_SWEEP_LIMIT:-500}"
    local open_rc=0
    open_rows=$(gh pr list --repo "$REPO" --state open --limit "$pr_limit" --json number,isDraft \
      --jq '.[] | "\(.number) \(.isDraft)"' 2>/dev/null) || open_rc=$?
    if (( open_rc != 0 )) && gh_bot_reauth_read; then   # dead credential: re-mint in this shell, retry once (#3400)
      echo "[drain] the open-PR list failed and the credential was stale — re-minted, retrying once." >&2
      open_rows=$(gh pr list --repo "$REPO" --state open --limit "$pr_limit" --json number,isDraft \
        --jq '.[] | "\(.number) \(.isDraft)"' 2>/dev/null || true)  # swallow-known: #1855 a failed query reads as no open PRs to remediate
    fi
    open_count=0
    [[ -n "$open_rows" ]] && open_count=$(printf '%s\n' "$open_rows" | wc -l | tr -d ' ')
    # Fail closed (#2975): a read that came back exactly at the limit may have been cut
    # off, and a capped read is not "all open PRs".
    if (( open_count >= pr_limit )); then
      echo "[drain] CYCLE FAILED: the open-PR read returned ${open_count} rows, the limit (${pr_limit}) — it may be truncated, so the sweep would silently skip PRs (#2975). Raise MINSPEC_DRAIN_PR_SWEEP_LIMIT." >&2
      return 1
    fi
    open_prs=$(awk '$2=="false"{print $1}' <<<"$open_rows")
    if [[ -n "$open_prs" ]]; then
      echo "[drain] sweeping $(echo "$open_prs" | wc -l | tr -d ' ') open PR(s) for fixable problems..."
      for pr in $open_prs; do
        # Admission control per REMEDIATION, not just per cycle (#2587) — the same
        # shape admit_next_dispatch gives dispatch (#2573), reused here rather than
        # called directly: that function is defined INSIDE run_cycle, only once
        # execution reaches its dispatch section, and this sweep has a second call
        # site (line ~1444) that can run before that point in a cycle's FIRST call.
        # A long PR list makes this loop run for hours exactly as the dispatch loop
        # does, and remediate-pr.sh launches an agent for any PR it classifies as
        # fixable (scripts/remediate-pr.sh:814) — so a cycle admitted under the cap
        # can cross it mid-sweep and keep launching until the list ends.
        #
        # Asked before EVERY PR, including ones remediate-pr.sh is about to skip
        # without spending an agent on them at all (a clean PR, one only behind
        # `main`). remediate-pr.sh is the one thing that knows which PRs those are
        # — it decides after its own fetch — and reproducing that classification
        # here, just to skip the gate ask for a non-agent PR, is left as a possible
        # follow-up (see the issue this fixes) rather than folded into this loop.
        if ! sweep_quota_verdict=$(quota_gate); then
          echo "[drain] $sweep_quota_verdict — holding the rest of the PR sweep for the window."
          QUOTA_PAUSE_CAUSE="gate"
          return 42
        fi
        # Same quota discipline as dispatch: remediation may launch claude, which
        # exits 0 even under a usage limit — the signal is in the OUTPUT. Capture
        # + classify; a quota hit pauses the whole cycle (loop backs off). Only the
        # CLI's own notice counts: a refreshed PR's `HEAD is now at <subject>` is not
        # one, which is what paused the drain at 18:11 on 2026-09-30 (#2233).
        # Per-PR token refresh (#2868): the warm above runs once, and one long
        # remediation can outlive the ~1h App token for every PR after it.
        gh_bot_warm_read
        SWEEP_PRS_SEEN=$(( SWEEP_PRS_SEEN + 1 ))
        rcap=$(mktemp)
        "$REMEDIATE" "$pr" 2>&1 | tee "$rcap" || true
        rout=$(cat "$rcap" 2>/dev/null || true); rm -f "$rcap"  # swallow-ok: the capture file is written by this script moments earlier and removed on the same line; absent means the launch produced no output
        # A skipped remediation must not read as a clean one (#2868).
        if grep -q "ERROR: could not fetch PR" <<<"$rout"; then
          SWEEP_FETCH_FAILURES=$(( SWEEP_FETCH_FAILURES + 1 ))
          echo "[drain] WARNING: could not fetch PR #$pr — its remediation was skipped this cycle (#2868); the cause is in the output above." >&2
        fi
        if is_quota <<<"$rout"; then
          echo "[drain] Claude usage-limit signal while remediating PR #$pr — pausing this cycle (will back off, not fail)."
          QUOTA_PAUSE_CAUSE="${QUOTA_PAUSE_CAUSE:-signal}"; QUOTA_TEXT_SEEN=1
          return 42
        fi
      done
    fi
  fi
  return 0
}

# _sweep_fetch_verdict — roll up the sweep's PR fetch failures (#2868).
#
# Some failures print a WARNING per PR and the cycle still ends "cycle done."; 8 skipped
# remediations in a row were invisible. Says so on stderr, and returns 1 (the existing
# transient-error code; run_loop counts consecutive 1s) only when EVERY PR the sweep
# touched failed to fetch — the same all-failed scope as #2140, since a partial failure
# already has its own WARNING and the PR is retried next cycle.
_sweep_fetch_verdict() {
  local n="${SWEEP_FETCH_FAILURES:-0}" seen="${SWEEP_PRS_SEEN:-0}"
  (( n > 0 )) || return 0
  echo "[drain] SWEEP NOT CLEAN: ${n} of ${seen} open PR(s) could not be fetched, so their remediation was skipped this cycle (#2868). See the gh error text above each." >&2
  if (( n == seen )); then
    echo "[drain] CYCLE FAILED: every PR fetch in the sweep failed — likely a dead credential, not a quiet backlog." >&2
    return 1
  fi
  return 0
}

# ── The queue read — ONE definition, two consumers ────────────────────────────
#
# _ready_numbers <label> — open issue numbers for one label, or a LOUD failure.
#
# #1855's mechanism, in one line: `gh issue list ... 2>/dev/null || true` collapses
# "the query failed" into "the queue is empty", and every caller below reports empty
# as a finished cycle. Measured 2026-09-21: this loop logged
# "no agent-ready / agent-ready-specify issues after triage — cycle done" 47 times
# while the repo held 119 `agent-ready` + 326 `agent-ready-specify` open issues. The
# log was current to the second and the loop was alive, so both of the obvious
# health probes came back green; the only probe that catches it is comparing this
# count against an independently obtained one.
#
# Failure and emptiness are different answers and must not share a representation.
# This prints numbers on stdout and returns gh's own status, so an empty queue is a
# SUCCESS with no output and a broken query is a non-zero the caller must handle.
# gh's stderr is deliberately NOT redirected — the message that would have named the
# cause ("please run: gh auth login") was being discarded.
#
# The FETCH is deliberately uncapped in practice (#2197). It used to carry the same
# cap that gated dispatch volume, which meant the #2196 ranker only ever saw the
# newest `_dispatch_cap` issues per label — `gh issue list` returns newest first, so
# an older, higher-value issue could never even become a candidate, however it would
# have ranked. The read and the dispatch-volume decision are two different questions;
# capping at read time answered both with one number and got the first one wrong.
#
# `_ready_fetch_limit` is still EXPLICIT and announced, for the reason the old cap
# was too: `gh issue list` defaults to 30 and says nothing, so an uncapped-looking
# call still needs a real number, or it silently becomes the same bug one zero later.
# The caller warns when a result lands exactly on this fetch limit.
_ready_fetch_limit="${MINSPEC_DRAIN_QUEUE_FETCH_LIMIT:-1000}"
_ready_numbers() {
  gh issue list --repo "$REPO" --label "$1" --limit "$_ready_fetch_limit" \
    --json number --jq '.[].number'
}

# _dispatch_cap — how many issues this CYCLE dispatches, applied AFTER ranking
# (#2197) rather than at the read above. Same env var and default as the old
# read-time cap (MINSPEC_DRAIN_QUEUE_LIMIT, 30): the knob a human already knows
# didn't need a new name, only a new point of application.
#
# It counts dispatches that START (#2641). An issue the dispatcher refuses before doing
# any work does not use one, so a cycle may OFFER more issues than this; it never starts
# more. The counting is in run_cycle's dispatch loops (slots_used, book_dispatch).
#
# _queue_limit <raw>: the limit as a whole number of dispatches, or nothing and a
# non-zero status when <raw> is not one.
#
# The limit is compared in arithmetic, and bash arithmetic does two things to a value it
# is handed raw. One it cannot evaluate (`5x`, `2.5`, `1e3`) makes the comparison an
# ERROR, and an error in a test reads as false: on `main` the trim sat inside such a
# test, so a mistyped limit skipped the trim and the whole ready set was dispatched. And
# it EVALUATES what it is given: a limit of `ready_total[$(command)]` ran the command
# (the name has to be a variable that is set; an unset one stops on `set -u` first).
# Nothing but digits reaches arithmetic now.
#
# Leading zeros are decimal, as `head -n` read them (`010` is ten; arithmetic alone would
# call it eight and refuse `08`). Whitespace around the value is dropped. Nine digits at
# most, so the conversion cannot overflow.
_queue_limit() {
  local raw="${1-}"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  [[ "$raw" =~ ^[0-9]{1,9}$ ]] || return 1
  printf '%s' "$(( 10#$raw ))"
}

# A limit that cannot be read is not "no limit", and it is not the default either:
# somebody asked for something else. Nothing is dispatched until it is a number, and
# every cycle says so where the log carries it (run_cycle), not once at start-up where
# only the launcher sees it.
_dispatch_cap_unreadable=0
if ! _dispatch_cap="$(_queue_limit "${MINSPEC_DRAIN_QUEUE_LIMIT:-30}")"; then
  _dispatch_cap=0
  _dispatch_cap_unreadable=1
fi

# DRAIN_SPECIFY — whether this drain dispatches spec-writing work (#2582). 1, the
# default, is the behaviour there has always been: both ready queues are dispatched.
# At 0 the `agent-ready-specify` queue is still READ, so a cycle can say how much it is
# leaving, and then left alone. Spec drafts were being written faster than they were
# read (87 pull requests awaiting approval and 272 issues still queued behind them on
# 2026-10-07), and the only other ways to stop them were to pause the whole drain or to
# strip a label from every one of those issues.
#
# The switch is on the QUEUE, which is the label. dispatch-issue.sh decides how an issue
# runs from its verdict record, not from the label that queued it (#983), and that is
# not changed here: this decides what is handed to it.
#
# Anything that is neither 0 nor 1 is read as 0, and run_cycle says so every cycle. The
# knob exists to stop spending, so the reading that spends nothing is the safe one for
# a value nobody can interpret; `off` or `false` quietly meaning "on" would be a knob
# that lies about what it is doing.
DRAIN_SPECIFY="${MINSPEC_DRAIN_SPECIFY:-1}"

# SPECIFY_MAX_HELD — backpressure on spec-writing (#2939). The switch above is manual and
# lives in a launcher's environment, so every restart of the drain turned spec-writing
# back on: the same pile of held drafts formed three times (2026-10-07, 2026-10-16,
# 2026-10-18, the last at 62). Every spec draft is withheld from auto-merge as
# approval-or-acceptance, so writing more while that many already wait on a human spends
# quota on work nothing can land. With the switch on, each cycle counts the drain's own
# open spec-draft pull requests held for a human (`needs-human-review` on an
# `agent/issue-*` branch, a file under specs/, the rest under specs/ or docs/decisions/; build PRs are not
# counted, #3570) and leaves the spec-writing queue alone while that count is at or above this
# cap. Builds, triage and remediation are untouched. Anything but a whole number is read
# as 0, which pauses spec-writing: the reading that spends nothing.
SPECIFY_MAX_HELD="${MINSPEC_DRAIN_SPECIFY_MAX_HELD:-10}"

# _held_drain_prs <varname> — count the drain's open SPEC-DRAFT pull requests held for a
# human (#3570: a specs/ file, rest under specs/ or docs/decisions/) INTO a named variable. Returns gh's status: a failed read is not a count of zero, and the
# caller pauses spec-writing on it rather than guess (invariant 2).
_held_drain_prs() {
  local -n _held_out="$1"
  local _held_val _held_rc=0
  # Only SPEC DRAFTS count (#3570): a pull request with AT LEAST ONE file under specs/ and
  # every file under specs/ or docs/decisions/ (a draft ships its decision record and
  # INDEX.md beside it, e.g. #3217; those must still count). A PR touching only
  # docs/decisions/ has no spec file, so it is NOT a draft and is not counted. A held machinery build is waiting on a merge path, not on a spec decision, and
  # counting it paused spec-writing behind 44 builds. A null `files` makes jq fail, which
  # fails the read closed rather than counting 0.
  _held_val=$(gh pr list --repo "$REPO" --state open --label needs-human-review --limit 1000 \
    --json headRefName,files --jq '[.[] | select(.headRefName | startswith("agent/issue-"))
      | select((.files | map(.path)) as $p
          | ($p | any(startswith("specs/"))) and ($p | all(startswith("specs/") or startswith("docs/decisions/"))))] | length') || _held_rc=$?
  if (( _held_rc != 0 )) && gh_bot_reauth_read; then   # dead credential: re-mint in this shell, retry once (#3400)
    echo "[drain] the held-PR count failed and the credential was stale — re-minted, retrying once." >&2
    _held_rc=0
    _held_val=$(gh pr list --repo "$REPO" --state open --label needs-human-review --limit 1000 \
      --json headRefName,files --jq '[.[] | select(.headRefName | startswith("agent/issue-"))
      | select((.files | map(.path)) as $p
          | ($p | any(startswith("specs/"))) and ($p | all(startswith("specs/") or startswith("docs/decisions/"))))] | length') || _held_rc=$?
  fi
  if (( _held_rc != 0 )); then return "$_held_rc"; fi
  [[ "$_held_val" =~ ^[0-9]+$ ]] || return 1
  _held_out="$_held_val"
}

# SPECIFY_MAX_PENDING — the second half of the same brake (#3344). The held count above
# sees a draft only while its pull request is open. Delegated spec merge (Step 0c, #2981)
# lands a covered draft on main at `status: specifying`, which takes it out of that count
# and reopens spec-writing while the draft still waits on Clarify and sign-off: specs at
# specifying on main went from 30 to 77 between 2026-10-27 and 2026-10-29 with the held
# cap reporting PAUSED throughout. So the same decision also counts specs on the tree the
# drain runs from whose frontmatter `status:` is `new` or `specifying`, and leaves the
# spec-writing queue alone while that count is at or above this cap. Same readings as the
# held cap: anything but a whole number is read as 0, and a count nobody read pauses.
SPECIFY_MAX_PENDING="${MINSPEC_DRAIN_SPECIFY_MAX_PENDING:-40}"

# _pending_specs <varname> — count the specs on the tree the drain runs from whose
# frontmatter `status:` is `new` or `specifying`, INTO a named variable. The tree is the
# one the delegated-approval stage reads (the parent of the scripts the cycle runs, so
# origin/main's verified run dir when self-refresh found it current). Only the
# frontmatter counts: a body line quoting `status: specifying` is not a status. Specs
# named in an open `hold:human` issue are excluded (#3698), which needs a `gh issue list`
# read. Returns 1 when the tree has no specs/ folder, the read fails, or the hold:human
# read fails: an uncounted pile is a count nobody read, not zero (invariant 2).
_pending_specs() {
  local -n _pend_out="$1"
  local root _pend_val
  root="$(cd "$(dirname "$REMEDIATE")/.." 2>/dev/null && pwd)" || return 1
  [[ -d "${root}/specs" ]] || return 1
  # specs/<project>/SPEC-NNN-<slug>/requirements.md, the layout this repo's specs use.
  # No pipeline: an empty folder is a count of 0, and awk's own exit is
  # the only status, so a failed read cannot pass as a number.
  local -a _pend_files=()
  local _pend_ng=0
  shopt -q nullglob && _pend_ng=1
  shopt -s nullglob
  _pend_files=("${root}"/specs/*/*/requirements.md)
  (( _pend_ng )) || shopt -u nullglob
  if (( ${#_pend_files[@]} == 0 )); then
    _pend_out=0
    return 0
  fi
  # Specs only a founder act can move do not count (#3698). A hold sits on an open issue OR an
  # open pull request labelled `hold:human`; a spec counts as held only when the hold NAMES it:
  # in its title, or a body line that leads with it (optionally after a list marker), possibly
  # chained ("SPEC-1 and SPEC-2"). A passing mention ("see SPEC-123") excludes nothing, so any
  # doubt counts the spec and pauses. A failed read of EITHER list returns 1: a hold list nobody
  # read is not an empty one (invariant 2).
  local _pend_held _pend_issues _pend_prs _pend_rc=0
  local _pend_jq='.[] | ("@@TITLE@@ " + (.title // "")), (.body // "")'
  _pend_issues=$(gh issue list --repo "$REPO" --state open --label hold:human --limit 1000 \
    --json title,body --jq "$_pend_jq") || _pend_rc=$?
  (( _pend_rc == 0 )) || return 1
  _pend_prs=$(gh pr list --repo "$REPO" --state open --label hold:human --limit 1000 \
    --json title,body --jq "$_pend_jq") || _pend_rc=$?
  (( _pend_rc == 0 )) || return 1
  # A spec whose delegated approval pull request (`dlg-approve/spec-NNN-*`) is auto-merge
  # armed no longer waits for a human or for Clarify (#3825): it passed the delegation judge
  # (or the founder armed it) and GitHub merges it once the branch is current. Counting it
  # kept spec-writing paused for the ~65 minutes each serialized branch update takes. Only an
  # ARMED one is left out: `ai-review:pass` alone is not a ruling by the judge. A disarmed PR
  # or a moved head is counted again next cycle. A failed read pauses, like the holds above.
  local _pend_armed
  _pend_armed=$(gh pr list --repo "$REPO" --state open --limit 1000 \
    --json headRefName,autoMergeRequest \
    --jq '.[] | select(.autoMergeRequest != null) | .headRefName') || _pend_rc=$?
  (( _pend_rc == 0 )) || return 1
  _pend_armed=$(printf '%s\n' "$_pend_armed" | tr -d '\r' | awk '
    match($0, /^dlg-approve\/spec-[0-9]+(-|$)/) {
      t = substr($0, 18); sub(/[^0-9].*$/, "", t); print "SPEC-" t
    }') || return 1
  _pend_held=$(printf '%s\n%s\n%s\n' "$_pend_issues" "$_pend_prs" "$_pend_armed" | tr -d '\r' | awk '
    function emit(t,   r) {
      while (match(t, /SPEC-[0-9]+/)) { print substr(t, RSTART, RLENGTH); t = substr(t, RSTART + RLENGTH) }
    }
    /^@@TITLE@@ / { emit($0); next }
    {
      t = $0
      sub(/^[[:space:]>*_`"-]*/, "", t)
      while (match(t, /^SPEC-[0-9]+/)) {
        print substr(t, RSTART, RLENGTH); t = substr(t, RSTART + RLENGTH)
        if (!match(t, /^[[:space:]]*(,|and|&)[[:space:]]+SPEC-/)) break
        sub(/^[[:space:]]*(,|and|&)[[:space:]]+/, "", t)
      }
    }' | sort -u | tr '\n' ' ')
  _pend_val=$(awk -v held=" ${_pend_held}" '
      function flush() { if (pend && !(index(held, " " sid " ") > 0)) n++; pend = 0; sid = "" }
      FNR == 1 { flush(); fm = ($0 ~ /^---[[:space:]]*$/); next }
      fm && /^---[[:space:]]*$/ { fm = 0; flush(); nextfile }
      fm && /^id:[[:space:]]*/ { v = $0; sub(/^id:[[:space:]]*["'\'']?/, "", v); sub(/["'\''[:space:]#].*$/, "", v); sid = v }
      fm && /^status:[[:space:]]*["'\'']?(new|specifying)["'\'']?[[:space:]]*(#.*)?$/ { pend = 1 }
      END { flush(); print n + 0 }' "${_pend_files[@]}") || return 1
  [[ "$_pend_val" =~ ^[0-9]+$ ]] || return 1
  _pend_out="$_pend_val"
}

# _specify_only <agent-ready numbers> <agent-ready-specify numbers>: the issues that are
# queued for spec-writing and NOT also queued for a build, one per line. An issue in
# both queues is a build (an approved spec leaves the old label beside the new one), so
# it stays in the queue and is not counted as left.
_specify_only() {
  local -A build=()
  local n
  for n in $1; do build[$n]=1; done
  for n in $2; do [[ -n "${build[$n]:-}" ]] || printf '%s\n' "$n"; done
  return 0
}

# _pr_claims <varname> — INTO a named variable, one "<pr> <issue>" line per open pull
# request that closes an issue (#3241): GitHub's closingIssuesReferences, plus a
# `Closes/Fixes/Resolves #N` in the body, because a runner job opens its PR without a
# drain lease and the closing reference is not always parsed yet. Returns gh's status: a
# failed read is not "no PR claims anything", and the caller holds dispatch on it
# (invariant 2).
_pr_claims() {
  local -n _claims_out="$1"
  local _claims_val _claims_rc=0
  local _claims_jq='
      .[] | .number as $pr
      | ([(.closingIssuesReferences // [])[].number]
         + [(.body // "") | match("(?i)\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s*:?\\s+#([0-9]+)"; "g").captures[0].string | tonumber])
      | unique[] | "\($pr) \(.)"'
  _claims_val=$(gh pr list --repo "$REPO" --state open --limit 1000 \
    --json number,body,closingIssuesReferences --jq "$_claims_jq") || _claims_rc=$?
  if (( _claims_rc != 0 )) && gh_bot_reauth_read; then   # dead credential: re-mint in this shell, retry once (#3400)
    echo "[drain] the open-PR claims read failed and the credential was stale — re-minted, retrying once." >&2
    _claims_rc=0
    _claims_val=$(gh pr list --repo "$REPO" --state open --limit 1000 \
      --json number,body,closingIssuesReferences --jq "$_claims_jq") || _claims_rc=$?
  fi
  if (( _claims_rc != 0 )); then return "$_claims_rc"; fi
  _claims_out="$_claims_val"
}

# _drop_pr_claimed <varname> <claims> <issues> — INTO a named variable, <issues> (one per
# line) without those an open pull request already closes (#3241: #3238 was dispatched
# while #3240 `Closes #3238` was open). Names the pull request in one line per issue.
_drop_pr_claimed() {
  local -n _drop_out="$1"
  local _drop_claims="$2" _drop_kept="" _drop_n _drop_pr
  local -A _drop_by=()
  while read -r _drop_pr _drop_n; do
    [[ -n "$_drop_n" && -z "${_drop_by[$_drop_n]:-}" ]] && _drop_by[$_drop_n]="$_drop_pr"
  done <<<"$_drop_claims"
  for _drop_n in $3; do
    if [[ -n "${_drop_by[$_drop_n]:-}" ]]; then
      echo "[drain] skipping #${_drop_n}: open pull request #${_drop_by[$_drop_n]} already closes it (#3241)." >&2
    else
      _drop_kept+="${_drop_n}"$'\n'
    fi
  done
  _drop_out="${_drop_kept%$'\n'}"
}

# _countermand_holds <varname> — INTO a named variable, one line `<issue> <label>` for each
# open ready issue (either ready label) that also wears a countermanding label, naming the
# first such label in the gate's order. Non-zero, and the variable untouched, when either
# the gate's label set or the issue read cannot be had.
#
# Why (#2645): the queue read above sees issue numbers only, and the dispatcher's gate
# (`dispatch-ready-check.sh`) is the one place the countermanding labels are checked. A
# verdict hold, an escalation and the 2026-08-06 hold-label backfill each leave a ready
# label beside the hold, by design, so those issues were offered and refused on every
# cycle. On 2026-11-13 that was all 28 ready issues: the cycle ended "NOTHING DISPATCHED
# ... a stale stamp, re-triage it", a stall alarm for issues correctly waiting on a human.
#
# The label set is READ from the gate (`--countermand-labels`), next to the dispatcher this
# cycle runs (the run dir once ensure_fresh_run_dir has moved DISPATCH there), never
# copied. This is a cheaper first look, not a replacement: the dispatcher's own check is
# unchanged, so a failure here costs the old behaviour (offer, refuse), never a dispatch.
_countermand_holds() {
  local -n _cmh_out="$1"
  local _cmh_gate _cmh_set _cmh_json _cmh_jq _cmh_val _cmh_all="" _cmh_lbl _cmh_rc=0 _cmh_l
  _cmh_gate="$(dirname "$DISPATCH")/dispatch-ready-check.sh"
  _cmh_set="$(bash "$_cmh_gate" --countermand-labels)" || return $?
  [[ -n "$_cmh_set" ]] || return 1
  # Embedded in the jq program as a JSON array: `gh --jq` takes no --arg. Only label-safe
  # names are accepted, so nothing the gate prints can change the program's meaning.
  _cmh_json=""
  while IFS= read -r _cmh_l; do
    [[ "$_cmh_l" =~ ^[A-Za-z0-9:._-]+$ ]] || return 1
    _cmh_json+="${_cmh_json:+,}\"${_cmh_l}\""
  done <<<"$_cmh_set"
  _cmh_jq='.[] | .number as $n | [.labels[].name] as $have
    | ['"[${_cmh_json}]"'[] | select(. as $g | $have | index($g))] | select(length > 0)
    | "\($n) \(.[0])"'
  for _cmh_lbl in agent-ready agent-ready-specify; do
    _cmh_rc=0
    _cmh_val=$(gh issue list --repo "$REPO" --state open --label "$_cmh_lbl" --limit "$_ready_fetch_limit" \
      --json number,labels --jq "$_cmh_jq") || _cmh_rc=$?
    if (( _cmh_rc != 0 )) && gh_bot_reauth_read; then   # dead credential: re-mint in this shell, retry once (#3400)
      echo "[drain] the '${_cmh_lbl}' held-for-a-human read failed and the credential was stale — re-minted, retrying once." >&2
      _cmh_rc=0
      _cmh_val=$(gh issue list --repo "$REPO" --state open --label "$_cmh_lbl" --limit "$_ready_fetch_limit" \
        --json number,labels --jq "$_cmh_jq") || _cmh_rc=$?
    fi
    (( _cmh_rc == 0 )) || return "$_cmh_rc"
    [[ -n "$_cmh_val" ]] && _cmh_all+="${_cmh_val}"$'\n'
  done
  _cmh_out="${_cmh_all%$'\n'}"
}

# _drop_held <varname> <holds> <issues> — INTO a named variable, <issues> (one per line)
# without those <holds> (from _countermand_holds) names. One line names every issue left
# out and its label, so the set stays visible and is never mistaken for a stall (#2645).
_drop_held() {
  local -n _dh_out="$1"
  local _dh_kept="" _dh_n _dh_label _dh_named="" _dh_count=0
  local -A _dh_by=()
  while read -r _dh_n _dh_label; do
    [[ -n "$_dh_n" && -z "${_dh_by[$_dh_n]:-}" ]] && _dh_by[$_dh_n]="$_dh_label"
  done <<<"$2"
  for _dh_n in $3; do
    if [[ -n "${_dh_by[$_dh_n]:-}" ]]; then
      _dh_named+=" #${_dh_n} (${_dh_by[$_dh_n]})"
      _dh_count=$(( _dh_count + 1 ))
    else
      _dh_kept+="${_dh_n}"$'\n'
    fi
  done
  if (( _dh_count > 0 )); then
    echo "[drain] not offered: ${_dh_count} ready issue(s) held for a human by a countermanding label the dispatcher would refuse (#2645):${_dh_named}" >&2
    echo "[drain]   Not a stall: each waits on a human (an escalation or a verdict hold). Clearing the hold label, or scripts/triage-inbox.sh <N>, puts it back in the queue." >&2
  fi
  _dh_out="${_dh_kept%$'\n'}"
}

# _read_queue <varname> <label> — read one label's queue INTO a named variable, and
# recover from a DEAD CREDENTIAL once before giving up.
#
# Why it assigns into a variable instead of printing, which is the whole reason this
# function exists (#2066): the credential lives in the shell's environment, so a re-mint
# is only worth anything in the shell that goes on to use it. Every previous caller read
# the queue as `x="$(_ready_numbers ...)"`, and a command substitution is a SUBSHELL —
# a token minted in there dies with it, the parent keeps the dead one, and the next read
# and every dispatched child inherit the corpse. Called as `_read_queue x label`, this
# runs in the caller's own shell, so one re-mint fixes the rest of the cycle.
#
# Why re-mint at all when gh_bot_warm_read already refreshes on AGE: because age is a
# guess. The host broker serves ONE cached installation token machine-wide and keeps
# serving it after it dies (#2114), so this loop can be handed a token that is already
# old and has no way to know. A read that has actually FAILED is the only authoritative
# signal available, and 2026-09-27 is what ignoring it costs: normal dispatch for an
# hour, then `HTTP 401: Bad credentials` on every read for seven more.
#
# It must not soften the failure, and it does not. gh_bot_reauth_read returns non-zero
# unless a genuinely DIFFERENT credential is now in hand, so a broker serving the same
# dead token means no retry at all; and if the retry fails too, the non-zero status
# propagates and the caller holds loudly. A failed query is never an empty queue
# (#1855, constitution invariant 2).
_read_queue() {
  local __rq_var="$1" __rq_label="$2" __rq_rc=0 __rq_out=""
  __rq_out="$(_ready_numbers "$__rq_label")" || __rq_rc=$?

  if (( __rq_rc != 0 )) && gh_bot_reauth_read; then
    echo "[drain] the '$__rq_label' query failed and the credential was stale — re-minted, retrying once." >&2
    __rq_rc=0
    __rq_out="$(_ready_numbers "$__rq_label")" || __rq_rc=$?
  fi

  printf -v "$__rq_var" '%s' "$__rq_out"
  return "$__rq_rc"
}

run_cycle() {
  local inbox_issues all_ready n out drc cap
  local inbox_rc ready_rc ready_full ready_spec _lbl ready_total
  local ac_halt ac_sig
  local quota_verdict
  local triage_out triage_rc just_labeled_ready

  # Admission control: never START a cycle the quota window cannot finish. This
  # runs before ensure_fresh_run_dir so a deferred cycle costs nothing at all —
  # no git, no gh, no dispatch. Returning 42 reuses the existing quota-pause arm
  # in run_loop, which sleeps and retries rather than counting a failure.
  # QUOTA_TEXT_SEEN is per-cycle: a text signal this cycle routes the rest to the
  # #2233 path. Reset BEFORE the gate, so a gate hold never reads last cycle's value.
  QUOTA_TEXT_SEEN=0
  if ! quota_verdict=$(quota_gate); then
    echo "[drain] $quota_verdict"
    QUOTA_PAUSE_CAUSE="gate"
    return 42
  fi
  # An ADMIT is logged too (#2514). The verdict names the cap in force and its mode, and
  # under a ramp that cap is different every cycle: a log that showed it only on a hold
  # would leave a reader to infer what the drain was allowed for the rest of the week.
  echo "[drain] quota gate — $quota_verdict"
  # Admitted. Whatever pauses this cycle from here on sets its cause (#2233): only a
  # `signal` pause, where a child's text was the sole witness, lets the meter shorten
  # the rest.
  QUOTA_PAUSE_CAUSE=""

  # Keep the credential inside its headroom, in the PARENT shell, before the cycle's
  # first read (#2066). Every read below happens in a `$(...)` subshell and every
  # dispatch in a child process, and both inherit GH_TOKEN from here — so this is the
  # only place a re-mint can benefit more than the one command that paid for it.
  # Deliberately after the quota gate, so a deferred cycle still costs nothing at all.
  # A no-op while the token has headroom, and never fatal: with no key (CI) the reads
  # proceed exactly as they would have, and a broker failure is reported, not raised.
  gh_bot_warm_read

  # #773: refresh the run dir FIRST, so triage/dispatch/remediate all execute the
  # CURRENT orchestration (self-heal, not die-on-stale). Never fatal — on failure it
  # falls back to in-place scripts and the cycle proceeds.
  ensure_fresh_run_dir
  if $RUN_DIR_RESTART; then
    echo "[drain] skipping this cycle: the run dir this drain executes from is behind origin/main (#3747)."
    return 0
  fi

  # Keep USER-FACING dormant shared checkouts current (gated; #168 / DR-051 §4a).
  # Runs every one-shot AND every continuous-loop iteration, which is the whole
  # requirement — it is deliberately AFTER ensure_fresh_run_dir so #773's "refresh
  # before dispatching" guarantee stays literal. The two are independent: the run
  # dir is hard-reset by ensure_fresh_run_dir and is explicitly excluded from the
  # sync loop, so neither can observe the other's effect. Never mutates a live
  # session's tree — fail-safe toward fetch-only.
  sync_shared_checkouts

  # Step 0: reconcile the label board against observable reality (#1306, #1322).
  # Runs BEFORE triage so a cycle never enumerates a queue it already knows is wrong.
  reconcile_labels

  # Step 0b: delegated approvals for merged content (#2981, DR-108). Before triage, so it
  # runs every cycle whatever the queue holds (the empty-queue return below skips the
  # PR sweep, and approvals must not wait on it).
  record_delegated_approvals

  # Step 0c: delegated merges of held spec PRs (#2981, DR-108). Beside 0b and for the
  # same reason: it must run every cycle, including the empty-queue ones.
  arm_delegated_spec_merges

  # Step 0d: close the implement phase of finished specs (#1595). Every cycle, beside 0b,
  # for the same reason: the lane it moves must not wait on a non-empty queue.
  close_finished_specs

  # Step 1: triage inbox issues → labels T1/T2 as agent-ready
  # A failed inbox query must not read as an empty inbox (#1855). Triage is not
  # load-bearing for the cycle the way Step 2 is — nothing downstream depends on it
  # having run — so this warns and carries on to the dispatch queue rather than
  # aborting the whole cycle. It is loud either way; what it must never do is print
  # nothing and look like a quiet inbox.
  inbox_rc=0
  _read_queue inbox_issues "inbox" || inbox_rc=$?
  if (( inbox_rc != 0 )); then
    echo "[drain] WARNING: the inbox query FAILED (gh exit ${inbox_rc}) — this cycle triaged nothing." >&2
    echo "[drain]          That is NOT an empty inbox. See the gh error above for the cause." >&2
    inbox_issues=""
  fi
  # #1855 item 4 — a sanity floor: if triage stamps an issue agent-ready /
  # agent-ready-specify and the ready-set query two steps down comes back empty,
  # those two disagree with each other IN THE SAME CYCLE, which is a stronger
  # signal than either read alone (a stale credential could still make both wrong
  # together, but a read-after-write lag on just the second query cannot). Detected
  # from triage's own success line ("  → #<n>: agent-ready[-specify] ..."), not by
  # re-querying — a second query is exactly the kind of read this bug is about.
  just_labeled_ready=0
  if [[ -n "$inbox_issues" ]]; then
    echo "[drain] triaging $(echo "$inbox_issues" | wc -l | tr -d ' ') inbox issue(s)..."
    for n in $inbox_issues; do
      echo "[drain] triaging #$n..."
      triage_rc=0
      triage_out="$("$TRIAGE" "$n" 2>&1)" || triage_rc=$?
      printf '%s\n' "$triage_out"
      if (( triage_rc != 0 )); then
        echo "[drain] WARNING: triage failed for #$n"
      elif [[ "$triage_out" == *"→ #${n}: agent-ready"* ]]; then
        just_labeled_ready=1
      fi
    done
  fi

  # Step 2: drain whatever is now dispatchable (original + newly triaged).
  #
  # BOTH ready classes (#1169): `agent-ready` (full build) and `agent-ready-specify`
  # (auto-buildable T3/T4 — Specify phase only, DR-076). Two separate `gh issue list`
  # calls because `--label A --label B` is an AND, not an OR: one combined call would
  # silently return the empty intersection and the specify queue would never drain —
  # a verdict nothing dispatches is just a differently-shaped backlog. Which mode each
  # issue runs in is decided by dispatch-issue.sh from the VERDICT RECORD, never from
  # the label that put it in this list (#983).
  # Captured one label at a time, with each status checked. A pipeline into `sort`
  # cannot be used to carry the status even under `pipefail`, because `sort` succeeds
  # on empty input and would mask a failed producer — the same collapse in a new shape.
  ready_rc=0
  _read_queue ready_full "agent-ready" || ready_rc=$?
  ready_spec=""
  if (( ready_rc == 0 )); then
    _read_queue ready_spec "agent-ready-specify" || ready_rc=$?
  fi
  if (( ready_rc != 0 )); then
    echo "[drain] HOLDING: the agent-ready query FAILED (gh exit ${ready_rc})." >&2
    echo "[drain]          This is NOT an empty queue, and reporting it as one is #1855." >&2
    echo "[drain]          Nothing was dispatched this cycle. See the gh error above." >&2
    return 1
  fi
  # No silent caps on the READ: a label that came back exactly at the FETCH limit is
  # almost certainly truncated, and the difference between "1000 ready" and "1000 of
  # 4000 ready" changes what a reader does about it. This is the read-time sibling of
  # the dispatch-time cap NOTE below (#2197) — different limit, different number,
  # same reason: a cap that says nothing looks exactly like the whole queue.
  for _lbl in "agent-ready:$ready_full" "agent-ready-specify:$ready_spec"; do
    if [[ "$(printf '%s' "${_lbl#*:}" | grep -c . || true)" == "$_ready_fetch_limit" ]]; then  # swallow-ok: grep -c exits 1 on zero matches, which cannot equal a positive limit — the comparison below is the decision, not this status
      echo "[drain] NOTE: '${_lbl%%:*}' returned exactly ${_ready_fetch_limit} issue(s) — the fetch cap." >&2
      echo "[drain]       The real queue is probably longer. Raise MINSPEC_DRAIN_QUEUE_FETCH_LIMIT to see it." >&2
    fi
  done
  all_ready="$(printf '%s\n%s\n' "$ready_full" "$ready_spec" | sed '/^$/d' | sort -un)"

  # Spec-writing switched off (#2582, see DRAIN_SPECIFY). Said once per cycle, here,
  # before either return below, so that a cycle with nothing ready says it too: a switch
  # that only spoke when it had something to skip would look, on a quiet day, exactly
  # like a switch that was not set.
  local -a spec_left=()
  if [[ "$DRAIN_SPECIFY" != "1" ]]; then
    mapfile -t spec_left < <(_specify_only "$ready_full" "$ready_spec")
    if [[ "$DRAIN_SPECIFY" == "0" ]]; then
      echo "[drain] spec-writing is switched OFF (MINSPEC_DRAIN_SPECIFY=0): ${#spec_left[@]} agent-ready-specify issue(s) left in the queue, not dispatched. Triage, agent-ready builds and pull request remediation run as usual."
    else
      echo "[drain] spec-writing is switched OFF (MINSPEC_DRAIN_SPECIFY=$(printf '%q' "$DRAIN_SPECIFY") is neither 0 nor 1, so it is read as 0, the setting that spends nothing): ${#spec_left[@]} agent-ready-specify issue(s) left in the queue, not dispatched. Triage, agent-ready builds and pull request remediation run as usual."
    fi
  fi

  # Backpressure (#2939, see SPECIFY_MAX_HELD). Asked only when the switch is on and there
  # is spec-writing to decide, so a quiet queue costs no read. specify_on is what the
  # narrowing below reads: the switch and the backpressure are one decision there.
  local specify_on=0
  [[ "$DRAIN_SPECIFY" == "1" ]] && specify_on=1
  if (( specify_on )); then
    mapfile -t spec_left < <(_specify_only "$ready_full" "$ready_spec")
    if (( ${#spec_left[@]} > 0 )); then
      local held=0 held_rc=0
      if [[ ! "$SPECIFY_MAX_HELD" =~ ^[0-9]+$ ]]; then
        specify_on=0
        echo "[drain] spec-writing is PAUSED: MINSPEC_DRAIN_SPECIFY_MAX_HELD=$(printf '%q' "$SPECIFY_MAX_HELD") is not a whole number, so it is read as 0, the setting that spends nothing: ${#spec_left[@]} agent-ready-specify issue(s) left in the queue, not dispatched. Triage, agent-ready builds and pull request remediation run as usual."
      else
        _held_drain_prs held || held_rc=$?
        if (( held_rc != 0 )); then
          specify_on=0
          echo "[drain] spec-writing is PAUSED: the drain pull requests held for a human could not be counted (exit ${held_rc}; see the gh error above), and a count nobody read is not zero (#2939): ${#spec_left[@]} agent-ready-specify issue(s) left in the queue, not dispatched. Triage, agent-ready builds and pull request remediation run as usual."
        elif (( 10#$held >= 10#$SPECIFY_MAX_HELD )); then
          specify_on=0
          echo "[drain] spec-writing is PAUSED: ${held} drain pull request(s) held for a human (needs-human-review on agent/issue-*), at or above the cap ${SPECIFY_MAX_HELD} (MINSPEC_DRAIN_SPECIFY_MAX_HELD, #2939): ${#spec_left[@]} agent-ready-specify issue(s) left in the queue, not dispatched. Triage, agent-ready builds and pull request remediation run as usual."
        fi
      fi
      # The pile already on main (#3344, see SPECIFY_MAX_PENDING). Asked only while the
      # held cap still leaves spec-writing on, so a cycle prints one PAUSED line at most.
      if (( specify_on )); then
        local pending=0
        if [[ ! "$SPECIFY_MAX_PENDING" =~ ^[0-9]+$ ]]; then
          specify_on=0
          echo "[drain] spec-writing is PAUSED: MINSPEC_DRAIN_SPECIFY_MAX_PENDING=$(printf '%q' "$SPECIFY_MAX_PENDING") is not a whole number, so it is read as 0, the setting that spends nothing: ${#spec_left[@]} agent-ready-specify issue(s) left in the queue, not dispatched. Triage, agent-ready builds and pull request remediation run as usual."
        elif ! _pending_specs pending; then
          specify_on=0
          echo "[drain] spec-writing is PAUSED: the unapproved specs on main could not be counted (either no specs/ folder or an unreadable one under $(printf '%q' "$(dirname "$REMEDIATE")/.."), or the read of open hold:human issues failed: see the gh error above), and a count nobody read is not zero (#3344): ${#spec_left[@]} agent-ready-specify issue(s) left in the queue, not dispatched. Triage, agent-ready builds and pull request remediation run as usual."
        elif (( 10#$pending >= 10#$SPECIFY_MAX_PENDING )); then
          specify_on=0
          echo "[drain] spec-writing is PAUSED: ${pending} spec(s) on main waiting for Clarify or sign-off (status new or specifying), at or above the cap ${SPECIFY_MAX_PENDING} (MINSPEC_DRAIN_SPECIFY_MAX_PENDING, #3344): ${#spec_left[@]} agent-ready-specify issue(s) left in the queue, not dispatched. Triage, agent-ready builds and pull request remediation run as usual."
        fi
      fi
    fi
  fi

  if [[ -z "$all_ready" ]]; then
    # The contradiction is reported ALONGSIDE "cycle done", not instead of it: the
    # query itself succeeded (ready_rc==0, checked above), so this is not the #1855
    # failed-query case and must not return non-zero for it — that would turn a
    # possible read-after-write lag into a false backoff. It is still loud, on its
    # own distinguishable line, independent of the exit status this cycle ends with.
    if (( just_labeled_ready )); then
      echo "[drain] CONTRADICTION: triage just labelled at least one issue agent-ready / agent-ready-specify this cycle, but the ready-set query below came back empty (#1855 sanity floor) — treat the 'cycle done' line with suspicion." >&2
    fi
    echo "[drain] no agent-ready / agent-ready-specify issues after triage — cycle done."
    return 0
  fi

  # With spec-writing off or paused (#2939), what is dispatched is the build queue alone. Narrowed HERE,
  # before ranking and before the dispatch cap: capped first and skipped afterwards, a
  # cap of 2 whose top two were spec-writing issues would dispatch nothing at all, on
  # every cycle, with builds queued behind them.
  if (( ! specify_on )); then
    all_ready="$(printf '%s\n' "$ready_full" | sed '/^$/d' | sort -un)"
    if [[ -z "$all_ready" ]]; then
      # Everything ready is spec-writing. There is nothing to rank or dispatch, but this
      # is NOT the empty queue the return above handles: with the switch on, this cycle
      # would have dispatched and then swept the open PRs, and "pull request remediation
      # still runs" has to stay true when spec-writing is the only work there is. So the
      # sweep runs from here. (That an empty queue skips the sweep at all is #1708's.)
      echo "[drain] nothing to dispatch this cycle: every ready issue is agent-ready-specify. Going on to pull request remediation."
      sweep_open_prs || return $?
      _sweep_fetch_verdict || return $?
      echo "[drain] cycle done."
      return 0
    fi
  fi

  # Open pull request already closes the issue (#3241): never build it twice. A failed read
  # holds ALL dispatch this cycle (fail closed, invariant 2); the PR sweep still runs.
  local pr_claims="" pr_claims_rc=0
  _pr_claims pr_claims || pr_claims_rc=$?
  if (( pr_claims_rc != 0 )); then
    echo "[drain] HOLDING dispatch: the open pull request list could not be read (gh exit ${pr_claims_rc}), so whether one already closes a ready issue is unknown (#3241). Nothing was dispatched this cycle." >&2
    all_ready=""
  else
    _drop_pr_claimed all_ready "$pr_claims" "$all_ready"
    # Held for a human (#2645): left out here, before ranking and the cap, so a queue of
    # held issues reads as what it is rather than as a stall. A failed read filters
    # nothing: the dispatcher's own countermand check still refuses each one.
    local human_holds="" held_rc=0
    _countermand_holds human_holds || held_rc=$?
    if (( held_rc != 0 )); then
      echo "[drain] WARNING: could not read which ready issues are held for a human (exit ${held_rc}); offering all of them, and the dispatcher's own check refuses any that are (#2645)." >&2
    else
      _drop_held all_ready "$human_holds" "$all_ready"
    fi
    if [[ -z "$all_ready" ]]; then
      echo "[drain] nothing to dispatch this cycle: every ready issue is already closed by an open pull request or held for a human (each named above). Going on to pull request remediation."
    fi
  fi
  if [[ -z "$all_ready" ]]; then
    sweep_open_prs || return $?
    _sweep_fetch_verdict || return $?
    echo "[drain] cycle done."
    return $(( pr_claims_rc != 0 ))
  fi

  # Dispatch ORDER (#2196): a `pipeline-blocker` label first (prio-rcdd-1030), then what
  # each issue unblocks, then the spec it serves, then tier, then number — scripts/rank-issues.ts, run from the same scripts dir as TRIAGE
  # (the hard-synced run dir once ensure_fresh_run_dir has verified it). `sort -un`
  # above fixes the SET; ordering is not a gate, so a ranker that fails, or returns
  # anything but exactly that set, is overruled LOUDLY and numeric order stands —
  # never an empty or shortened queue. MINSPEC_ISSUE_RANKER overrides the command
  # (an executable taking `--repo`), for tests.
  local rank_dir rank_out rank_rc=0
  local -a ranker
  rank_dir="$(dirname -- "$TRIAGE")"
  ranker=("${rank_dir}/../node_modules/.bin/tsx" "${rank_dir}/rank-issues.ts")
  [[ -n "${MINSPEC_ISSUE_RANKER:-}" ]] && ranker=("$MINSPEC_ISSUE_RANKER")
  # The ranker runs the gh BINARY, not the gh-bot wrapper, so nothing refreshes the
  # credential for it but this. By now triage may have run for many minutes, and the
  # queue reads above re-minted only inside their own `$(...)` subshells — the parent
  # still holds the cycle's first token (#2066). Refresh here, in the parent, as the
  # dispatch loop does per item; and, like _read_queue, retry once on failure if a
  # genuinely different credential is then in hand (the broker can serve a dead one,
  # #2114). A second failure still falls back, loudly, below.
  gh_bot_warm_read
  rank_out="$(printf '%s\n' "$all_ready" | timeout "${MINSPEC_ISSUE_RANK_TIMEOUT:-180}" "${ranker[@]}" --repo "$REPO")" || rank_rc=$?
  if (( rank_rc != 0 )) && gh_bot_reauth_read; then
    echo "[drain] the issue ranker failed (exit ${rank_rc}) and the credential was stale — re-minted, retrying once." >&2
    rank_rc=0
    rank_out="$(printf '%s\n' "$all_ready" | timeout "${MINSPEC_ISSUE_RANK_TIMEOUT:-180}" "${ranker[@]}" --repo "$REPO")" || rank_rc=$?
  fi
  if (( rank_rc != 0 )); then
    echo "[drain] WARNING: the issue ranker FAILED (exit ${rank_rc}) — dispatching in NUMERIC order this cycle (#2196)." >&2
    echo "[drain]          The queue is complete; only its order is degraded. See the ranker's error above." >&2
  elif [[ "$(printf '%s\n' "$rank_out" | sort -n)" != "$(printf '%s\n' "$all_ready" | sort -n)" ]]; then
    echo "[drain] WARNING: the issue ranker returned a different set than it was given — dispatching in NUMERIC order this cycle (#2196)." >&2
    echo "[drain]          The queue is complete; only its order is degraded. Ranker output was: $(printf '%s' "$rank_out" | tr '\n' ' ')" >&2
  else
    all_ready="$rank_out"
    echo "[drain] dispatch order ranked by value (#2196): $(printf '%s' "$all_ready" | tr '\n' ' ')"
  fi

  # The dispatch cap applies AFTER ranking, not at the read above (#2197), and it is a
  # cap on dispatches that START, not on issues offered (#2641). The full ready set was
  # fetched and fully ranked (or, on a ranker failure, fully ordered numerically), and
  # `all_ready` stays that whole ordered list: the dispatch loops below walk it from the
  # top and stop once `_dispatch_cap` dispatches have used a slot.
  #
  # It used to be trimmed right here, with `head -n "$_dispatch_cap"`, and that trim was
  # the defect in #2641. The one check that can refuse an issue (a countermanding label,
  # a stale verdict, another session's claim) runs inside the dispatcher, which is AFTER
  # this point, so the trim spent the cap on issues nobody had asked about yet. With the
  # top of the ranking refused, every slot went to a refusal on every cycle and the clean
  # issues ranked below were never offered: 22 cycles and 8.5 hours of "cycle done" with
  # 19 dispatchable issues queued. The spec-writing switch above met the same shape and
  # narrowed its one class before the cap. This is the general answer.
  #
  # Nothing is dropped either way: an issue this cycle does not reach stays labelled, and
  # is read, ranked, and reconsidered next cycle.
  #
  # This NOTE is the dispatch-time sibling of the fetch-time one above (#2197): same
  # shape, at the point where a cap decides anything.
  ready_total="$(printf '%s\n' "$all_ready" | grep -c . || true)"  # swallow-ok: all_ready is already known non-empty above, so grep -c cannot be the empty-input 1
  if (( _dispatch_cap_unreadable )); then
    # Said every cycle (#2641). The value itself is not printed back: it is whatever the
    # environment held, and this line is what an operator searches the log for.
    echo "[drain] WARNING: MINSPEC_DRAIN_QUEUE_LIMIT is not a whole number of dispatches, so this cycle dispatches nothing. A limit that cannot be read is not 'no limit'. Set it to a number of at most nine digits." >&2
  elif (( ready_total > _dispatch_cap )); then
    echo "[drain] NOTE: ${ready_total} issue(s) ready — dispatching the top ${_dispatch_cap} this cycle." >&2
    echo "[drain]       An issue the dispatcher refuses does not count toward that. The rest stay queued and are re-ranked next cycle. Raise MINSPEC_DRAIN_QUEUE_LIMIT to dispatch more per cycle." >&2
  fi

  # Freshness is guaranteed by ensure_fresh_run_dir at the top of this cycle (#773):
  # the pipeline scripts run from a worktree hard-synced to origin/main, and
  # MINSPEC_FRESHNESS_CHECKED is exported so the children trust it. No terminal
  # "die on stale" (the old rc-43 path) — staleness is impossible by construction.

  # ── Autocompact circuit-breaker (#912) ──────────────────────────────────────
  # Failure mode this guards: EVERY dispatched build agent dies with the autocompact
  # context-thrash signature (a systemically-broken dispatch path — e.g. a bloated
  # ambient context, a bad model pin), so the drain burns quota escalating the whole
  # agent-ready queue to zero PRs. Count CONSECUTIVE dispatches whose output carries
  # the signature; after N in a row (MINSPEC_DISPATCH_AUTOCOMPACT_HALT, default 3),
  # HALT dispatch for the REST of this cycle and alert loudly instead of grinding
  # through every remaining issue. A dispatch that does NOT show the signature resets
  # the run to 0, so a one-off blip never trips it. The PR sweep (Step 3) still runs.
  # Threshold 0 disables the breaker; the signature is overridable in case the
  # harness reworks the wording (MINSPEC_DISPATCH_AUTOCOMPACT_SIG).
  ac_halt="${MINSPEC_DISPATCH_AUTOCOMPACT_HALT:-3}"
  ac_sig="${MINSPEC_DISPATCH_AUTOCOMPACT_SIG:-Autocompact is thrashing}"
  ac_consec=0

  # The number announced is the most this cycle will START: the queue limit, or the whole
  # ready set when that is smaller. `all_ready` itself is no longer trimmed (#2641).
  local batch=$(( ready_total < _dispatch_cap ? ready_total : _dispatch_cap ))
  (( batch < 0 )) && batch=0
  echo "[drain] dispatching ${batch} agent-ready issue(s) (concurrency=${DISPATCH_CONCURRENCY})..."

  # `ac_outcomes` is the breaker's completion-ordered history for this cycle: `1`
  # per dispatch that carried the thrash signature, `0` otherwise. Both paths below
  # append to it and both ask the SAME pure `_breaker_decide`, so widening the fan-out
  # can never quietly weaken the gate that has already caught two real outages.
  # A dispatch the dispatcher refused before starting is not in this history at all
  # (#2641, book_dispatch): it neither thrashed nor ran, so it must not count as the
  # clean completion that ends a run of thrashes.
  local ac_outcomes=""

  # classify_dispatch <issue> <rc> <output>: shared post-processing for one finished
  # dispatch. Prints "<thrash><quota>" as two digits. It must RETURN both verdicts
  # rather than set a variable: every call site runs it inside `$(...)`, which is a
  # SUBSHELL, so an assignment made in here would be discarded and the quota pause
  # would silently never fire. Reads the TEXT, never the exit code — dispatch-issue.sh
  # exits 0 even on a quota-blocked claude run.
  classify_dispatch() {
    local n="$1" drc="$2" out="$3" thrash=0 quota=0 notice
    if notice=$(quota_notice_lines <<<"$out"); then
      quota=1
      # Publish the deadline the CLI's notice carries. This is the only producer that
      # fires on a machine whose sessions never render a statusline — without it the
      # loop falls back to guessing 1800s. Only the notice lines go in, and only when
      # the meter does not contradict them (#2233, see quota_publish_notice). Advisory:
      # a parse failure just leaves the fallback in place. Safe in this subshell because
      # it writes a file rather than setting a variable.
      quota_publish_notice "$notice"
    fi
    [[ "$drc" -ne 0 ]] && echo "[drain] WARNING: dispatch failed for #$n (rc=$drc)" >&2
    if [[ "$ac_halt" != "0" ]] && grep -qiF -- "$ac_sig" <<<"$out"; then
      echo "[drain] ⚠️  dispatch #$n crashed with the autocompact context-thrash signature — see #912." >&2
      thrash=1
    fi
    printf '%s%s' "$thrash" "$quota"
  }

  # The verdict "this dispatch died on a dead credential" (#3176) is _dispatch_auth_failed,
  # keyed on the dispatcher's exit status. It was a grep of the dispatcher's whole output,
  # and that output carries the build agent's prose (#2233): a build working on any
  # 401-related issue quotes the text and stopped the drain.
  # `gh_bot_warm_read` re-mints on token AGE, which is a guess: the broker keeps serving
  # one cached token machine-wide after it dies (#2114), and a host suspend moves the
  # wall clock under it. A dispatch whose own output says 401 is the OBSERVATION. The
  # 2026-10-27 cycle never acted on it and ran the whole queue, one `HTTP 401: Bad
  # credentials` per issue, spending no quota and opening no PR.

  # announce_auth_stop <issue> <why>: the loud end of a cycle that cannot authenticate
  # (constitution invariant 2). The caller returns 1, so run_loop counts it toward
  # MAX_CONSEC_FAIL rather than treating the cycle as done.
  announce_auth_stop() {
    echo "[drain] AUTH FAILURE: dispatch of #$1 answered HTTP 401 Bad credentials and $2 — stopping this cycle instead of walking the rest of the queue on a dead token (#3176)." >&2
    echo "[drain]              The ready issues stay queued. Check the token broker (scripts/cos-runner-gh.sh --check)." >&2
  }

  announce_halt() {
    echo "[drain] 🛑 HALTING dispatch for the rest of this cycle: the last ${ac_halt} dispatches to COMPLETE all crashed with '${ac_sig}'." >&2
    echo "[drain]     The dispatched build agent is starting near the context limit — refusing to burn more quota on a broken path (#912)." >&2
    echo "[drain]     Tune/disable with MINSPEC_DISPATCH_AUTOCOMPACT_HALT=<N> (0 disables). PR remediation (Step 3) still runs." >&2
  }

  # admit_next_dispatch: the quota gate, asked before EVERY launch on BOTH paths (#2573).
  # Returns 0 to launch. On a hold it says why, records that the gate (not a child's
  # text) paused the cycle, and returns 42.
  #
  # The cycle's own check at the top of run_cycle is not enough, and for a while it was
  # all the one-at-a-time path had. A cycle is up to MINSPEC_DRAIN_QUEUE_LIMIT builds
  # long and runs for hours, so a cap checked once was a cap on the first issue only.
  # #2573, 2026-10-04: started under a 60% weekly cap at 58%, a 100-issue cycle was
  # still dispatching at 66% two hours later, and was stopped by hand.
  #
  # One function for both paths, because the per-launch check already existed for
  # width > 1 and the serial loop had simply never been given it: two copies of "ask the
  # gate, then hold" is how one of them came to be missing.
  #
  # Called directly, never inside `$(...)`: it sets QUOTA_PAUSE_CAUSE, and an assignment
  # made in a subshell would be discarded (the same trap classify_dispatch documents).
  # Costs one local file read per launch, plus a refresh of the reading when it has
  # aged, which is the point: by the next launch the last reading is an agent-run old.
  admit_next_dispatch() {
    local qv
    qv=$(quota_gate) && return 0
    echo "[drain] $qv — holding the rest of the queue for the window."
    # The meter itself said hold, so no text signal this cycle may shorten the rest.
    QUOTA_PAUSE_CAUSE="gate"
    return 42
  }

  local saw_quota=0 verdict=""
  # Dispatch attempts/failures, rolled up across BOTH the serial and parallel paths
  # below (#2140, constitution invariant 2: no silent gate). `classify_dispatch`
  # already warns on EACH failed dispatch, but nothing aggregated those warnings —
  # so a cycle in which every single dispatch 401'd still fell through to the
  # cheerful "cycle done." at the bottom of this function, indistinguishable in the
  # log from a cycle that actually worked. Measured 2026-09-25: five dispatches,
  # five `HTTP 401: Bad credentials`, then "cycle done." — the token minted at
  # `gh_bot_init` had expired mid-loop and nothing re-minted for THIS process (see
  # #2066 above for the read-refresh fix; this is the separate, more important
  # half — making an all-failed cycle say so, regardless of WHY every dispatch
  # failed).
  #
  # An attempt is a dispatch that used a slot (#2641, below). An issue the dispatcher
  # refused is not one: nothing was tried, so counting it here would dilute "every
  # attempt failed" now that a cycle can walk past any number of refusals.
  local dispatch_attempts=0 dispatch_failures=0

  # ── The queue limit is a budget of dispatches that START (#2641) ─────────────
  # `slots_used` is what the limit is compared with, on both paths. It goes up for every
  # dispatch EXCEPT one the dispatcher answered "refused" for (_dispatch_outcome), so a
  # refusal costs nothing and the loop goes on to the next ranked issue. A dispatch that
  # gave no answer at all DOES use a slot.
  #
  # The other three are there to be reported, not to decide anything:
  #   declined_count / declined   refused before starting: no slot used, named in one line.
  #   unanswered_count            exit 0 and no answer. A slot WAS used, each one is named
  #                               when it happens, and none is counted as work done.
  #   started_count               the dispatcher said it started: the only evidence that
  #                               this cycle did any work at all.
  local slots_used=0 started_count=0 declined_count=0 unanswered_count=0 declined="" outcome=""
  local -a pst=()

  # book_dispatch <issue> <outcome> <thrash 0|1>: enter one finished dispatch in the
  # cycle's counts. ONE function for both paths, for the reason admit_next_dispatch
  # gives: two copies of the same bookkeeping is how one of them comes to be wrong.
  #
  # Called directly, never inside `$(...)`: it sets the counters, and an assignment made
  # in a subshell would be discarded (the trap classify_dispatch documents).
  book_dispatch() {
    local n="$1" what="$2" thrash="$3"
    if [[ "$what" == "declined" ]]; then
      declined_count=$(( declined_count + 1 ))
      declined="${declined} #${n}"
      return 0
    fi
    slots_used=$(( slots_used + 1 ))
    ac_outcomes="${ac_outcomes:+$ac_outcomes,}${thrash}"
    dispatch_attempts=$(( dispatch_attempts + 1 ))
    case "$what" in
      started) started_count=$(( started_count + 1 )) ;;
      failed)  dispatch_failures=$(( dispatch_failures + 1 )) ;;
      quota)
        # Killed at its bound with the window closed (#1713): neither work done nor a
        # failure, so it is in neither count. The slot is spent; the caller pauses.
        echo "[drain] dispatch of #$n was killed at its time bound with the quota window closed — a quota pause, not a failure (#1713)." >&2
        ;;
      *)
        # No answer, or an outcome this function was never taught: both are "unknown".
        # Said here, by number, the moment it happens. The cycle's own summary is hours
        # away in a long cycle, and a cycle the quota gate holds never reaches it.
        unanswered_count=$(( unanswered_count + 1 ))
        echo "[drain] WARNING: the dispatcher exited 0 for #$n without saying whether it started a build or refused the issue. Counted against the queue limit, and not as a dispatch (#2641)." >&2
        ;;
    esac
    return 0
  }

  if (( DISPATCH_CONCURRENCY <= 1 )); then
    # ── Serial path — one at a time, the default. Output still streams
    # LIVE through `tee`, which matters for a multi-minute build: a captured-then-
    # dumped block would leave the log silent while work is happening.
    #
    # `all_ready` is the WHOLE ranked list (#2641), and this loop is where the queue
    # limit is applied: it stops once that many dispatches have used a slot. The check
    # comes before the gate is asked, so a cycle that has spent its limit does not ask
    # the quota gate about a launch it was never going to make.
    for n in $all_ready; do
      (( slots_used >= _dispatch_cap )) && break
      # Admission control per DISPATCH, not just per cycle (#2573). A hold here ends the
      # cycle exactly as the parallel path's does: nothing more is launched, the cause
      # is the gate, and run_loop sleeps on 42 instead of counting a failure. It is
      # asked before EVERY offer, including one the dispatcher goes on to refuse: the
      # drain cannot know that in advance, and an offer that turns out to be a build
      # must already have been admitted.
      admit_next_dispatch || return 42
      # Per ITEM, not just per cycle. One cycle over a 60-issue queue runs for hours, so
      # the token minted at the top of it dies partway down the list — measured on
      # 2026-09-27, where dispatch #1898 through #2021 succeeded and every dispatch from
      # #2023 on answered `Fetching issue #2023... HTTP 401: Bad credentials` (#2066).
      # The child inherits GH_TOKEN from here, so refreshing here fixes it for the child
      # too.
      gh_bot_warm_read
      local auth_retried=0 auth_dead=0
      while :; do
      echo "[drain] dispatching #$n..."
      cap=$(mktemp)
      # The question goes to the dispatcher as a prefix on its own command, so it is
      # asked in these words whatever this process inherited under that name. The answer
      # is the dispatcher's OWN exit status: the first entry of PIPESTATUS, and not the
      # pipeline's, which under `pipefail` is whichever stage failed last (#2641).
      if MINSPEC_DISPATCH_OUTCOME_STATUS=1 "$DISPATCH" "$n" 2>&1 | tee "$cap"; then pst=("${PIPESTATUS[@]}"); else pst=("${PIPESTATUS[@]}"); fi
      drc="$(_dispatch_own_status "${pst[@]}")"
      out=$(cat "$cap" 2>/dev/null || true); rm -f "$cap"  # swallow-ok: the capture only feeds text signals; the dispatcher's exit status is the failure verdict, so an unreadable capture at worst skips the 401 re-mint and the all-failed gate (#2140) still fires
      # From here `drc` is a FAILURE's status and nothing else: "started" and "refused"
      # are non-zero answers, not failures, and classify_dispatch warns on any non-zero.
      outcome="$(_dispatch_outcome "$drc")"
      auth_dead=0; _dispatch_auth_failed "$drc" && auth_dead=1
      [[ "$outcome" == "failed" ]] || drc=0
      verdict="$(classify_dispatch "$n" "$drc" "$out")"
      # A 401 is acted on, not just counted (#3176): re-mint once, in this shell, and
      # retry this issue once. Still 401, or no different credential to be had: stop.
      if (( auth_dead )); then
        if (( ! auth_retried )) && gh_bot_reauth_read; then
          echo "[drain] dispatch of #$n answered HTTP 401 — credential re-minted, retrying this issue once (#3176)." >&2
          # The gate is asked before EVERY launch, the retry included (#2573). Held: the
          # failed attempt is still counted, and the cycle pauses like any other hold.
          if ! admit_next_dispatch; then
            book_dispatch "$n" "$outcome" "${verdict:0:1}"
            return 42
          fi
          auth_retried=1
          continue
        fi
        book_dispatch "$n" "$outcome" "${verdict:0:1}"
        if (( auth_retried )); then announce_auth_stop "$n" "the retry on a freshly minted credential failed too"
        else announce_auth_stop "$n" "no different credential could be minted"; fi
        return 1
      fi
      break
      done
      book_dispatch "$n" "$outcome" "${verdict:0:1}"
      # Only a TEXT signal (the verdict's quota bit) marks the cycle text-seen (#3466), exactly
      # as the parallel path does: a status-witness pause (#1713) is the meter's own word, so a
      # cleared gate hold must not be re-routed onto the #2233 text-signal path by it.
      if [[ "${verdict:1:1}" == "1" ]]; then
        saw_quota=1
        QUOTA_PAUSE_CAUSE="${QUOTA_PAUSE_CAUSE:-signal}"; QUOTA_TEXT_SEEN=1
      fi
      # A dispatch that said, by status, that the window closed under it (#1713). The meter
      # was the witness, so no text signal may shorten the rest.
      if [[ "$outcome" == "quota" ]]; then saw_quota=1; QUOTA_PAUSE_CAUSE="gate"; fi
      if (( saw_quota )); then
        echo "[drain] Claude usage-limit signal while dispatching #$n — pausing this cycle (will back off, not fail)."
        QUOTA_PAUSE_CAUSE="${QUOTA_PAUSE_CAUSE:-signal}"
        return 42
      fi
      [[ "$(_breaker_decide "$ac_halt" "$ac_outcomes")" == "halt" ]] && { announce_halt; break; }
    done
  else
    # ── Parallel path (#1208) — launch up to N, reap as they finish.
    # Each job tees to its own capture file AND to a per-issue prefixed stream, so
    # concurrent builds stay live AND readable instead of interleaving anonymously.
    local -A pid_issue=() pid_cap=() pid_gen=()
    local -a queue=($all_ready)
    local qi=0 stop_launching=0 p rc n out
    # #3176: issues already retried after an observed 401, how many times this cycle has
    # re-minted (the credential GENERATION every launch records in pid_gen), and whether a
    # second 401 (or an impossible re-mint) ended the cycle. The generation is what tells a
    # 401 from a job launched on the token the re-mint replaced (stale: retry once) from a
    # 401 from a job launched on the fresh one (the fresh token is dead too: stop).
    local -A auth_retried=()
    local mint_gen=0 auth_stop=0 auth_dead=0

    launch_next() {
      # Same per-item refresh as the serial path. This runs in the PARENT — only the
      # `( ... ) &` below is a subshell — so the fresh token reaches every job launched
      # after it.
      gh_bot_warm_read
      local n="${queue[$qi]}"; qi=$(( qi + 1 ))
      local cap; cap=$(mktemp)
      echo "[drain] dispatching #$n... (in flight: $(( ${#pid_issue[@]} + 1 ))/${DISPATCH_CONCURRENCY})"
      # As on the serial path (#2641): the question on the dispatcher's own command, and
      # the dispatcher's own exit status for an answer. The job is a subshell, so its
      # status is all the parent gets back: `set +e` lets the pipeline finish whatever it
      # returns, and the subshell then exits on the dispatcher's status alone, which the
      # parent collects with `wait` under this job's pid.
      (
        set +e
        MINSPEC_DISPATCH_OUTCOME_STATUS=1 "$DISPATCH" "$n" 2>&1 | tee "$cap" | sed -u "s/^/[#${n}] /"
        exit "$(_dispatch_own_status "${PIPESTATUS[@]}")"
      ) &
      local pid=$!
      pid_issue[$pid]="$n"; pid_cap[$pid]="$cap"; pid_gen[$pid]="$mint_gen"
    }

    while (( qi < ${#queue[@]} || ${#pid_issue[@]} > 0 )); do
      # The queue limit, on this path (#2641). A dispatch in flight HOLDS a slot until it
      # is known to have been refused, so the test is on slots used plus jobs in flight:
      # the limit can never be exceeded while waiting to find out, and a job that comes
      # back refused gives its slot to the next ranked issue on the following pass.
      while (( ! stop_launching && qi < ${#queue[@]} && ${#pid_issue[@]} < DISPATCH_CONCURRENCY && slots_used + ${#pid_issue[@]} < _dispatch_cap )); do
        # Admission control per LAUNCH, not just per cycle. A fan-out can outlive
        # the window it started in, and an agent begun near the wall dies partway
        # having spent everything — the expensive failure this whole gate exists
        # to prevent. The same check the serial path makes (admit_next_dispatch).
        # Unlike that path this one cannot return yet: builds already in flight are
        # left to finish, and the 42 follows once they have (below).
        admit_next_dispatch || { saw_quota=1; stop_launching=1; break; }
        launch_next
      done
      (( ${#pid_issue[@]} == 0 )) && break

      # Reap exactly one finished job. `wait -n -p` needs bash 5.1+; `|| rc=$?` keeps
      # a failed child from tripping `set -e`.
      p=""; rc=0
      wait -n -p p || rc=$?
      [[ -z "$p" ]] && continue
      n="${pid_issue[$p]:-}"; [[ -z "$n" ]] && continue
      local job_gen="${pid_gen[$p]:-0}"
      out=$(cat "${pid_cap[$p]}" 2>/dev/null || true); rm -f "${pid_cap[$p]}"  # swallow-ok: the capture only feeds text signals; the dispatcher's exit status is the failure verdict, so an unreadable capture at worst skips the 401 re-mint and the all-failed gate (#2140) still fires
      unset 'pid_issue[$p]' 'pid_cap[$p]' 'pid_gen[$p]'

      # As on the serial path: past this point `rc` is a failure's status and nothing else.
      outcome="$(_dispatch_outcome "$rc")"
      auth_dead=0; _dispatch_auth_failed "$rc" && auth_dead=1
      [[ "$outcome" == "failed" ]] || rc=0
      verdict="$(classify_dispatch "$n" "$rc" "$out")"
      if (( auth_dead )); then
        # Re-mint once per cycle and retry each issue once. Which 401 may be retried is
        # decided by the generation the job was LAUNCHED under, not by whether a re-mint
        # has happened (review of #3185): a job launched before the latest re-mint ran on
        # the replaced token, so its 401 says nothing about the fresh one and it is
        # requeued; a job launched after it ran on the fresh token, so its 401 means that
        # token is dead too and the cycle stops, exactly as the serial path does. The
        # first 401 of the cycle (generation 0, nothing re-minted yet) is the one that
        # asks for the re-mint. Anything else stops launching, drains what is in flight,
        # and fails the cycle.
        # Never once launching has stopped (the cycle failed on a 401, or the quota gate or
        # the breaker held it): a requeued issue would never be launched and would vanish
        # from every count. It is booked as the failure it is, below.
        local auth_requeue=0
        if (( ! stop_launching )) && [[ -z "${auth_retried[$n]:-}" ]]; then
          if (( job_gen < mint_gen )); then
            auth_requeue=1
          elif (( mint_gen == 0 )) && gh_bot_reauth_read; then
            mint_gen=$(( mint_gen + 1 )); auth_requeue=1
          fi
        fi
        if (( auth_requeue )); then
          auth_retried[$n]=1
          echo "[drain] dispatch of #$n answered HTTP 401 — credential re-minted, queuing this issue for one retry (#3176)." >&2
          queue+=("$n")
          continue
        fi
        book_dispatch "$n" "$outcome" "${verdict:0:1}"
        if (( auth_stop )); then
          echo "[drain] dispatch of #$n answered HTTP 401 after the cycle stopped — counted as failed, not retried (#3176)." >&2
        else
          local was_stopped=$stop_launching
          auth_stop=1; stop_launching=1
          if [[ -n "${auth_retried[$n]:-}" ]]; then announce_auth_stop "$n" "the retry on a freshly minted credential failed too"
          elif (( was_stopped )); then announce_auth_stop "$n" "launching had already stopped, so it was not retried"
          elif (( mint_gen > 0 )); then announce_auth_stop "$n" "it was launched on the freshly minted credential, which failed too"
          else announce_auth_stop "$n" "no different credential could be minted"; fi
        fi
        continue
      fi
      book_dispatch "$n" "$outcome" "${verdict:0:1}"
      if [[ "${verdict:1:1}" == "1" ]]; then
        saw_quota=1
        QUOTA_PAUSE_CAUSE="${QUOTA_PAUSE_CAUSE:-signal}"; QUOTA_TEXT_SEEN=1
      fi
      if [[ "$outcome" == "quota" ]]; then saw_quota=1; QUOTA_PAUSE_CAUSE="gate"; fi

      # A quota signal or a tripped breaker stops us LAUNCHING more, but never
      # abandons work already in flight — an orphaned build would hold its claim
      # until the TTL lapsed and leave a worktree behind.
      if (( saw_quota )) && (( ! stop_launching )); then
        echo "[drain] Claude usage-limit signal while dispatching #$n — draining ${#pid_issue[@]} in-flight build(s), then pausing this cycle."
        stop_launching=1
      fi
      if (( ! stop_launching )) && [[ "$(_breaker_decide "$ac_halt" "$ac_outcomes")" == "halt" ]]; then
        announce_halt; stop_launching=1
      fi
    done

    (( auth_stop )) && return 1
    (( saw_quota )) && return 42
  fi

  # ── What this cycle's offers came to (#2641, constitution invariant 2) ───────
  # Said HERE, before the sweep: the sweep can run for hours and can end the cycle on a
  # pause, and neither should be able to take these lines with it. A cycle the quota gate
  # held never reaches this point; it has said why in its own line.
  if (( declined_count > 0 )); then
    echo "[drain] ${declined_count} issue(s) were refused by the dispatcher before any work started and did not use a slot of the queue limit:${declined}"
  fi

  # Nothing was confirmed started, with issues ready. Until #2641 this ended "cycle done."
  # like any other cycle, 22 times running. The all-failed roll-up further down (#2140)
  # could not see it: that counts non-zero exits, and a refusal was exit 0.
  #
  # `started_count` is the witness, and it only moves on a POSITIVE answer: the
  # dispatcher saying it started. Silence does not move it. So this fires when
  # everything offered was refused (nothing in the queue is dispatchable), when the limit
  # offers nothing, and when dispatches came back with no answer at all, which is the
  # case that put #2641 back the first time this was written: a refusal that left no
  # answer had been read as a dispatch that ran.
  #
  # An all-failed cycle is left to #2140's CYCLE FAILED, which also returns non-zero.
  # This one does not: a ready queue made of stale stamps is not a transient fault, and
  # counting it toward MAX_CONSEC_FAIL would stop a loop whose triage and pull request
  # sweep are still doing work. It is loud instead, and it changes the last line.
  local nothing_ran=0
  if (( started_count == 0 )) && ! (( dispatch_attempts > 0 && dispatch_failures == dispatch_attempts )); then
    nothing_ran=1
    echo "[drain] NOTHING DISPATCHED this cycle: ${ready_total} issue(s) ready, ${declined_count} refused by the dispatcher before any work started, ${dispatch_failures} failed, ${unanswered_count} answered neither way, $(( ready_total - declined_count - dispatch_attempts )) never offered (queue limit ${_dispatch_cap})." >&2
    if (( declined_count > 0 )); then
      echo "[drain]   A ready label on an issue the dispatcher refuses is a stale stamp. Re-triage it (scripts/triage-inbox.sh <N>) or remove the label: until then it is offered, and refused, every cycle." >&2
    fi
    if (( unanswered_count > 0 )); then
      echo "[drain]   An unanswered dispatch exited 0 without the dispatcher saying whether it started a build or refused the issue, so it is not counted as work done. Each is named in a WARNING above. If builds did run, the dispatcher in use predates the answer (#2641)." >&2
    fi
  fi

  # Step 3: sweep open PRs for fixable problems (sweep_open_prs, above). A limit
  # notice from a remediation pauses the cycle: 42, cause already recorded.
  sweep_open_prs || return $?
  _sweep_fetch_verdict || return $?

  # #2140 — a cycle in which EVERY attempted dispatch failed is not a completed
  # cycle, and must never read as one. Per-dispatch WARNINGs (classify_dispatch,
  # above) are easy to miss in a long log; this is the roll-up that makes N-of-N
  # failures impossible to mistake for a healthy "cycle done." Deliberately scoped
  # to ALL failing, not SOME: a partial failure already has a WARNING per issue and
  # the issue stays in the ready queue for the next cycle, which is the existing,
  # correct degrade-gracefully behaviour (see the issue body's own "blast radius"
  # note — nothing is lost when only some dispatches fail).
  #
  # Returns 1, the existing "transient error" code (see this function's docstring
  # above) — run_loop already counts consecutive 1s toward MAX_CONSEC_FAIL and
  # stops the loop with a loud message after enough of them, which is exactly the
  # right response to "every dispatch is failing": likely a persistent credential
  # or config fault, not a one-off worth quietly retrying forever.
  if (( dispatch_attempts > 0 && dispatch_failures == dispatch_attempts )); then
    echo "[drain] CYCLE FAILED: all ${dispatch_attempts} dispatch(es) attempted this cycle failed (see the WARNING(s) above for each) — this is NOT a healthy cycle (#2140)." >&2
    echo "[drain]              Likely cause: an expired/invalid credential or a broken dispatch path — not an empty backlog. The failed issue(s) remain in the ready queue for the next cycle." >&2
    return 1
  fi

  # The last line of a cycle that started nothing must not be the last line of one that
  # worked (#2641): it is the line a reader checks, and for 8.5 hours it was the only
  # thing the log had to say. It still begins "cycle done.", because the cycle is done.
  # "Confirmed", because a dispatch that gave no answer may have run: the drain does not
  # know, and says only what it knows.
  if (( nothing_ran )); then
    echo "[drain] cycle done. No dispatch was confirmed: see NOTHING DISPATCHED above."
  else
    echo "[drain] cycle done."
  fi
  return 0
}

# _quota_bootstrap_count: bootstrap admits already granted at QUOTA_BOOTSTRAP_FILE
# (0 if the file is absent/unparseable — never fatal, matches every other reader
# in this file). Once a real reading has ever been observed, _quota_read (below)
# pins this at QUOTA_BOOTSTRAP_ADMITS forever, so it reads as "exhausted" even if
# QUOTA_BOOTSTRAP_FILE itself is later lost — re-derived from empty by design.
_quota_bootstrap_count() {
  local n
  n=$(cat "$QUOTA_BOOTSTRAP_FILE" 2>/dev/null || true)  # swallow-ok: a missing bootstrap counter is the expected first-run state, and the regex below rejects anything that is not a number
  [[ "$n" =~ ^[0-9]+$ ]] && printf '%s\n' "$n" || printf '0\n'
}

# _quota_bootstrap_consume <want>: try to persist that <want> admits have now been
# granted. Write-then-VERIFY, not fire-and-forget: if the sidecar can't be written
# (read-only dir, full disk), the count never advances and every future call keeps
# recomputing the same low <want> — the allowance only ever shrinks on a write
# failure, never grows past QUOTA_BOOTSTRAP_ADMITS. Returns 1 on a failed/unverified
# write so the caller can refuse to admit rather than hand out an admit it cannot
# remember granting (which would be unbounded, not bootstrap).
_quota_bootstrap_consume() {
  local want="$1" tmp
  tmp="${QUOTA_BOOTSTRAP_FILE}.$$.tmp"
  # Braced so 2>/dev/null covers a FAILED redirect too (e.g. the dir doesn't
  # exist): bash reports that error on the original stderr before a trailing
  # `2>/dev/null` on the same simple command ever takes effect, so an unbraced
  # `printf ... > "$tmp" 2>/dev/null` still leaks "No such file or directory".
  { printf '%s\n' "$want" > "$tmp" && mv -f "$tmp" "$QUOTA_BOOTSTRAP_FILE"; } 2>/dev/null \
    || { rm -f "$tmp" 2>/dev/null; return 1; }
  [[ "$(_quota_bootstrap_count)" == "$want" ]]
}

# _quota_bootstrap_graduate: called the instant _quota_read observes a REAL reading
# (below). Pins the counter at the cap so bootstrap can never reopen for this
# QUOTA_FILE — including later, if that reading goes missing or stale again. That
# "signal lost" state is exactly what #1775's fail-closed protects; bootstrap only
# ever covers "never had a signal at all". Best-effort: a failed write here just
# means the next successful read tries again, which self-heals as soon as the
# sidecar is writable — it can only delay graduation, never un-graduate.
_quota_bootstrap_graduate() {
  local tmp="${QUOTA_BOOTSTRAP_FILE}.$$.tmp"
  # See _quota_bootstrap_consume above for why this is braced before 2>/dev/null.
  { printf '%s\n' "$QUOTA_BOOTSTRAP_PIN" > "$tmp" && mv -f "$tmp" "$QUOTA_BOOTSTRAP_FILE"; } 2>/dev/null \
    || rm -f "$tmp" 2>/dev/null
  return 0
}

# _quota_read: print "<pct_int> <resets_at> <observed_at> <7d_pct> <7d_resets_at>", or
# fail if there is no usable reading. Every caller treats failure as "unknown" and
# proceeds. The two weekly fields are -1 when the producer could not see that window.
_quota_read() {
  [[ -r "$QUOTA_FILE" ]] || return 1
  command -v jq >/dev/null 2>&1 || return 1
  local raw p r o wp wr
  # 7d fields are OPTIONAL: only some producers can see the weekly window, so their
  # absence is normal and must not invalidate the 5h reading. Missing → -1 → ignored.
  raw=$(jq -r '[(.used_percentage//empty),(.resets_at//empty),(.observed_at//empty),
                (.seven_day_percentage//-1),(.seven_day_resets_at//-1)] | @tsv' \
        "$QUOTA_FILE" 2>/dev/null) || return 1
  IFS=$'\t' read -r p r o wp wr <<<"$raw"
  [[ -n "$p" && -n "$r" && -n "$o" ]] || return 1
  # A real reading exists: retire the bootstrap allowance for good (see
  # _quota_bootstrap_graduate). Runs on EVERY successful read, not just quota_gate's,
  # so quota_health/quota_sleep_secs graduate it just as fast.
  _quota_bootstrap_graduate
  # Truncate any fractional part: these are fed to integer arithmetic below.
  printf '%s %s %s %s %s\n' "${p%%.*}" "${r%%.*}" "${o%%.*}" "${wp%%.*}" "${wr%%.*}"
}

# quota_gate: exit 0 = admit, 42 = defer. Prints the verdict AND its reason, so a
# deferral is never silent. An UNKNOWN budget (no reading, or a stale one) DEFERS
# rather than admits — a missing or expired witness must read as "hold", never as
# permission to spend a build agent's quota (constitution invariant 2; #1775). 42
# is deliberate: run_loop already treats it as "pause, not a failure", so admission
# control needs no new branch — a denied cycle here is a sleep-and-retry, not an
# outage.
#
# The "no reading" arm below is NOT plain fail-closed — it is fail-closed WITH a
# bounded bootstrap carve-out (see QUOTA_BOOTSTRAP_ADMITS above). Plain fail-closed
# deadlocks a machine that has never produced a reading: quota_publish_wall (the
# only reactive producer on a headless/VS Code machine) fires from INSIDE a
# dispatch, and this gate runs BEFORE every dispatch — so a machine that starts
# with no reading and no external poller would defer every cycle forever, and the
# one producer that could break the tie would never get to run. The allowance
# grants up to QUOTA_BOOTSTRAP_ADMITS admits (default 3) while _quota_read has
# NEVER once succeeded at this path, then refuses outright and names what to
# install.
#
# WORST CASE while blind: QUOTA_BOOTSTRAP_ADMITS admitted decisions, each with the
# blast radius of ONE ordinary admit (this allowance does not widen what one admit
# can do, only how many blind ones are handed out). The gate is asked at the top of
# a cycle and again before every launch, on both dispatch paths (admit_next_dispatch
# in run_cycle, #2573), and every ask that finds no reading spends one admit. So a
# machine that has never had a reading gets QUOTA_BOOTSTRAP_ADMITS asks in all, cycle
# tops and launches alike: with work queued, that is one cycle's top and
# QUOTA_BOOTSTRAP_ADMITS - 1 launches, and then it holds. (A launch here is an OFFER to
# the dispatcher: one it goes on to refuse has still been asked about, #2641, exactly as
# it was when a refusal also used a slot of the queue limit.) Until #2573 the serial path
# asked once per cycle, so the same allowance bought QUOTA_BOOTSTRAP_ADMITS whole
# cycles, each free to dispatch the entire backlog with no further check.
# Best-effort refresh of the reading, called by quota_gate before it consults.
#
# THIS FUNCTION MUST NEVER WRITE TO STDOUT. quota_gate's stdout IS the verdict
# channel its callers capture (`quota_verdict=$(quota_gate)`), so a stray line here
# would be parsed as an admission verdict. The producer's stdout and stderr are
# captured into a variable (never printed raw), and every diagnostic goes to stderr.
#
# It cannot admit anything. A failed refresh does not make the verdict weaker: the
# producer is not guaranteed to leave the reading as it found it (it may change or
# remove it, or leave it unreadable), and whatever is left is judged by the stale /
# no-reading arms below, which still fail closed. This only ever makes a reading
# fresher, never a verdict weaker.
#
# `_quota_try_refresh force` skips the age check, and ONLY the age check (#2233). A
# usage-limit text signal is judged against the meter, and a reading taken BEFORE the
# signal can lag it by up to QUOTA_REFRESH_MIN_AGE; one taken after cannot. So the
# rest after a text signal asks the producer once more, whatever the reading's age.
#
# A reading whose WEEKLY reset has passed is refreshed whatever its age as well
# (#2514). It describes a week that is over: young by the clock, out of date by its
# own account. Under a fixed cap that rarely mattered. Under a ramp it is the normal
# end of every week: the ramp lets usage climb toward 100% by the reset, the drain
# sleeps to the reset, and it wakes seconds later holding a reading that says "97%
# used" of a window that no longer exists and offers no reset time to ramp against.
# That reading gets the floor, so without this the first act of a new week would be a
# hold, and a sleep to the next 5h reset.
_quota_try_refresh() {
  [[ "$QUOTA_REFRESH" == "1" ]] || return 0
  local now vals o wr
  now=$(date +%s)
  # ONLY a reading that EXISTS and has aged out is refreshed. A missing reading is
  # deliberately left alone: that arm carries the bounded bootstrap allowance (INV-E)
  # and its own producer guidance, and refreshing into it would let this function
  # manufacture the very first reading — turning a documented, bounded blind-admit
  # into an unbounded one. #1859 is about a reading going stale, not a missing one.
  vals=$(_quota_read 2>/dev/null) || return 0
  read -r _ _ o _ wr <<<"$vals"
  [[ "${1:-}" == "force" ]] || (( now - o > QUOTA_REFRESH_MIN_AGE )) || (( wr > 0 && wr <= now )) || return 0
  # Judge the refresh by the outcome it exists for, a fresher reading (#2699). The
  # producer's exit code is not that witness: cos.py reports every failure with exit 0
  # and a reason on stdout, so an exit-code-only check was unreachable for them all.
  # The producer's output is captured here, never printed to stdout (verdict channel),
  # and only a bounded single-line excerpt reaches the log, on stderr.
  local out rc=0 after="" vals2 o2 why
  out=$(timeout "$QUOTA_REFRESH_TIMEOUT" bash -c "$QUOTA_REFRESH_CMD" 2>&1 </dev/null) || rc=$?
  if vals2=$(_quota_read 2>/dev/null); then
    read -r _ _ o2 _ _ <<<"$vals2"
    [[ "$o2" =~ ^[0-9]+$ ]] && after="$o2"
  fi
  # An absent or unreadable reading afterwards is a failed refresh, never a success.
  if [[ -n "$after" ]] && (( after > o )); then
    # Moved is not the same as fresh: a reading still past the staleness limit leaves the
    # gate deferring, so say so. Log only; the decision is the gate's, unchanged.
    (( $(date +%s) - after > QUOTA_STALE_SEC )) || return 0
    why="reading moved but is still older than the staleness limit (${QUOTA_STALE_SEC}s)"
  elif (( rc == 124 )); then
    why="timed out after ${QUOTA_REFRESH_TIMEOUT}s"
  elif (( rc != 0 )); then
    why="exit $rc"
  elif [[ -z "$after" ]]; then
    why="reading absent or unreadable afterwards"
  else
    why="exit 0 but the reading did not move"
  fi
  # The producer's LAST non-blank line, not its first: a traceback ends with the exception
  # line, which is the part that says what failed. Then one line, at most 200 characters.
  out=$(printf '%s\n' "$out" | awk 'NF { last = $0 } END { printf "%s", last }' | tr -s '[:space:][:cntrl:]' ' ' | cut -c1-200)
  # Trim the edges a squeezed run of whitespace leaves, so an empty excerpt stays empty
  # (the producer-said clause keys on non-empty) and none ends with a stray space.
  out="${out# }"; out="${out% }"
  # Say only what is true of the reading AFTER the attempt; the decision stays the gate's.
  local tail
  if [[ -z "$after" ]]; then
    tail="no reading is left for the gate to use"
  elif (( $(date +%s) - after > QUOTA_STALE_SEC )); then
    tail="the reading is past the staleness limit, so the gate fails closed on it"
  else
    tail="the reading is still within the staleness limit, so the gate judges it as it stands"
  fi
  echo "[drain] quota refresh failed (\`$QUOTA_REFRESH_CMD\`): $why${out:+; producer said: $out} — $tail." >&2
}

# ── The cap in force (#2514) ───────────────────────────────────────────────────
# Everything that decides against a cap goes through _quota_cap: the gate, the sleep
# that follows a hold, and the lines that tell a reader which cap decided. One rule
# with several readers cannot drift; a second copy of the arithmetic is how the
# weekly-ceiling ordering bug hid in #1676.

# _quota_knob_problem <ENV-NAME> <value> <cap|floor|rate>: is this knob unusable? Prints
# what is wrong and returns 0 if so; prints nothing and returns 1 if it is fine. `%q`
# because the value came from the environment and the complaint lands on the gate's
# verdict channel, which is one line: a newline in a knob must not become a second.
_quota_knob_problem() {
  local name="$1" val="$2" kind="$3"
  # An unset cap is not a problem: it is how a window is put on the ramp.
  [[ "$kind" == "cap" && -z "$val" ]] && return 1
  if [[ ! "$val" =~ ^[0-9]{1,6}$ ]]; then
    printf '%s=%q is not a whole number' "$name" "$val"
    return 0
  fi
  if [[ "$kind" == "floor" ]] && (( 10#$val > 100 )); then
    printf '%s=%s is above 100' "$name" "$val"
    return 0
  fi
  return 1
}

# _quota_cap_config_problem: the first unusable cap knob, if any. Returns 0 with the
# complaint on stdout when there is one, 1 with no output when all six are usable.
#
# The callers HOLD on a complaint; they do not fall back to a default. Whoever sets a
# cap is restricting the drain, and a default could be looser than the number they
# mistyped: `6O` for 60 must not become a ramp that admits at 95. A knob that is
# ignored without a word would be a gate that lies about what it is doing.
_quota_cap_config_problem() {
  _quota_knob_problem MINSPEC_QUOTA_ADMIT_PCT "$QUOTA_ADMIT_PCT" cap \
    || _quota_knob_problem MINSPEC_QUOTA_ADMIT_PCT_7D "$QUOTA_ADMIT_PCT_7D" cap \
    || _quota_knob_problem MINSPEC_QUOTA_RAMP_FLOOR "$QUOTA_RAMP_FLOOR" floor \
    || _quota_knob_problem MINSPEC_QUOTA_RAMP_FLOOR_7D "$QUOTA_RAMP_FLOOR_7D" floor \
    || _quota_knob_problem MINSPEC_QUOTA_RAMP_PER_HOUR "$QUOTA_RAMP_PER_HOUR" rate \
    || _quota_knob_problem MINSPEC_QUOTA_RAMP_PER_DAY_7D "$QUOTA_RAMP_PER_DAY_7D" rate
}

# _quota_cap <5h|7d> <seconds to that window's reset>: the cap in force for one window.
# Sets QCAP_TENTHS (tenths of a percent) and QCAP_MODE (as above it). Prints nothing
# and forks nothing. Only call it once _quota_cap_config_problem has found no problem:
# it does arithmetic on the knobs.
#
#   fixed    the knob, as given.
#   ramped   min(100, max(floor, 100 - rate x time left)), with the rate per hour for
#            the 5h window and per day for the weekly one. Zero or fewer seconds left
#            means the reading carries no usable reset time, and the cap is the floor:
#            with no clock to ramp against, the cautious end of the ramp is the answer.
#
# TENTHS, ROUNDED DOWN. Usage arrives as a whole percent, so a cap of 99.58 and a cap
# of 99 differ only at 99% used, which is exactly the case the founder named ("in the
# last hour make it 100%"). Whole percents would hold the last point of every window
# back; tenths admit it. Rounding DOWN keeps any error on the side of holding, and
# makes the number printed the number that decided: "cap 70.0%, 70% used, held" reads
# true, where a cap of 70.0001 shown as 70.0 and admitting 70% would not.
#
# `10#` because a knob may be written 060, which bash would otherwise read as octal.
#
# BOOSTED (in72). While a boost is loaded (_quota_boost_load) a RAMPED cap is raised to
# the boost's figure for that window when the boost is higher; QCAP_MODE is then
# `boosted` and QCAP_BASE_TENTHS keeps what the ramp alone gives, for the log. A raise
# leaves the cap non-decreasing toward the reset, and a usage held under a boost is at or
# above the boost's figure, where the answer is the ramp's own. A fixed cap is never moved:
# whoever fixed it said so.
#
# CEILING (in81). While the file's ceiling_7d is loaded, a ramped or boosted weekly cap
# above it comes down to it; QCAP_MODE is then `ceiling` and QCAP_UNCEILED_TENTHS keeps what
# it came down from, for the log. This answers for one moment and assumes the file's `until`
# has not passed; the cap across time is NOT monotonic with a ceiling in force, because it
# jumps back up to the ramp at `until`. _quota_admit_wait is what accounts for that.
_quota_cap() {
  local boost="$QBOOST_5H"
  [[ "$1" == "7d" ]] && boost="$QBOOST_7D"
  _quota_cap_base "$1" "$2"
  QCAP_BASE_TENTHS="$QCAP_TENTHS"
  if [[ -n "$boost" && "$QCAP_MODE" == "ramped" ]] && (( boost * 10 > QCAP_TENTHS )); then
    QCAP_TENTHS=$(( boost * 10 )); QCAP_MODE="boosted"
  fi
  QCAP_UNCEILED_TENTHS="$QCAP_TENTHS"
  if [[ "$1" == "7d" && -n "$QBOOST_CEIL_7D" && "$QCAP_MODE" != "fixed" ]] && (( QBOOST_CEIL_7D * 10 < QCAP_TENTHS )); then
    QCAP_TENTHS=$(( QBOOST_CEIL_7D * 10 )); QCAP_MODE="ceiling"
  fi
  return 0
}

# _quota_boost_load: read QUOTA_BOOST_FILE into QBOOST_5H / QBOOST_7D / QBOOST_CEIL_7D (whole
# percents, or empty when that key is not in force), QBOOST_UNTIL (its ISO end), QBOOST_LEFT
# (seconds to that end, as of this load) and QBOOST_NOTE (why a file that exists is not in
# force, empty otherwise). Call it once per judgment, before any _quota_cap: it forks
# `date`, which _quota_cap must not.
#
# EVERY FAULT MEANS THE NORMAL CAPS. A boost raises a cap, so the cautious answer to a
# boost nobody can read is no boost, never a guess at one. That is said, not swallowed
# (invariant 2): QBOOST_NOTE reaches stderr here and the end of the --quota-cap line.
# The end date is mandatory and bounded, so a boost can never become a raise that
# somebody has to remember to take away.
#
# A ceiling restricts where a boost raises, and it takes the same rule on purpose: one
# reading of the file, not one per key, so a file half understood never half applies. An
# empty `ceiling_7d=` is a fault rather than an unset key: whoever wrote the key meant to
# hold something back, and treating it as absent would apply the raise beside it alone.
_quota_boost_load() {
  QBOOST_5H=""; QBOOST_7D=""; QBOOST_CEIL_7D=""; QBOOST_UNTIL=""; QBOOST_LEFT=0; QBOOST_NOTE=""
  [[ -e "$QUOTA_BOOST_FILE" || -L "$QUOTA_BOOST_FILE" ]] || return 0
  local line key val until="" c5="" c7="" ceil="" ceil_set=0 end now bad=""
  if [[ ! -f "$QUOTA_BOOST_FILE" || ! -r "$QUOTA_BOOST_FILE" ]]; then
    bad="the file cannot be read"
  else
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%%#*}"; line="${line//[[:space:]]/}"
      [[ -z "$line" ]] && continue
      if [[ "$line" != *=* ]]; then bad=$(printf 'line %q is not key=value' "$line"); break; fi
      key="${line%%=*}"; val="${line#*=}"
      case "$key" in
        until) until="$val" ;;
        cap_5h) c5="$val" ;;
        cap_7d) c7="$val" ;;
        ceiling_7d) ceil="$val"; ceil_set=1 ;;
        *) bad=$(printf 'unknown key %q' "$key"); break ;;
      esac
    done <"$QUOTA_BOOST_FILE" || bad="the file cannot be read"
  fi
  if [[ -z "$bad" ]]; then
    if [[ -z "$c5" && -z "$c7" ]] && (( ! ceil_set )); then
      bad="it sets neither cap_5h nor cap_7d nor ceiling_7d"
    elif [[ -n "$c5" ]] && { [[ ! "$c5" =~ ^[0-9]{1,3}$ ]] || (( 10#$c5 > 100 )); }; then
      bad=$(printf 'cap_5h=%q is not a whole percent from 0 to 100' "$c5")
    elif [[ -n "$c7" ]] && { [[ ! "$c7" =~ ^[0-9]{1,3}$ ]] || (( 10#$c7 > 100 )); }; then
      bad=$(printf 'cap_7d=%q is not a whole percent from 0 to 100' "$c7")
    elif (( ceil_set )) && { [[ ! "$ceil" =~ ^[0-9]{1,3}$ ]] || (( 10#$ceil > 100 )); }; then
      bad=$(printf 'ceiling_7d=%q is not a whole percent from 0 to 100' "$ceil")
    elif [[ ! "$until" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] \
        || ! end=$(date -u -d "$until" +%s 2>/dev/null) || [[ ! "$end" =~ ^[0-9]+$ ]]; then
      bad=$(printf 'until=%q is not a UTC time like 2026-10-29T17:00:00Z' "$until")
    fi
  fi
  if [[ -n "$bad" ]]; then
    QBOOST_NOTE="quota boost ${QUOTA_BOOST_FILE} IGNORED: ${bad}, so the normal caps apply"
    echo "[drain] ${QBOOST_NOTE}" >&2
    return 0
  fi
  now=$(date +%s)
  # Over: the ramp is back on its own, which is the whole point. Nothing to say.
  (( now >= end )) && return 0
  if (( end - now > QUOTA_BOOST_MAX_AHEAD )); then
    QBOOST_NOTE="quota boost ${QUOTA_BOOST_FILE} IGNORED: until=${until} is more than $(( QUOTA_BOOST_MAX_AHEAD / 86400 )) days off, which is not a time-bounded boost, so the normal caps apply"
    echo "[drain] ${QBOOST_NOTE}" >&2
    return 0
  fi
  [[ -n "$c5" ]] && QBOOST_5H=$(( 10#$c5 ))
  [[ -n "$c7" ]] && QBOOST_7D=$(( 10#$c7 ))
  (( ceil_set )) && QBOOST_CEIL_7D=$(( 10#$ceil ))
  QBOOST_UNTIL="$until"
  QBOOST_LEFT=$(( end - now ))
  return 0
}

# _quota_cap_base: _quota_cap without the boost, as described above it.
_quota_cap_base() {
  local win="$1" left="$2" fixed floor rate unit t
  if [[ "$win" == "7d" ]]; then
    fixed="$QUOTA_ADMIT_PCT_7D"; floor="$QUOTA_RAMP_FLOOR_7D"; rate="$QUOTA_RAMP_PER_DAY_7D"; unit=86400
  else
    fixed="$QUOTA_ADMIT_PCT"; floor="$QUOTA_RAMP_FLOOR"; rate="$QUOTA_RAMP_PER_HOUR"; unit=3600
  fi
  if [[ -n "$fixed" ]]; then
    QCAP_MODE="fixed"
    QCAP_TENTHS=$(( 10#$fixed * 10 ))
    return 0
  fi
  QCAP_MODE="ramped"
  floor=$(( 10#$floor * 10 ))
  if (( left <= 0 )); then
    QCAP_TENTHS=$floor
    return 0
  fi
  # A reset more than a year off is a corrupt epoch, not a window. By a year out every
  # rate that holds anything back has long since reached the floor (the slowest, 1% a
  # day, would reserve 365%), so capping the time here changes no cap. What it does is
  # keep the product below from overflowing on a large rate and a larger epoch: wrapped
  # negative, it came out as a reserve below zero and so a cap of 100%.
  (( left > 31536000 )) && left=31536000
  # 100% less the reserve, the reserve rounded UP so that the cap rounds down.
  t=$(( 1000 - (10#$rate * left * 10 + unit - 1) / unit ))
  (( t < floor )) && t=$floor
  (( t > 1000 )) && t=1000
  QCAP_TENTHS=$t
  return 0
}

# _quota_defers <5h|7d> <used %> <seconds to that window's reset>: exit 0 iff the cap
# holds that usage. At or above the cap is a hold, so a cap of 0 holds a 0% reading:
# that is the pause a drain is given with MINSPEC_QUOTA_ADMIT_PCT_7D=0.
_quota_defers() {
  _quota_cap "$1" "$3"
  (( $2 * 10 >= QCAP_TENTHS ))
}

# _quota_admit_wait <5h|7d> <used %> <seconds to that window's reset>: how long until
# that window's cap would admit that usage, were usage to stand still. Sets QWAIT_SECS,
# and QWAIT_WHY to `ramp` (the ramp gets there before the reset) or `reset` (nothing
# admits before the reset: a fixed cap does not move, and no ramp admits a spent
# window), or `ceiling` (the boost file's ceiling_7d is what holds it, and the moment it
# ends is the first that admits). Ask only about a usage the cap is holding now.
#
# A CEILING BREAKS THE HALVING (in81), because from its `until` on the cap jumps from the
# ceiling back up to the ramp alone. For a usage below the ceiling that changes nothing: the
# ceiling can never hold it, so what is holding it rises steadily, and the halving below is
# right. A usage at or above the ceiling is not admitted by anything before `until`, however
# high the ramp is, so the halving would either call it the reset or name a ramp time that
# will not admit. Its answer is the later of `until` and the moment the ramp ALONE (the boost
# ends at `until` too) passes that usage, and the reset if either lies at or past it.
# A fixed cap ignores the file, so it takes the ordinary path, which answers the reset.
_quota_admit_wait() {
  local win="$1" used="$2" left="$3" until_left
  if [[ "$win" == "7d" && -n "$QBOOST_CEIL_7D" ]] && (( used >= QBOOST_CEIL_7D )); then
    _quota_cap 7d "$left"
    if [[ "$QCAP_MODE" != "fixed" ]]; then
      until_left="$QBOOST_LEFT"
      # Dynamic scope: _quota_cap, called below this, sees neither key.
      local QBOOST_7D="" QBOOST_CEIL_7D=""
      _quota_admit_wait_monotonic "$win" "$used" "$left"
      if [[ "$QWAIT_WHY" == "reset" ]] || (( until_left >= left )); then
        QWAIT_SECS="$left"; QWAIT_WHY="reset"
      elif (( until_left >= QWAIT_SECS )); then
        QWAIT_SECS="$until_left"; QWAIT_WHY="ceiling"
      fi
      return 0
    fi
  fi
  _quota_admit_wait_monotonic "$win" "$used" "$left"
}

# _quota_admit_wait_monotonic: _quota_admit_wait for a cap that only rises toward the reset.
#
# It ASKS _quota_cap about later moments instead of inverting the ramp with a formula
# of its own. Two formulas for one rule would have to be kept in step by hand, and the
# one that drifted would be this one, the one nobody reads. The cap never falls as the
# reset nears, so the first moment it admits is found by halving: about twenty asks for
# a week of seconds, none of which forks.
_quota_admit_wait_monotonic() {
  local win="$1" used="$2" left="$3" lo=1 hi="$3" mid
  QWAIT_SECS="$left"; QWAIT_WHY="reset"
  # Still held with one second to go: only the reset itself will admit this.
  _quota_defers "$win" "$used" 1 && return 0
  # Not held even now: there is nothing to wait for (the callers do not ask this).
  _quota_defers "$win" "$used" "$hi" || { QWAIT_SECS=0; QWAIT_WHY="ramp"; return 0; }
  # Admitted with `lo` seconds left, held with `hi`: close the gap.
  while (( hi - lo > 1 )); do
    mid=$(( (lo + hi) / 2 ))
    if _quota_defers "$win" "$used" "$mid"; then hi=$mid; else lo=$mid; fi
  done
  QWAIT_SECS=$(( left - lo )); QWAIT_WHY="ramp"
  return 0
}

# _quota_span <seconds>: a length of time the way a log should say it, to one decimal
# and rounded to nearest, so two days less a second still reads "2.0 days".
_quota_span() {
  local s="$1" t
  if (( s >= 86400 )); then
    t=$(( (s * 10 + 43200) / 86400 )); printf '%d.%d days' "$(( t / 10 ))" "$(( t % 10 ))"
  elif (( s >= 3600 )); then
    t=$(( (s * 10 + 1800) / 3600 )); printf '%d.%d h' "$(( t / 10 ))" "$(( t % 10 ))"
  else
    printf '%d min' "$(( (s + 59) / 60 ))"
  fi
}

# _quota_cap_text <5h|7d> <seconds to that window's reset>: the cap in force as a log
# reads it, mode and all, e.g. `60% fixed by MINSPEC_QUOTA_ADMIT_PCT_7D` or
# `80.0% ramped: 10%/day held back, 2.0 days to reset, floor 60%`. No parentheses: the
# loop wraps a whole verdict in a pair of its own.
_quota_cap_text() {
  local win="$1" left="$2" var rate floor per
  _quota_cap "$win" "$left"
  if [[ "$win" == "7d" ]]; then
    var="MINSPEC_QUOTA_ADMIT_PCT_7D"; rate="$QUOTA_RAMP_PER_DAY_7D"; floor="$QUOTA_RAMP_FLOOR_7D"; per="day"
  else
    var="MINSPEC_QUOTA_ADMIT_PCT"; rate="$QUOTA_RAMP_PER_HOUR"; floor="$QUOTA_RAMP_FLOOR"; per="hour"
  fi
  if [[ "$QCAP_MODE" == "fixed" ]]; then
    printf '%d%% fixed by %s' "$(( QCAP_TENTHS / 10 ))" "$var"
  elif [[ "$QCAP_MODE" == "boosted" ]]; then
    printf '%d.%d%% boosted until %s by %s, the ramp alone %d.%d%%' \
      "$(( QCAP_TENTHS / 10 ))" "$(( QCAP_TENTHS % 10 ))" "$QBOOST_UNTIL" "$QUOTA_BOOST_FILE" \
      "$(( QCAP_BASE_TENTHS / 10 ))" "$(( QCAP_BASE_TENTHS % 10 ))"
  elif [[ "$QCAP_MODE" == "ceiling" ]]; then
    printf '%d.%d%% ceiling until %s by %s, the ramp and boost without it %d.%d%%' \
      "$(( QCAP_TENTHS / 10 ))" "$(( QCAP_TENTHS % 10 ))" "$QBOOST_UNTIL" "$QUOTA_BOOST_FILE" \
      "$(( QCAP_UNCEILED_TENTHS / 10 ))" "$(( QCAP_UNCEILED_TENTHS % 10 ))"
  elif (( left <= 0 )); then
    printf '%d.%d%% ramped: no reset time in the reading, so the floor' "$(( QCAP_TENTHS / 10 ))" "$(( QCAP_TENTHS % 10 ))"
  else
    printf '%d.%d%% ramped: %d%%/%s held back, %s to reset, floor %d%%' \
      "$(( QCAP_TENTHS / 10 ))" "$(( QCAP_TENTHS % 10 ))" "$(( 10#$rate ))" "$per" "$(_quota_span "$left")" "$(( 10#$floor ))"
  fi
}

# _quota_cap_config_text <5h|7d>: which mode a window will be judged in, for the times
# there is no reading to work an actual cap out from.
_quota_cap_config_text() {
  if [[ "$1" == "7d" ]]; then
    if [[ -n "$QUOTA_ADMIT_PCT_7D" ]]; then printf 'fixed at %d%% by MINSPEC_QUOTA_ADMIT_PCT_7D' "$(( 10#$QUOTA_ADMIT_PCT_7D ))"
    else printf 'ramped from a %d%% floor, %d%%/day held back' "$(( 10#$QUOTA_RAMP_FLOOR_7D ))" "$(( 10#$QUOTA_RAMP_PER_DAY_7D ))"; fi
  else
    if [[ -n "$QUOTA_ADMIT_PCT" ]]; then printf 'fixed at %d%% by MINSPEC_QUOTA_ADMIT_PCT' "$(( 10#$QUOTA_ADMIT_PCT ))"
    else printf 'ramped from a %d%% floor, %d%%/hour held back' "$(( 10#$QUOTA_RAMP_FLOOR ))" "$(( 10#$QUOTA_RAMP_PER_HOUR ))"; fi
  fi
}

quota_gate() {
  local vals p r o wp wr now why left cap5 cap7="" next=""
  QG_USED7=""; QG_CAP7=""; QG_MODE7=""; QG_USED5=""; QG_CAP5=""; QG_MODE5=""
  # Before anything else, including the bootstrap allowance: with a cap nobody can
  # read there is nothing to admit against, and a blind admit would spend an
  # allowance on a drain that is misconfigured, not merely unobserved.
  if why=$(_quota_cap_config_problem); then
    echo "defer:bad-config (${why}, so no cap can be worked out and the gate holds until it is fixed or unset)"
    return 42
  fi
  _quota_try_refresh
  _quota_boost_load
  now=$(date +%s)
  if ! vals=$(_quota_read); then
    local bc="$(_quota_bootstrap_count)"
    if (( bc < QUOTA_BOOTSTRAP_ADMITS )) && _quota_bootstrap_consume "$(( bc + 1 ))"; then
      echo "open:bootstrap $(( bc + 1 ))/${QUOTA_BOOTSTRAP_ADMITS} (no reading has ever existed at $QUOTA_FILE — admitting a bounded bootstrap cycle so the drain can reach a first reading; install a quota producer before this allowance runs out)"
      return 0
    fi
    echo "defer:no-reading (no usable $QUOTA_FILE, and the ${QUOTA_BOOTSTRAP_ADMITS}-admit bootstrap allowance is exhausted or unrecordable — refusing to run further blind. Install a quota producer: run a session whose statusline renders on this machine, or pipe a wall message into '$0 --quota-publish-wall'.)"
    return 42
  fi
  read -r p r o wp wr <<<"$vals"
  if (( now - o > QUOTA_STALE_SEC )); then
    echo "defer:stale (reading is $(( now - o ))s old, limit ${QUOTA_STALE_SEC}s, $QUOTA_FILE — holding until refreshed)"
    return 42
  fi
  # The WEEKLY ceiling is checked before anything to do with the 5h window, because the
  # two are INDEPENDENT: the 5h window turning over does not refill the weekly one. This
  # ordering is load-bearing — when the weekly check sat below the window-reset return,
  # a fresh reading whose 5h window had just reset was admitted with the weekly window
  # exhausted, which is precisely the wall this gate exists to prevent. It was reachable
  # on every single wake: sleep to the 5h reset, wake, get admitted, hit the weekly wall.
  #
  # The number after `defer:` is how long the hold will last if usage stands still: to
  # the reset under a fixed cap, and to the moment the ramp passes this usage under a
  # ramped one, which the reason then spells out.
  if (( wp >= 0 )); then
    left=$(( wr > now ? wr - now : 0 ))
    cap7=$(_quota_cap_text 7d "$left")
    _quota_cap 7d "$left"; QG_USED7="$wp"; QG_CAP7="$QCAP_TENTHS"; QG_MODE7="$QCAP_MODE"
    if _quota_defers 7d "$wp" "$left"; then
      if (( left > 0 )); then
        _quota_admit_wait 7d "$wp" "$left"
        [[ "$QWAIT_WHY" == "ramp" ]] && next="; at this usage the ramp next admits in $(_quota_span "$QWAIT_SECS")"
        [[ "$QWAIT_WHY" == "ceiling" ]] && next="; at this usage the ceiling_7d holds until ${QBOOST_UNTIL}, when the ramp admits, in $(_quota_span "$QWAIT_SECS")"
        echo "defer:${QWAIT_SECS} (7d window ${wp}% used — the WEEKLY ceiling, resets in $(( (left + 3599) / 3600 )) h; cap ${cap7}${next})"
      else
        # No usable weekly reset: this is the "no deadline" case _quota_sleep_plan
        # treats as the fixed backoff (#2603), never the 5h reset and never the
        # QUOTA_SLEEP_MAX clamp — printing either here would claim a wait this gate
        # does not actually ask for.
        echo "defer:$QUOTA_BACKOFF (7d window ${wp}% used — the WEEKLY ceiling, no usable reset time; cap ${cap7})"
      fi
      return 42
    fi
    cap7="; 7d window ${wp}% used, cap ${cap7}"
  elif [[ -n "$QUOTA_ADMIT_PCT_7D" ]]; then
    # A weekly cap was SET and this reading gives nothing to hold it against. The
    # verdict is unchanged (only some producers see the weekly window, and the 5h one
    # is still judged), but it is not passed over in silence: someone set that cap to
    # restrict the drain, 0 to pause it, and an admit that quietly skipped it would
    # look exactly like an admit that honoured it (#2586).
    cap7="; this reading reports NO weekly window, so the weekly cap of $(( 10#$QUOTA_ADMIT_PCT_7D ))% fixed by MINSPEC_QUOTA_ADMIT_PCT_7D was not applied"
  elif [[ -n "$QBOOST_CEIL_7D" ]]; then
    # The same, for a ceiling: it restricts the drain just as a fixed cap does.
    cap7="; this reading reports NO weekly window, so the ceiling_7d of ${QBOOST_CEIL_7D}% from ${QUOTA_BOOST_FILE} was not applied"
  fi
  if (( r <= now )); then
    QG_USED5="reset"
    echo "open:window-reset (resets_at already passed — proceeding${cap7})"
    return 0
  fi
  left=$(( r - now ))
  cap5=$(_quota_cap_text 5h "$left")
  _quota_cap 5h "$left"; QG_USED5="$p"; QG_CAP5="$QCAP_TENTHS"; QG_MODE5="$QCAP_MODE"
  if _quota_defers 5h "$p" "$left"; then
    _quota_admit_wait 5h "$p" "$left"
    [[ "$QWAIT_WHY" == "ramp" ]] && next="; at this usage the ramp next admits in $(_quota_span "$QWAIT_SECS")"
    echo "defer:${QWAIT_SECS} (5h window ${p}% used, resets in $(( (left + 59) / 60 )) min; cap ${cap5}${next})"
    return 42
  fi
  # No parentheses on this one: the loop quotes a verdict inside a pair of its own.
  echo "open:${p}% of the 5h window used, cap ${cap5}${cap7}"
  return 0
}

# quota_cap_line: the drain's admission verdict as a READER sees it, one line (in41).
#
#   open 7d 89% vs 92.4% ramped; 5h 29% vs 77.1% ramped | <quota_gate's own verdict>
#   closed 7d 95% vs 92.4% ramped; 5h not judged | defer:...
#   closed unknown | defer:stale (...)
#
# The word after each cap is QCAP_MODE, so `boosted` or `ceiling` as well (in72, in81).
# Readers branch on the first word only: both copies of drain_cap (cos-runner-loop.sh and
# cos.py) test `open ` and `closed ` and carry the rest as text.
#
# Exit 0 open, 42 closed, exactly as quota_gate. It IS quota_gate, so there is one cap
# and one comparison: anything outside this script that asks "may work start?" (the
# chief-of-staff runner, its loop, a handover note) reads this line instead of holding a
# threshold of its own. Two figures for one question is what held the runner "over cap"
# at 7d 90% on 2026-10-22 while this gate said open against 92.4%.
#
# A reader, so it spends nothing: QUOTA_BOOTSTRAP_ADMITS=0 means a missing reading is
# `closed`, never a blind admit, and graduation still pins at QUOTA_BOOTSTRAP_PIN. The
# producer refresh is left as quota_gate does it, so a reader judges the reading the
# drain would judge. Any failure to capture the verdict is `closed`.
quota_cap_line() {
  local tmp verdict rc w5 w7
  tmp=$(mktemp 2>/dev/null) || { echo "closed unknown | defer:no-scratch (mktemp failed, so no verdict could be captured)"; return 42; }
  rc=0
  QUOTA_BOOTSTRAP_ADMITS=0 quota_gate >"$tmp" || rc=$?   # `|| rc=`: 42 must not trip set -e
  verdict=$(head -n 1 "$tmp" 2>/dev/null); rm -f "$tmp"
  if [[ -z "$verdict" ]] || (( rc != 0 && rc != 42 )); then
    echo "closed unknown | defer:no-verdict (quota_gate exited ${rc} with no verdict line)"; return 42
  fi
  if [[ -z "$QG_USED7" && -z "$QG_USED5" ]]; then
    w7="unknown"
  else
    if [[ -n "$QG_USED7" ]]; then
      w7=$(printf '7d %d%% vs %d.%d%% %s' "$QG_USED7" "$(( QG_CAP7 / 10 ))" "$(( QG_CAP7 % 10 ))" "$QG_MODE7")
    else
      w7="7d unreported"
    fi
    if [[ "$QG_USED5" == "reset" ]]; then
      w5="5h window reset"
    elif [[ -n "$QG_USED5" ]]; then
      w5=$(printf '5h %d%% vs %d.%d%% %s' "$QG_USED5" "$(( QG_CAP5 / 10 ))" "$(( QG_CAP5 % 10 ))" "$QG_MODE5")
    else
      w5="5h not judged"
    fi
    w7="${w7}; ${w5}"
  fi
  # A boost that exists and is not in force is said on the line its reader parses.
  [[ -n "$QBOOST_NOTE" ]] && verdict="${verdict} | ${QBOOST_NOTE}"
  if (( rc == 0 )); then echo "open ${w7} | ${verdict}"; return 0; fi
  echo "closed ${w7} | ${verdict}"; return 42
}

# _quota_sleep_plan: how long to wait after a hold, and what set that length. Prints
# "<secs> <why>": `reset` (to the published reset), `ramp` (to the moment a ramped cap
# would next admit the usage as read), `ceiling` (to the moment the boost file's ceiling
# ends, when the ramp admits it), `fallback` (QUOTA_BACKOFF: the reading offers
# no usable deadline) or `clamp` (any of those, cut short at QUOTA_SLEEP_MAX). Clamped
# both ways, so a corrupt epoch can neither spin the loop nor park it for a week.
#
# WHY NOT SIMPLY "TO THE RESET" (#2514). Under a ramp the cap rises while the drain
# sleeps. A hold at 81% with the weekly cap at 81.0 lifts in a quarter of an hour;
# slept to the weekly reset, which the clamp turns into six hours, the drain would wake
# to find it could have been working for five and three quarters of them, and a ramp
# nobody is awake to see might as well be a fixed cap. So the wait is the gate's own
# answer to "when would you next admit this?" (_quota_admit_wait), which is the reset
# itself for a fixed cap or a spent window, and never later than the reset.
_quota_sleep_plan() {
  local vals p r o wp wr now secs="" why="fallback"
  _quota_boost_load 2>/dev/null   # the gate that held has already said what was wrong
  now=$(date +%s)
  if ! _quota_cap_config_problem >/dev/null && vals=$(_quota_read); then
    read -r p r o wp wr <<<"$vals"
    if (( now - o <= QUOTA_STALE_SEC )); then
      # Sleep toward whichever window is actually BINDING. When the weekly ceiling is
      # what deferred us, the 5h reset is the wrong deadline — it can be minutes away
      # while the weekly window is days out, so the loop would wake, re-defer, and
      # report "sleeping to the published reset" while sleeping to an irrelevant one.
      if (( wp >= 0 )) && _quota_defers 7d "$wp" "$(( wr > now ? wr - now : 0 ))"; then
        # The weekly window is what's binding (checked with its OWN reset, or 0 when
        # that reset has already passed — never the 5h window's). A passed-or-missing
        # weekly reset is not a deadline the gate can sleep toward, so this is "no
        # usable deadline", exactly the fallback branch below, not the 5h reset (#2603):
        # the 5h reset can be minutes away while the actual hold is the weekly ceiling,
        # days out, and sleeping to the wrong one wakes the loop early for nothing — or,
        # once a wrap producer's weekly figure goes stale for a stretch after its own
        # reset, with the old reading still fresh enough to pass the staleness check,
        # sleeps hours past a weekly hold that could have lifted the moment the producer
        # published the new week.
        if (( wr > now )); then
          _quota_admit_wait 7d "$wp" "$(( wr - now ))"
          secs=$(( QWAIT_SECS + QUOTA_SLEEP_MARGIN )); why="$QWAIT_WHY"
        else
          secs="$QUOTA_BACKOFF"; why="fallback"
        fi
      elif (( r > now )); then
        if _quota_defers 5h "$p" "$(( r - now ))"; then
          _quota_admit_wait 5h "$p" "$(( r - now ))"
          secs=$(( QWAIT_SECS + QUOTA_SLEEP_MARGIN )); why="$QWAIT_WHY"
        else
          # The meter shows room, so the gate is not what sent us here: a usage-limit
          # TEXT signal is, one the meter did not contradict or was not believed on. That
          # is a wall the reading cannot see, and the published 5h reset is the only
          # deadline it comes with, exactly as before the ramp.
          secs=$(( r - now + QUOTA_SLEEP_MARGIN )); why="reset"
        fi
      fi
    fi
  fi
  [[ -n "$secs" ]] || { secs="$QUOTA_BACKOFF"; why="fallback"; }
  (( secs < QUOTA_SLEEP_MIN )) && secs="$QUOTA_SLEEP_MIN"
  # Cut short, the sleep no longer ends where its reason says it does, so the reason
  # changes with it: a line promising "to the published reset" over a six-hour sleep
  # toward a reset four days off is a claim the log should not make.
  (( secs > QUOTA_SLEEP_MAX )) && { secs="$QUOTA_SLEEP_MAX"; why="clamp"; }
  printf '%d %s\n' "$secs" "$why"
}

# quota_sleep_secs: how long to wait for the window, from the PUBLISHED reset
# rather than a fixed guess, and no longer than a ramped cap needs to admit again
# (_quota_sleep_plan). Always a bare integer: it is fed straight to sleep.
quota_sleep_secs() {
  local plan
  plan=$(_quota_sleep_plan)
  printf '%d\n' "${plan%% *}"
}

# _quota_meter_admits: exit 0 iff the reading AS IT STANDS shows room in every window
# the meter can see. Prints quota_gate's own verdict line, so the log names the reading.
#
# It IS quota_gate, run with the producer refresh and the bootstrap allowance switched
# off, rather than a second copy of the gate's rules: one predicate with two consumers
# cannot drift, and a drifted copy is how #1676's weekly-ceiling ordering bug hid. With
# the bootstrap allowance at 0 a missing reading defers (nothing to contradict with) and
# spends no admit finding that out; with refresh off it makes no call. A stale reading
# defers, exactly as the gate does. The early return below changes no verdict (the gate
# defers on a missing reading too); it only keeps the gate's admission wording, "refusing
# to run further blind", out of a log line about a pause.
_quota_meter_admits() {
  _quota_read >/dev/null 2>&1 || { echo "defer:no-reading (no usable $QUOTA_FILE)"; return 42; }
  ( QUOTA_REFRESH=0; QUOTA_BOOTSTRAP_ADMITS=0; quota_gate )
}

# quota_signal_sleep_decision [<streak>]: how long to rest after a usage-limit TEXT
# signal, and why. Prints "<secs> <verdict> <the meter's own verdict>". Pure: reads
# QUOTA_FILE and nothing else. <streak> is how many signals in a row the meter has
# already contradicted (the loop's QUOTA_CONTRADICTED_STREAK).
#   contradicted — a fresh reading shows room everywhere: rest QUOTA_CONTRADICTED_BACKOFF.
#   overruled    — it shows room, but has already contradicted QUOTA_CONTRADICT_MAX
#                  signals in a row, so it is not seeing what binds: fail closed.
#   confirmed    — it agrees, or cannot speak (stale or missing): fail closed.
# "Fail closed" is quota_sleep_secs, the sleep every text signal took before #2233.
quota_signal_sleep_decision() {
  local streak="${1:-0}" meter secs
  [[ "$streak" =~ ^[0-9]+$ ]] || streak=0
  if meter=$(_quota_meter_admits); then
    if (( streak < QUOTA_CONTRADICT_MAX )); then
      secs="$QUOTA_CONTRADICTED_BACKOFF"
      [[ "$secs" =~ ^[0-9]+$ ]] || secs="$QUOTA_SLEEP_MIN"
      (( secs < QUOTA_SLEEP_MIN )) && secs="$QUOTA_SLEEP_MIN"
      (( secs > QUOTA_SLEEP_MAX )) && secs="$QUOTA_SLEEP_MAX"
      printf '%d contradicted %s\n' "$secs" "$meter"
    else
      printf '%d overruled %s\n' "$(quota_sleep_secs)" "$meter"
    fi
  else
    printf '%d confirmed %s\n' "$(quota_sleep_secs)" "$meter"
  fi
}

# quota_publish_notice <notice-lines>: publish the deadline a CLI limit notice carries,
# as the drain always has, unless a fresh reading contradicts the notice (#2233).
#
# Only the CLI's own notice lines reach the wall parser now, never the whole capture:
# it takes the FIRST `resets <time>` it finds, and a capture can quote one in an issue
# title or an agent's summary. And the meter gets its vote first because a published
# wall reading is 100%: written over a fresh reading that contradicts it, it would
# silence the one witness that could have caught a false signal, and keep the drain
# asleep until whatever reset the quoted text named. The same streak bound applies, so
# once the veto is spent the wall is published whatever the meter says.
quota_publish_notice() {
  local meter
  _quota_try_refresh
  if (( QUOTA_CONTRADICTED_STREAK < QUOTA_CONTRADICT_MAX )) && meter=$(_quota_meter_admits); then
    echo "[drain] NOT publishing a wall reading for that signal: a fresh meter reading contradicts it (${meter}) — #2233." >&2
    return 0
  fi
  quota_publish_wall <<<"$1" >/dev/null 2>&1 || true
}

# quota_signal_backoff_sleep: the rc=42 rest when a child's TEXT was the only witness.
# Refreshes the meter first (forced: see _quota_try_refresh), then rests per
# quota_signal_sleep_decision, saying out loud which way the meter voted and why.
#
# Only a CLEAN cycle resets QUOTA_CONTRADICTED_STREAK (run_loop's rc=0 arm), never a
# fail-closed rest here. Resetting it after the long sleep would re-arm the veto for a
# cap the meter has already shown it cannot see, and every re-armed veto buys one more
# launch into that cap: contradicted, overruled, contradicted, overruled.
quota_signal_backoff_sleep() {
  local decision secs verdict meter
  _quota_try_refresh force
  decision=$(quota_signal_sleep_decision "$QUOTA_CONTRADICTED_STREAK")
  read -r secs verdict meter <<<"$decision"
  case "$verdict" in
    contradicted)
      QUOTA_CONTRADICTED_STREAK=$(( QUOTA_CONTRADICTED_STREAK + 1 ))
      echo "[drain] usage-limit signal CONTRADICTED by the meter (${meter}) — backing off ${secs}s, not sleeping to the published reset (#2233; ${QUOTA_CONTRADICTED_STREAK}/${QUOTA_CONTRADICT_MAX} in a row)."
      wait_interval "$secs"
      ;;
    overruled)
      echo "[drain] usage-limit signal contradicted by the meter again (${meter}) after ${QUOTA_CONTRADICTED_STREAK} in a row — the meter is not seeing the cap that binds, so failing closed until a cycle completes cleanly (#2233)."
      quota_backoff_sleep
      ;;
    *)
      echo "[drain] usage-limit signal not contradicted by the meter (${meter}) — failing closed."
      quota_backoff_sleep
      ;;
  esac
}

# quota_gate_sleep_decision: the rest after quota_gate itself deferred (#3466). Prints
# "<secs> <cleared|held> <the meter's own verdict>". Pure: reads QUOTA_FILE only.
#   cleared — the gate NOW admits (another producer refreshed the reading while in-flight
#             work drained, e.g. after a defer:stale): the hold is over, rest QUOTA_SLEEP_MIN.
#             Sleeping to the 5h reset here would be wrong: _quota_sleep_plan reads "room on
#             the meter" as "a text signal sent us", which is only false when no usage-limit
#             text was seen this cycle. With text seen (QUOTA_TEXT_SEEN=1 / $1=1) the verdict is
#             `text-signal` and quota_gate_backoff_sleep hands the rest to the #2233 path.
#   held    — the gate still defers, stale or missing included: quota_sleep_secs, as before.
quota_gate_sleep_decision() {
  local meter secs text_seen="${1:-0}"
  if meter=$(_quota_meter_admits); then
    if [[ "$text_seen" == "1" ]]; then
      printf '0 text-signal %s\n' "$meter"
      return 0
    fi
    secs="$QUOTA_SLEEP_MIN"
    [[ "$secs" =~ ^[0-9]+$ ]] || secs=60
    printf '%d cleared %s\n' "$secs" "$meter"
  else
    printf '%d held %s\n' "$(quota_sleep_secs)" "$meter"
  fi
}

# quota_gate_backoff_sleep: the rc=42 rest when quota_gate itself deferred. The gate is
# asked again first, because the reading can have moved during the wait for in-flight work.
quota_gate_backoff_sleep() {
  local decision secs verdict meter
  decision=$(quota_gate_sleep_decision "$QUOTA_TEXT_SEEN")
  read -r secs verdict meter <<<"$decision"
  if [[ "$verdict" == "text-signal" ]]; then
    echo "[drain] quota hold cleared (${meter}) but a usage-limit notice arrived this cycle — taking the text-signal path, not the short rest (#2233, #3466)."
    quota_signal_backoff_sleep
  elif [[ "$verdict" == "cleared" ]]; then
    echo "[drain] quota hold already cleared (${meter}) — resting ${secs}s, not sleeping to the published reset (#3466)."
    wait_interval "$secs"
  else
    quota_backoff_sleep
  fi
}

# quota_health: one line, once per loop, saying whether admission control is actually
# SEEING DATA. A STALE reading, or a MISSING one whose bootstrap allowance is
# exhausted, correctly HOLDS the gate shut (defers every cycle, #1775) rather than
# admitting blind — but that hold is still uninformed, not weighing a real usage
# number, just refusing on principle until one exists. A MISSING reading with
# bootstrap admits still available is a THIRD state, distinct from both: not yet
# failing closed, still admitting blind on a small bounded budget (see
# QUOTA_BOOTSTRAP_ADMITS / quota_gate). An inert gate and a healthy one still look
# identical from the outside otherwise (constitution invariant 2: no silent gate).
# This is the difference between installed and adopted: say out loud when the gate
# cannot see anything, and which of the three states it is actually in — never
# consumes a bootstrap admit itself, this only READS the counter (_quota_bootstrap_count).
#
# Every state also says which CAP the gate is judging against and in which mode
# (#2514): the cap in force when there is a reading to work it out from, and each
# window's mode when there is not. A fixed cap lives only in the environment of the
# process started with it, so this line is the one place a reader can tell a loop
# that was started capped from one that was not (#2573).
quota_health() {
  local vals p r o wp wr now why caps
  if why=$(_quota_cap_config_problem); then
    echo "inert: the cap cannot be worked out (${why}), so admission control is HOLDING (failing closed) on every reading until that knob is fixed or unset."
    return 0
  fi
  _quota_boost_load
  now=$(date +%s)
  caps="Caps once a reading exists: 5h $(_quota_cap_config_text 5h); 7d $(_quota_cap_config_text 7d)."
  if ! vals=$(_quota_read); then
    local bc; bc=$(_quota_bootstrap_count)
    if (( bc < QUOTA_BOOTSTRAP_ADMITS )); then
      echo "inert: no reading at $QUOTA_FILE — admission control is BLIND but NOT YET FAILING CLOSED: bootstrap allowance ${bc}/${QUOTA_BOOTSTRAP_ADMITS} recorded, and the gate still attempts a bounded blind admit until it is exhausted, a real reading appears, or $QUOTA_BOOTSTRAP_FILE turns out to be unwritable (an attempt that can't be recorded is refused rather than granted uncounted — this reports the counter, not writability). Install a quota producer before it runs out. ${caps}"
    else
      echo "inert: no reading at $QUOTA_FILE, and the ${QUOTA_BOOTSTRAP_ADMITS}-admit bootstrap allowance is exhausted — admission control is BLIND and HOLDING (failing closed). Install a quota producer: run a session whose statusline renders on this machine, or pipe a wall message into '--quota-publish-wall'. ${caps}"
    fi
    return 0
  fi
  read -r p r o wp wr <<<"$vals"
  if (( now - o > QUOTA_STALE_SEC )); then
    echo "inert: reading is $(( (now - o) / 60 )) min old (limit $(( QUOTA_STALE_SEC / 60 )) min) — admission control is BLIND and HOLDING (failing closed) at $QUOTA_FILE. ${caps}"
    return 0
  fi
  # A 5h window whose reset has passed is admitted as reset whatever it says it used,
  # so no cap applies to it; saying "floor" there would describe a check that is not made.
  if (( r > now )); then
    caps="Cap in force: 5h $(_quota_cap_text 5h "$(( r - now ))")"
  else
    caps="Cap in force: 5h none, that window has reset"
  fi
  if (( wp >= 0 )); then
    echo "live: 5h window ${p}% used, resets in $(( (r - now) / 60 )) min; 7d window ${wp}% used. ${caps}; 7d $(_quota_cap_text 7d "$(( wr > now ? wr - now : 0 ))")."
  else
    [[ -n "$QUOTA_ADMIT_PCT_7D" ]] && caps="${caps}; the weekly cap of $(( 10#$QUOTA_ADMIT_PCT_7D ))% fixed by MINSPEC_QUOTA_ADMIT_PCT_7D is NOT being applied, there being no weekly window to hold against it"
    echo "live: 5h window ${p}% used, resets in $(( (r - now) / 60 )) min (no weekly reading). ${caps}."
  fi
}

# quota_publish_wall: the REACTIVE producer, reading the wall message on stdin.
#
# The statusline publisher only runs when a statusline RENDERS. VS Code and headless
# sessions never render one, so on those machines nothing is ever published — and this
# producer only ever fires from INSIDE a dispatch (classify_dispatch calls it after a
# dispatch reports a usage-limit hit). On a machine that has never had a reading, that
# is exactly what quota_gate's bootstrap allowance exists to unblock: without it, no
# dispatch could ever run, so this producer could never run either — a permanent
# deadlock, not a hold (#1775 review, BLOCKING). The bootstrap allowance is small and
# self-exhausting (QUOTA_BOOTSTRAP_ADMITS); once it runs out with still no reading, the
# gate HOLDS every cycle closed for real, loud not invisible: quota_gate prints why on
# every deferred cycle. This is the reading that is always available once a dispatch
# CAN run: it arrives at the exact moment the window is exhausted.
#
# It is strictly worse than the statusline reading (no percentage, so no PREDICTIVE
# admission — only the deadline) but it needs no credentials and makes no network call,
# and it is what turns the backoff from a blind 1800s guess into a real deadline.
#
# The message carries a clock time and a zone but NO DATE, so the rollover is inferred:
# a time already past today means tomorrow.
#
# EXTRACTION (#1062): delegates to `parseResetInstant`, the SAME pure, unit-tested
# seam (.github/scripts/ai-review-guard.js, next to `isQuotaExhaustion`) the
# ai-review retry already schedules against (#1204, .github/workflows/ai-review.yml).
# One tested implementation, never two that can quietly drift apart. (`is_quota` no
# longer delegates to that file: since #2233 it is a pure-bash notice match, see
# quota_notice_lines above. Only the reset-time parse still goes through node.)
#
# This used to be a second, bash-only regex+`date` extractor, hand-rolled separately
# from parseResetInstant. It only ever matched the ABSOLUTE clock form ("resets
# 8:40am (Zone)") — but isQuotaExhaustion's own pattern (`resets? (at|in)`) already
# classifies the RELATIVE form ("resets in 25 minutes", "try again in 2 hours") as
# quota-exhaustion too, so a message shaped that way was correctly detected as a
# quota hit yet silently fell back to the flat QUOTA_BACKOFF guess here
# — the exact "we capture the text and throw the timestamp away" gap #1062 exists to
# close. parseResetInstant already handles both forms (with a DST-safe zoned
# conversion for the absolute one); reusing it fixes the relative form here for free
# and makes the two call sites impossible to drift apart again.
#
# MULTI-PRODUCER NOTE — do not "fix" this into a bug. More than one producer writes
# QUOTA_FILE (a statusline render, this wall parser, and a poller). Last-writer-wins is
# correct in BOTH directions here, but by convergence rather than by design:
#   • at a wall hit this writes 100, which is true and beats any older live reading;
#   • ~10 min later a poller overwrites it with a real level, which is also true,
#     because a wall reading is a point measurement that never decays on its own.
# Making the wall reading STICKY — e.g. suppressing refresh until resets_at — would
# pin the level at 100 for hours and starve the queue long after the window reopened.
# The staleness rule, not stickiness, is what keeps a wall reading from being believed
# forever.
quota_publish_wall() {
  local text now iso target
  text=$(cat)
  now=$(date +%s)

  iso=""
  if [[ -f "$GUARD" ]]; then
    iso=$(GUARD="$GUARD" NOW_MS="$(( now * 1000 ))" node -e '
      const fs = require("fs");
      const { parseResetInstant } = require(process.env.GUARD);
      let t = ""; try { t = fs.readFileSync(0, "utf-8"); } catch {}
      const out = parseResetInstant(t, Number(process.env.NOW_MS));
      if (out) process.stdout.write(out);
    ' <<<"$text" 2>/dev/null) || iso=""
  fi
  [[ -n "$iso" ]] || { echo "no reset time in text" >&2; return 1; }
  target=$(date -u -d "$iso" +%s 2>/dev/null)
  [[ -n "$target" ]] || { echo "could not parse '$iso'" >&2; return 1; }

  # At the wall the window is spent by definition. 100 makes every consumer defer,
  # which is exactly right until the deadline passes.
  local tmp="${QUOTA_FILE}.$$.tmp"
  mkdir -p "$(dirname "$QUOTA_FILE")" 2>/dev/null
  printf '{"used_percentage":100,"resets_at":%s,"observed_at":%s,"source":"wall"}\n' \
    "$target" "$now" > "$tmp" 2>/dev/null || { rm -f "$tmp"; return 1; }
  mv -f "$tmp" "$QUOTA_FILE" 2>/dev/null || { rm -f "$tmp"; return 1; }
  echo "published:$target (from the wall message, resets $iso)"
}

# quota_backoff_sleep: the rc=42 rest. Sleeps to the deadline; wait_interval still
# bails the moment the session dies, so a multi-hour wait stays interruptible.
#
# The line says what set the length, because they are different promises: the published
# reset; the moment a ramped cap would next admit (#2514, sooner than the reset, and the
# reason a ramp is ever seen); the fixed backoff, when the reading offers no deadline at
# all; or the longest single sleep, when the hold outlasts it. The last two used to
# claim "the published reset rather than a guess" as well, one while being the guess
# and the other while stopping days short of the reset.
quota_backoff_sleep() {
  local plan secs why
  plan=$(_quota_sleep_plan)
  read -r secs why <<<"$plan"
  case "$why" in
    ramp)
      echo "[drain] quota cap holding - sleeping ${secs}s, until the ramped cap would next admit at this usage, not on to the reset." ;;
    ceiling)
      echo "[drain] quota ceiling holding - sleeping ${secs}s, until the ceiling_7d in ${QUOTA_BOOST_FILE} ends and the ramp admits at this usage." ;;
    fallback)
      echo "[drain] quota window exhausted — sleeping ${secs}s, the fixed backoff: no deadline could be taken from the reading (it is missing, stale, or carries no usable reset time)." ;;
    clamp)
      echo "[drain] quota window exhausted — sleeping ${secs}s, the longest single sleep (MINSPEC_QUOTA_SLEEP_MAX): the hold outlasts it, and the gate is asked again on waking." ;;
    *)
      echo "[drain] quota window exhausted — sleeping ${secs}s, to the published reset rather than a guess." ;;
  esac
  wait_interval "$secs"
}

# wait_interval <seconds>: sleep in POLL-sized chunks, bailing the moment the
# session dies so the loop reacts within MINSPEC_DRAIN_POLL, not a whole interval.
# The sleep is backgrounded and waited on so a SIGTERM trap fires at once instead
# of after the chunk (#1187): bash defers a trap until a FOREGROUND child returns.
#
# `sleep` counts MONOTONIC time, which stops while the host is suspended, so a chunk
# can take hours on the wall clock. That once left the log silent for 8.6 hours inside
# one 1200 s wait and read as a stall (#3064). A chunk the wall clock overran by more
# than WALL_JUMP_SLACK is therefore logged, once per chunk, as it ends. The wait itself
# is not shortened: it still sleeps what it was asked to.
wait_interval() {
  local remaining="$1" chunk before overrun
  while (( remaining > 0 )); do
    session_alive "$SESSION_PID" || return 0
    chunk=$(( remaining < POLL ? remaining : POLL ))
    before=$EPOCHSECONDS
    sleep "$chunk" &
    wait $! || true  # swallow-ok: wait returns >128 when a trapped signal interrupts it; the trap handler does the work
    overrun=$(( EPOCHSECONDS - before - chunk ))
    if (( overrun > WALL_JUMP_SLACK )); then
      echo "[drain] wall clock moved $(( overrun + chunk ))s during a ${chunk}s wait at $(date -u +%Y-%m-%dT%H:%M:%SZ): the host was suspended or this process was frozen, so nothing ran or logged in that time (#3064). The wait goes on where it stopped. max_lifetime counts wall-clock time, so a long suspend can end the loop at its next check."
    fi
    remaining=$(( remaining - chunk ))
  done
}

# drain_paused: exit 0 iff the pause marker exists (#1187). Anything else — absent,
# unreadable parent — is "not paused", so a drain nobody paused behaves as before.
drain_paused() { [[ -e "$PAUSE_FILE" ]]; }

# lock_held: exit 0 iff the singleton lock file holds THIS loop's own PID (#2241).
# BASHPID, not $$: the loop is a backgrounded subshell (see the acquire block below).
lock_held() { [[ "$(cat "$LOCK" 2>/dev/null || true)" == "$BASHPID" ]]; }  # swallow-ok: an unreadable lock reads as empty, which is "not ours"

# lock_release: remove the lock only if it still names this loop (#2241). The EXIT trap and
# the SIGTERM handler used to `rm -f "$LOCK"` unconditionally, so a loop that had lost its
# lock (or never held it) deleted the file a DIFFERENT live loop held, and the next
# --auto start saw no lock and launched a second concurrent loop.
lock_release() {
  if lock_held; then
    rm -f "$LOCK"
  else
    echo "[drain] not releasing $LOCK — it no longer names this loop (pid $BASHPID); leaving the current holder's lock alone."
  fi
}

# _drain_on_signal <SIGNAL> <exit-code>: the loop's SIGTERM handler (#1187).
# Says why it stopped, TERMs the children it started (a dispatch's own EXIT trap then
# releases its lease), drops the lock, and exits. Idempotent: a second SIGTERM while
# this runs is ignored.
_drain_on_signal() {
  trap '' TERM
  echo "[drain] stopping on $1 — loop pid $BASHPID, releasing lock."
  local kids
  kids="$(jobs -p 2>/dev/null || true)"  # swallow-ok: no jobs is the common case
  # shellcheck disable=SC2086
  [[ -z "$kids" ]] || kill -TERM $kids 2>/dev/null || true
  lock_release
  trap - EXIT  # the lock is already handled; a second lock_release would log a phantom holder
  exit "$2"
}

# zai_key_note: one line saying WHERE the shadow-triage z.ai key would come from, never
# what it is (queue item zaikey23). The key's only consumer is scripts/shadow-triage.sh,
# which reads the key file itself, so the preferred state is "file": the value then lives
# only in that short-lived process's memory. "env" means the key sits in THIS drain's
# environment and every child's, readable by any same-user process via
# /proc/<pid>/environ — exactly how job spec-2853-1023 came to print it — so it is
# called out loudly. Runs in a subshell so sourcing the lib defines nothing here.
zai_key_note() {
  (
    # shellcheck source=scripts/lib/shadow-triage.sh
    source "${SCRIPT_DIR}/lib/shadow-triage.sh"
    case "$(shadow_key_source)" in
      file) echo "[drain] z.ai key: read from $(shadow_key_file) by shadow-triage only (not in this drain's environment)." ;;
      env|legacy-env)
        echo "[drain] WARNING: z.ai key is in this drain's ENVIRONMENT (inherited by every child, readable via /proc/<pid>/environ)." >&2
        echo "[drain]   Move it to $(shadow_key_file) (mode 600) and remove it from the session env, then restart the drain (zaikey23)." >&2 ;;
      *) echo "[drain] z.ai key: none (key file $(shadow_key_file): $(shadow_key_file_state)) — the shadow-triage instrument is inert; real triage is unaffected." >&2 ;;
    esac
  )
}

# self_hash: sha256 of THIS script as it is on disk now; empty when unreadable (#3397).
# bash parses the loop's functions once at process start, so a merged fix to this file
# stays inert in a running loop. The freshness check on the run directory covers only the
# helpers the loop calls, not the loop's own functions. MINSPEC_DRAIN_SELF is a test seam.
DRAIN_SELF="${MINSPEC_DRAIN_SELF:-${SCRIPT_DIR}/$(basename "${BASH_SOURCE[0]}")}"
self_hash() {
  local out
  if out="$(sha256sum "$DRAIN_SELF" 2>/dev/null)"; then printf '%s\n' "${out%% *}"; fi
}

# self_drifted <start-hash>: exit 0 iff the script on disk is not the one this process
# loaded. An unreadable script counts as drifted: fail closed, never silently keep running
# code that can no longer be compared. An empty <start-hash> means the comparison was
# never possible (the caller already warned), so it reports not drifted.
self_drifted() {
  local start="$1" now
  [[ -n "$start" ]] || return 1
  now="$(self_hash)"
  [[ "$now" != "$start" ]]
}

# run_loop: the session-scoped continuous scheduler. Repeats run_cycle until the
# session ends, the wall-clock cap is hit, freshness fails persistently, or too
# many consecutive cycle errors accrue. Quota signals pause-and-retry; a single
# cycle error never kills the loop (log + continue).
run_loop() {
  local deadline consec=0 rc start_hash
  local LOOP_PAUSED=false
  deadline=$(( $(date +%s) + MAX_LIFETIME ))
  start_hash="$(self_hash)"
  if [[ -z "$start_hash" ]]; then
    echo "[drain] WARNING: cannot hash $DRAIN_SELF — a merged fix to this script will NOT end this loop; restart it by hand to pick one up (#3397)." >&2
  fi
  echo "[drain] continuous loop started (session=$SESSION_PID$(session_anchor_note), interval=${INTERVAL}s, quota_backoff=${QUOTA_BACKOFF}s, max_lifetime=${MAX_LIFETIME}s)."
  echo "[drain] quota gate — $(quota_health)"
  zai_key_note
  while :; do
    if ! session_alive "$SESSION_PID"; then
      echo "[drain] session $SESSION_PID ended — stopping loop (drain dies with the session)."; break
    fi
    # Singleton check (#2241): a loop that no longer holds the lock must not keep
    # dispatching beside the loop that does. Exit rather than race it on one queue.
    if ! lock_held; then
      echo "[drain] lock $LOCK no longer names this loop (pid $BASHPID; holder: $(cat "$LOCK" 2>/dev/null || echo none)) — stopping loop so two loops never dispatch from one queue (#2241)."; break
    fi
    if (( $(date +%s) >= deadline )); then
      echo "[drain] max lifetime (${MAX_LIFETIME}s) reached — stopping loop (backstop cap)."; break
    fi

    # Code drift (#3397): the functions this loop runs were parsed at start. When the script
    # on disk differs, end the loop so drain-service.sh starts the new code. Checked between
    # cycles, so a cycle in flight finishes first.
    if self_drifted "$start_hash"; then
      echo "[drain] $DRAIN_SELF changed (or became unreadable) since this loop started — stopping so the supervisor starts the new code (#3397)."; break
    fi

    # Pause (#1187): checked HERE, between cycles, so a cycle in flight always finishes.
    # One log line per transition, not one per poll.
    if drain_paused; then
      if ! $LOOP_PAUSED; then
        LOOP_PAUSED=true
        echo "[drain] PAUSED — marker $PAUSE_FILE present; idling, no new cycle until it is removed (scripts/drain-inbox.sh --resume)."
      fi
      wait_interval "$POLL"
      continue
    fi
    if $LOOP_PAUSED; then
      LOOP_PAUSED=false
      echo "[drain] RESUMED — pause marker removed; starting the next cycle."
    fi

    rc=0; run_cycle || rc=$?
    if $RUN_DIR_RESTART; then
      echo "[drain] RESTART-ON-MAIN-MOVE: run dir is behind origin/main and this loop executes from it — stopping so drain-service.sh refreshes the run dir and relaunches the new code in the same service start (#3747)."; break
    fi
    case "$rc" in
      0)
        consec=0
        # A clean cycle ends a run of contradicted signals: nothing walled this time.
        # This is the ONLY place the streak resets (see quota_signal_backoff_sleep).
        QUOTA_CONTRADICTED_STREAK=0
        wait_interval "$INTERVAL"
        ;;
      42)
        # Quota window exhausted (#609): pause, do NOT count as a failure, and
        # keep probing — the window resets on its own and the next cycle resumes.
        # When a child's TEXT was the only witness, the meter gets a vote on how
        # long (#2233); when quota_gate itself deferred, it already had one.
        consec=0
        if [[ "$QUOTA_PAUSE_CAUSE" == "signal" ]]; then
          quota_signal_backoff_sleep
        else
          quota_gate_backoff_sleep
        fi
        ;;
      *)
        consec=$((consec + 1))
        echo "[drain] cycle error (rc=$rc) — ${consec}/${MAX_CONSEC_FAIL} consecutive."
        if (( consec >= MAX_CONSEC_FAIL )); then
          echo "[drain] $consec consecutive cycle errors — stopping loop cleanly (likely a persistent auth/config failure, not transient)."
          break
        fi
        wait_interval "$INTERVAL"
        ;;
    esac
  done
  echo "[drain] loop exited."
}

# Parse EVERY argument, not just $1 (#1591). This was a bare `case "${1:-}"` with no
# loop and no shift, so `--auto --dry-run` matched `--auto` and silently DISCARDED
# `--dry-run` — a preview command that started a real drain and wrote to GitHub. The
# unknown-arg arm below was asymmetric in the same way: it rejected a typo in first
# position while dropping anything after it in silence.
#
# The seam cases (--session-alive, --should-continue, --checkout-occupied, ...) read
# their operands from $2/$3 and `exit` immediately, so they never reach the shift and
# are unaffected by the loop.
while [[ $# -gt 0 ]]; do
case "$1" in
  --concurrency)
    # Pure seam (#1208): print the VALIDATED fan-out width the loop would use, so a
    # test can assert the default and the fail-safe without running a dispatch.
    _validated_concurrency "${MINSPEC_DRAIN_CONCURRENCY:-1}"
    exit 0
    ;;
  --breaker-decide)
    # Pure seam (#1208): `--breaker-decide <halt> <outcomes-csv>` → halt|continue.
    # The autocompact breaker is the gate that caught two real outages, so its rule
    # is unit-tested directly rather than inferred from a live run.
    shift
    _breaker_decide "${1-}" "${2-}"
    exit 0
    ;;
  --pref-path)
    # Single source of truth for the opt-in pref location. The session-start
    # hook lives one directory deeper (scripts/hooks/) than this script, so it
    # MUST NOT recompute PREF_FILE with its own relative `..` walk — that drift
    # is exactly what silently disabled auto-drain (the hook read
    # scripts/.minspec/auto-drain, one level too shallow, while --enable-auto
    # wrote the correct repo-root .minspec/auto-drain). The hook asks us instead.
    echo "$PREF_FILE"
    exit 0
    ;;
  --quota-health)
    # Pure seam: is admission control live or inert? Always exit 0 — this reports, it
    # never gates.
    quota_health; exit 0
    ;;
  --quota-publish-wall)
    # Pure seam: read a wall message on stdin, publish its deadline. Offline.
    quota_publish_wall; exit $?
    ;;
  --quota-gate)
    # Pure seam: would the drain admit a cycle right now? exit 0 admit / 42 defer,
    # with the reason on stdout. Offline by construction — reads local files only
    # (QUOTA_FILE, and its QUOTA_BOOTSTRAP_FILE sidecar on a "no reading" verdict).
    quota_gate; exit $?
    ;;
  --quota-cap)
    # Reader seam (in41): quota_gate's verdict with each window's used% against its cap,
    # one line, exit 0 open / 42 closed. Spends no bootstrap admit. See quota_cap_line.
    quota_cap_line; exit $?
    ;;
  --quota-sleep)
    # Pure seam: how many seconds to wait for the window, from the published
    # deadline. Always a bare integer, because it is fed straight to sleep.
    quota_sleep_secs; exit 0
    ;;
  --quota-signal-sleep)
    # Pure seam (#2233): the rest after a usage-limit TEXT signal, given how many
    # signals in a row the meter has already contradicted. Prints
    # "<secs> <contradicted|overruled|confirmed> <quota_gate's verdict>". Offline,
    # reads QUOTA_FILE only, and never spends a bootstrap admit.
    quota_signal_sleep_decision "${2:-0}"; exit 0
    ;;
  --quota-gate-sleep)
    # Pure seam (#3466): the rest after quota_gate itself deferred. Prints
    # "<secs> <cleared|held|text-signal> <quota_gate's verdict>"; optional arg <text_seen 0|1>. Offline, reads QUOTA_FILE only.
    quota_gate_sleep_decision "${2:-0}"; exit 0
    ;;
  --session-alive)
    # Pure seam: is the session (or any pid) still alive?
    if session_alive "${2:?Usage: drain-inbox.sh --session-alive <pid>}"; then exit 0; else exit 1; fi
    ;;
  --dispatch-alive)
    # Pure seam: is a dispatch for <issue> genuinely running? This is witness 2 of
    # the reaper, so it gets driven against a REAL process rather than asserted on
    # source text — a pattern that silently never matches is indistinguishable from
    # "nothing is running", and reads as a dead issue rather than a broken witness.
    if dispatch_alive_for "${2:?Usage: drain-inbox.sh --dispatch-alive <issue>}"; then exit 0; else exit 1; fi
    ;;
  --should-continue)
    # Pure seam: combined loop guard = session-alive AND before the lifetime cap.
    # Exit 0 (print "continue") to keep looping; exit 1 (print the stop reason) to
    # stop. Mirrors the checks run_loop makes at the top of each iteration.
    _pid="${2:?Usage: drain-inbox.sh --should-continue <pid> <deadline-epoch>}"
    _deadline="${3:?Usage: drain-inbox.sh --should-continue <pid> <deadline-epoch>}"
    if (( $(date +%s) >= _deadline )); then echo "max-lifetime reached"; exit 1; fi
    if ! session_alive "$_pid"; then echo "session $_pid ended"; exit 1; fi
    echo "continue"; exit 0
    ;;
  --self-drift)
    # Pure seam (#3397): with a hash, exit 0 iff this script differs from it; bare, print the current hash.
    if [[ -z "${2:-}" ]]; then self_hash; exit 0; fi
    if self_drifted "$2"; then echo "drifted"; exit 0; else echo "same"; exit 1; fi
    ;;
  --zai-key-note)
    # Pure seam (zaikey23): the startup line naming the z.ai key's SOURCE. Never its value.
    zai_key_note; exit 0
    ;;
  --paused)
    # Pure seam (#1187): is the pause marker present? exit 0 paused / 1 not.
    if drain_paused; then echo "paused"; exit 0; else echo "running"; exit 1; fi
    ;;
  --pause)
    mkdir -p "$(dirname "$PAUSE_FILE")"
    : > "$PAUSE_FILE"
    echo "⏸️   Drain PAUSE requested. A running loop finishes its current cycle, then idles. Marker: $PAUSE_FILE. Resume: scripts/drain-inbox.sh --resume"
    exit 0
    ;;
  --resume)
    rm -f "$PAUSE_FILE"
    echo "▶️   Drain pause marker removed ($PAUSE_FILE). A running loop resumes within one poll."
    exit 0
    ;;
  --unlaned)
    # Pure seam (#3355): stdin = `gh issue list --json number,labels`; prints numbers with no lane label.
    unlaned_numbers
    exit $?
    ;;
  --is-quota)
    # Pure seam: classify combined agent output (stdin) as quota/limit or not.
    if is_quota; then exit 0; else exit 1; fi
    ;;
  --resolve-session-pid)
    resolve_session_pid; echo
    exit 0
    ;;
  --checkout-occupied)
    # Pure seam mirroring presence.ts isCheckoutOccupied — the FR-14 golden-fixture
    # parity harness drives this against the TS engine. Prints occupied/dormant.
    if checkout_occupied "${2:?Usage: drain-inbox.sh --checkout-occupied <root>}"; then
      echo "occupied"; exit 0; else echo "dormant"; exit 1; fi
    ;;
  --sync-checkouts)
    # Seam: run ONE gated-ff pass over the shared checkouts without the whole loop,
    # so a test can assert dormant checkouts advance and live/dirty ones don't.
    sync_shared_checkouts
    exit 0
    ;;
  --refresh-run-dir)
    # Seam (#773): refresh the dedicated run dir and print the ref it synced to
    # (or "in-place" when self-refresh is off / fell back). Lets a test assert the
    # run dir tracks origin/main without driving the whole loop.
    ensure_fresh_run_dir
    if [[ "${MINSPEC_DRAIN_SELF_REFRESH:-1}" != "0" && -e "${DRAIN_RUN_DIR}/.git" ]]; then
      git -C "$DRAIN_RUN_DIR" rev-parse HEAD 2>/dev/null || echo "in-place"
    else
      echo "in-place"
    fi
    exit 0
    ;;
  --dry-run) DRY_RUN=true ;;
  --continuous) CONTINUOUS=true ;;
  --once) CONTINUOUS=false ;;
  --enable-auto)
    mkdir -p "$(dirname "$PREF_FILE")"
    echo "on" > "$PREF_FILE"
    echo "✅  Auto-drain ENABLED. Each session start will triage + dispatch pending work."
    echo "    Pref: $PREF_FILE (gitignored — only affects your machine). Disable: scripts/drain-inbox.sh --disable-auto"
    exit 0
    ;;
  --disable-auto)
    mkdir -p "$(dirname "$PREF_FILE")"
    echo "off" > "$PREF_FILE"
    echo "🛑  Auto-drain DISABLED. Drains run only when you invoke scripts/drain-inbox.sh."
    exit 0
    ;;
  --auto)
    # Hook entrypoint: honor the opt-in, stay silent otherwise (no opt-in = no nag here).
    if [[ "$(cat "$PREF_FILE" 2>/dev/null || echo off)" != "on" ]]; then
      exit 0
    fi
    # The session path drains continuously by default (#239) — the whole point is
    # to keep piggybacking new agent-ready work onto the live session.
    CONTINUOUS=true
    ;;
  "") ;;
  *) echo "Unknown arg: $1"; exit 1 ;;
esac
shift
done

# Global opt-out (#239): MINSPEC_DRAIN_CONTINUOUS=0 forces pure one-shot even on
# --auto/--continuous, for anyone who wants the old single-pass behaviour back.
[[ "${MINSPEC_DRAIN_CONTINUOUS:-1}" == "0" ]] && CONTINUOUS=false

# One token for the whole run. Every read below and inside run_cycle happens in a
# `$(...)` subshell, so without this each one mints its own App token and throws it
# away (#2003 review). Placed HERE, after argv dispatch, so the pure offline seams
# above still run with no network at all. Never fatal: no key means no change.
gh_bot_warm_read

# Count pending work across both stages.
#
# This is NOT a display path, and reading it as one is how it survived the first
# pass of this fix (#2003 review, blocking finding). `TOTAL` decides whether a
# one-shot invocation exits early — and a one-shot is the DEFAULT, so a failed query
# here collapsed to READY_COUNT=0, TOTAL=0, and a silent `exit 0` over a full
# backlog. The comment two paragraphs down already said so in words: "this count
# decides whether a one-shot run exits early, so undercounting here would make the
# drain report 'nothing to do' while specify work sat queued." It was right, and the
# `|| true` above it made exactly that happen.
#
# Same `_read_queue` as run_cycle uses, for the same reason the write vocabulary
# in lib/gh-bot.sh lives in one place: two copies half-knowing one predicate is how
# they drift, and this pair already drifted once.
INBOX_COUNT=0
_status_rc=0
_read_queue INBOX_ISSUES "inbox" || _status_rc=$?
READY_ISSUES=""
if (( _status_rc == 0 )); then
  # Both ready classes (#1169) — same OR-not-AND reason as run_cycle's Step 2.
  _read_queue _ready_a "agent-ready" || _status_rc=$?
  _ready_b=""
  (( _status_rc == 0 )) && { _read_queue _ready_b "agent-ready-specify" || _status_rc=$?; }
  READY_ISSUES="$(printf '%s\n%s\n' "$_ready_a" "$_ready_b" | sed '/^$/d' | sort -un)"
fi

if (( _status_rc != 0 )); then
  echo "[drain] HOLDING: could not read the work queue (gh exit ${_status_rc})." >&2
  echo "[drain]          This is NOT an empty queue. Exiting 1 rather than reporting" >&2
  echo "[drain]          'nothing to do' over work that may be waiting (#1855)." >&2
  echo "[drain]          See the gh error above for the cause." >&2
  exit 1
fi

[[ -n "$INBOX_ISSUES" ]] && INBOX_COUNT=$(echo "$INBOX_ISSUES" | wc -l | tr -d ' ')
READY_COUNT=0
[[ -n "$READY_ISSUES" ]] && READY_COUNT=$(echo "$READY_ISSUES" | wc -l | tr -d ' ')

TOTAL=$(( INBOX_COUNT + READY_COUNT ))

# Nothing to do right now. A one-shot (or any dry-run) exits quietly, unchanged.
# A CONTINUOUS run still starts its loop even on an empty inbox — new agent-ready
# work may arrive later in the session, which is exactly what #239 is for.
if [[ "$TOTAL" -eq 0 ]] && { ! $CONTINUOUS || $DRY_RUN; }; then
  exit 0
fi

if [[ "$TOTAL" -gt 0 ]]; then
  echo "📬  $INBOX_COUNT inbox + $READY_COUNT ready issue(s) pending (agent-ready + agent-ready-specify)"
fi

if $DRY_RUN; then
  echo "    (dry-run — run scripts/drain-inbox.sh to triage + dispatch)"
  exit 0
fi

# Freshness is no longer a fail-loud FOREGROUND gate (#773 supersedes the #481
# foreground guard): both the one-shot and continuous paths call run_cycle, which
# runs ensure_fresh_run_dir first and executes the pipeline from a run dir
# hard-synced to origin/main. A stale primary checkout no longer blocks a manual
# run — the drain self-heals instead of refusing. (dispatch-issue.sh keeps its own
# #481 guard for direct invocation.)

# Resolve the session anchor NOW, in the foreground, while $PPID still chains up to
# the Claude session (after the fork+disown below the loop is reparented and this
# ancestry is gone). Only needed for the continuous loop.
SESSION_PID=""
SESSION_PID_FALLBACK=0
if $CONTINUOUS; then
  resolve_session_anchor
  SESSION_PID="$SESSION_ANCHOR_PID"
  SESSION_PID_FALLBACK="$SESSION_ANCHOR_FALLBACK"
fi

# Only one drain process at a time. The lock holds the background driver's PID; if
# a previous driver died WITHOUT its EXIT trap firing (e.g. SIGKILL), the PID is
# dead and we reclaim the stale lock rather than blocking every future session.
if [[ -f "$LOCK" ]]; then
  LOCK_PID=$(cat "$LOCK" 2>/dev/null || echo "")
  if [[ -n "$LOCK_PID" ]] && kill -0 "$LOCK_PID" 2>/dev/null; then
    echo "⚠️   Drain already running (PID $LOCK_PID, log: $LOG) — skipping."
    exit 0
  fi
  echo "ℹ️   Reclaiming stale drain lock (holder PID ${LOCK_PID:-?} no longer running)."
  rm -f "$LOCK"
fi

(
  # $BASHPID, NOT $$: inside a subshell `$$` is still the PARENT script's PID
  # (POSIX keeps it constant across subshells), and the parent exits right after
  # `disown` below — so writing $$ would record a PID that is dead within
  # milliseconds, and the stale-lock reclaim above would then fire on EVERY later
  # session and spawn a second concurrent loop (double-dispatch / quota abuse).
  # $BASHPID is this subshell's own PID (== $DRAIN_PID), i.e. the long-lived loop
  # the reclaim's `kill -0` must actually probe. (ai-review #676: BLOCKING/HIGH.)
  # Atomic acquire (#2241): noclobber makes the create fail if another loop won the
  # check-then-write window above, instead of overwriting its lock. The EXIT trap is
  # installed only AFTER acquiring, and releases only a lock that still names us.
  set -C
  if ! echo "$BASHPID" > "$LOCK" 2>/dev/null; then
    echo "[drain] lost the lock race — $LOCK is held by PID $(cat "$LOCK" 2>/dev/null || echo '?'); exiting without dispatching."
    exit 0
  fi
  set +C
  trap lock_release EXIT
  trap '_drain_on_signal SIGTERM 143' TERM

  if $CONTINUOUS; then
    run_loop
  else
    zai_key_note
    run_cycle || true
    echo "[drain] done."
  fi
) >>"$LOG" 2>&1 &

DRAIN_PID=$!
disown "$DRAIN_PID"
if $CONTINUOUS; then
  echo "🔁  Continuous drain in background (PID $DRAIN_PID, session $SESSION_PID$(session_anchor_note), every $((INTERVAL / 60))m; dies with the session; log: $LOG)"
else
  echo "🚀  Triage + drain in background (PID $DRAIN_PID, log: $LOG)"
fi
