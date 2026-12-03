#!/usr/bin/env bash
# approve-issue.sh — the human's exit from a triage hold (#1084).
#
# Usage: scripts/approve-issue.sh <issue-number> [--reason "<why>"]
#
# ── Why this exists ──────────────────────────────────────────────────────────
# #983 closed a real hole: dispatch used to accept the `agent-ready` LABEL as if it
# were the verdict, so anyone who could click a label inherited the triage gate's
# authority without passing through it. The fix made dispatch demand a machine-readable
# verdict record with `hold: none`.
#
# That left `needs-review` a ONE-WAY DOOR. The only writer of such a record was the
# LLM triage gate, and re-running it re-derives the same hold — so a human who had
# read an issue and wanted to say "I've reviewed this, go" had no way to say it. A
# gate that refuses valid work is worse than the hole it closed.
#
# This script is the missing exit, and it goes THROUGH the gate rather than around
# it: it does not flip a label and it has no `--force`. It mints a second, distinct
# verdict record (`minspec-human-approval/1`) that names the approving human and is
# bound to the issue body's sha256, exactly as a triage verdict is. Edit the issue
# after approving and the approval goes stale on its own. An override that skipped
# the record would simply be #983 by another name.
#
# ── What it will and will not release (DR-072 §3 — policy, not a local choice) ─
#   hold: tier    ✅ "too big to auto-build". Human review is the designed remedy.
#   hold: human   ❌ human_only is a CONTENT class (marketing / positioning / copy /
#                    legal / decide). It says who may AUTHOR the work, not who may
#                    permit it — and no keystroke transfers authorship.
#   hold: info    ❌ triage asked for missing information; approval does not supply it.
#   hold: unknown ❌ the gate concluded nothing, so there is nothing to approve.
# A MIS-classified issue is cured by fixing the gate's INPUT — make the issue body
# unambiguous about its type and re-triage, which changes the bodyHash and is
# therefore a genuine re-verdict — never by overriding the classifier's output.
#
# The liftable set and every refusal message live in `dispatch-ready-check.sh
# --may-approve`, the same pure file the dispatcher reads records with, so this
# credentialed script holds NO policy of its own to drift out of step with the gate.
#
# ── Provenance, and its honest limit ─────────────────────────────────────────
# Three controls, and none of them is cryptography:
#   1. INTERACTIVE ONLY. Refuses without a TTY on stdin AND stdout, so an agent's
#      non-interactive shell cannot run it. Deliberately no `--yes` / `--force`.
#   2. TYPED CONFIRMATION of the issue number — not "y". Scripting that is not a
#      slip, it is deliberate spoofing.
#   3. IDENTITY FROM THE API, not a flag. `gh api user` names who is authenticated,
#      and a bot login is refused outright, so the autonomous pipeline (which writes
#      as `minspec-sdd[bot]`) can never mint the human keystroke it waits for.
#
# LIMIT, stated rather than papered over: in a container whose `gh` is authenticated
# as the maintainer, controls 1 and 2 are what separate "the human approved this" from
# "something running as the human approved this". They raise a one-command bypass to
# deliberate forgery — the same bar #983 settled for with `bodyHash` — and no further.
# Binding a record to its comment's AUTHOR (so the triage half is provably bot-written
# and this half provably is not) is the remaining hardening; it needs the App-token
# path and is tracked with #397.

set -euo pipefail

REPO="AIClarityAU/minspec"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
READY_CHECK="${SCRIPT_DIR}/dispatch-ready-check.sh"

RECORD_BEGIN="MINSPEC_VERDICT_BEGIN"
RECORD_END="MINSPEC_VERDICT_END"

ISSUE="${1:-}"
REASON=""
shift || true
while [[ $# -gt 0 ]]; do
  case "$1" in
    --reason) REASON="${2:-}"; shift 2 ;;
    *) echo "ERROR: unknown argument '$1'" >&2; exit 1 ;;
  esac
done

if ! [[ "$ISSUE" =~ ^[0-9]+$ ]]; then
  echo "usage: scripts/approve-issue.sh <issue-number> [--reason \"<why>\"]" >&2
  exit 1
fi

# ── Control 1: interactive only ───────────────────────────────────────────────
if [[ ! -t 0 || ! -t 1 ]]; then
  cat >&2 <<'EOF'
ERROR: approve-issue.sh requires an interactive terminal.

This command mints a record that says a HUMAN approved this issue for an agent to
build. Running it from a script or an agent shell would put a human's name on a
machine's decision, so there is deliberately no --yes and no --force.

Run it yourself from a terminal.
EOF
  exit 1
fi

# ── Fetch the issue: state, body and the verdict record are all gate INPUT ────
echo "Fetching #${ISSUE}…"
ISSUE_JSON="$(gh issue view "$ISSUE" --repo "$REPO" --json body,title,labels,state,comments)"
ISSUE_STATE="$(printf '%s' "$ISSUE_JSON" | jq -r '.state')"
ISSUE_TITLE="$(printf '%s' "$ISSUE_JSON" | jq -r '.title')"
# Composed EXACTLY as triage-inbox.sh composes it, so both sides hash identical bytes.
ISSUE_BODY="$(printf '%s' "$ISSUE_JSON" | jq -r '"# " + .title + "\n\n" + .body')"
CURRENT_LABELS="$(printf '%s' "$ISSUE_JSON" | jq -r '.labels[].name')"

if [[ "$ISSUE_STATE" != "OPEN" ]]; then
  echo "ERROR: #${ISSUE} is ${ISSUE_STATE}, not OPEN — nothing to approve." >&2
  exit 1
fi

# ── The approval must be OF something: read the triage verdict being lifted ───
# Approving an issue that was never triaged would let this script become a second
# admission lane that skips the gate entirely — precisely #983. So a fresh triage
# verdict is a PRECONDITION of approval, not an alternative to it.
# TRUSTED comments only — this repo is PUBLIC, so an unfiltered read would let any
# stranger's forged record become the verdict you believe you are approving.
# Selection is the gate's own, not a local copy: `--newest-record` picks by the
# record's OWN verdictAt rather than by position, so a stale record QUOTED inside a
# later trusted comment cannot masquerade as the current verdict. A hand-rolled
# "take the last one" here would have shown you a hold that is not the live one.
#
# The two steps are taken one at a time so that the filter's exit status is seen. It
# makes a read of GitHub, and when that read cannot be completed it prints nothing,
# exactly as it does when there is no trusted comment. Piped straight on, that fault
# would arrive below as "carries no triage verdict record", which is false. Any status
# but 0 is NO ANSWER (dispatch-ready-check.sh says which), and stops here.
TRUSTED_FILTER_STATUS=0
TRUSTED_BODIES="$(printf '%s' "$ISSUE_JSON" | "$READY_CHECK" --trusted-comment-bodies)" || TRUSTED_FILTER_STATUS=$?
if (( TRUSTED_FILTER_STATUS != 0 )); then
  echo "ERROR: which of #${ISSUE}'s comments are trusted could not be established (the comment filter left with status ${TRUSTED_FILTER_STATUS}; its own line above says why)." >&2
  echo "       That is a fault of the machine or the network, not a finding about the issue: its verdict record was not read." >&2
  echo "       Nothing was approved and nothing was written. Run this again." >&2
  exit 1
fi
RECORD="$(printf '%s\n' "$TRUSTED_BODIES" | "$READY_CHECK" --newest-record)"

if [[ -z "$RECORD" ]]; then
  echo "ERROR: #${ISSUE} carries no triage verdict record, so there is no hold to approve." >&2
  echo "       Triage it first:  scripts/triage-inbox.sh ${ISSUE}" >&2
  exit 1
fi

record_field() {
  printf '%s\n' "$RECORD" \
    | { grep -iE "^[[:space:]]*$1[[:space:]]*:" || true; } \
    | head -1 | sed -E "s/^[^:]*:[[:space:]]*//" | tr -d '\r' \
    | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//'
}

V_HOLD="$(record_field hold)"
V_HUMAN="$(record_field human_only)"
V_ROLE="$(record_field role)"
V_TIER="$(record_field tier)"
V_HASH="$(record_field bodyHash)"
V_AT="$(record_field verdictAt)"

# ── Freshness FIRST: a verdict about a different body says nothing about this one ─
NOW_HASH="sha256:$(printf '%s' "$ISSUE_BODY" | sha256sum | awk '{print $1}')"
if [[ -z "$V_HASH" || "$V_HASH" != "$NOW_HASH" ]]; then
  echo "ERROR: the triage verdict on #${ISSUE} is STALE — the issue body has changed since it was triaged." >&2
  echo "         verdict bodyHash: ${V_HASH:-<missing>}" >&2
  echo "         current  bodyHash: ${NOW_HASH}" >&2
  echo "       Approving a stale verdict would approve an issue that no longer exists." >&2
  echo "       Re-triage first:  scripts/triage-inbox.sh ${ISSUE}" >&2
  exit 1
fi

# ── The policy call, made by the gate's own pure predicate ───────────────────
MAY=""
if ! MAY="$("$READY_CHECK" --may-approve "$V_HOLD" "$V_HUMAN")"; then
  echo "REFUSED — #${ISSUE} is not approvable." >&2
  echo "  ${MAY}" >&2
  exit 1
fi

# ── Control 3: identity from the API, never from a flag ──────────────────────
APPROVER="$(gh api user -q .login 2>/dev/null || true)"  # swallow-ok: the next line rejects empty and exits, so an unidentifiable approver fails closed
if [[ -z "$APPROVER" ]]; then
  echo "ERROR: could not resolve the authenticated GitHub identity (\`gh api user\`) — refusing to mint an unattributed approval." >&2
  exit 1
fi
# Asks the gate rather than re-testing the rule here, so there is exactly one
# definition of "is this a bot" across the writer and the reader.
if "$READY_CHECK" --is-bot-identity "$APPROVER"; then
  echo "ERROR: \`gh\` is authenticated as '${APPROVER}', a bot identity." >&2
  echo "       The pipeline may not mint the human approval it exists to wait for (#1084)." >&2
  echo "       Unset GH_TOKEN (or use your own) and run this as yourself." >&2
  exit 1
fi

# ── #2644: surface a prior agent attempt BEFORE the typed confirmation ───────
# `agent-done` and `agent-escalated` are the dispatcher's own record of a run that
# already happened — a finished build or a crash a human was meant to look at. This
# approval is about to clear both (see the --remove-label block below), so a human
# must see that it is re-authorising a repeat, not just rubber-stamping a fresh issue.
PRIOR_ATTEMPT=""
if grep -qx "agent-done" <<<"$CURRENT_LABELS"; then
  PRIOR_ATTEMPT="agent-done"
fi
if grep -qx "agent-escalated" <<<"$CURRENT_LABELS"; then
  PRIOR_ATTEMPT="${PRIOR_ATTEMPT:+${PRIOR_ATTEMPT}, }agent-escalated"
fi

# ── Control 2: show the consequence, then require the number typed back ──────
cat <<EOF

  Issue    #${ISSUE} — ${ISSUE_TITLE}
  Held on  hold:${V_HOLD}  (role:${V_ROLE} · tier:${V_TIER} · triaged ${V_AT:-unknown})
  Approver ${APPROVER}
  Effect   an agent will build this and open a PR. That PR still needs your merge
           keystroke — approval moves the gate, it does not remove it.
EOF
if [[ -n "$PRIOR_ATTEMPT" ]]; then
  cat <<EOF
  Note     #${ISSUE} already carries ${PRIOR_ATTEMPT} from an earlier agent run. This
           approval CLEARS it along with the triage holds (#2644) — you are
           re-authorising a build after that run finished or was escalated, not
           erasing the history of it (the comment thread above still records it).
EOF
fi
cat <<EOF

EOF
read -r -p "  Type ${ISSUE} to approve, anything else to abort: " CONFIRM
if [[ "$CONFIRM" != "$ISSUE" ]]; then
  echo "Aborted — nothing was changed."
  exit 1
fi

# ── Mint the record. FAIL CLOSED: no record ⇒ no label, exactly as triage does ─
if ! APPROVAL="$(printf '%s' "$ISSUE_BODY" | "$READY_CHECK" --render-approval \
                   "$APPROVER" "${V_ROLE:-dev}" "${V_TIER:-unknown}" "$V_HOLD")"; then
  echo "ERROR: could not render the approval record — no label applied (an unverdicted \`agent-ready\` is the #983 hole)." >&2
  exit 1
fi

[[ -n "$REASON" ]] || REASON="(no reason given)"

# #2644: say it in the record, not just at the terminal prompt — the comment is what
# the issue (and the next reader of it) carries forward, the terminal prompt is not.
PRIOR_NOTE=""
if [[ -n "$PRIOR_ATTEMPT" ]]; then
  PRIOR_NOTE=" This also clears \`${PRIOR_ATTEMPT}\`: that recorded an earlier agent run which already finished or was escalated, and this approval re-authorises a build rather than erasing that history — the comment thread above still shows it."
fi

# RECORD FIRST, labels second — so `agent-ready` never exists, even momentarily,
# without the approval that authorises it.
gh issue comment "$ISSUE" --repo "$REPO" --body "$(printf \
  '## ✅ Approved for dispatch by a human\n\n**%s** reviewed this issue and lifted the `hold:%s` triage hold.\n\n> %s\n\n%s\n\nThis is a human approval recorded THROUGH the dispatch gate, not a label flipped around it (#1084): the block above is the machine-readable record `dispatch-ready-check.sh` requires, and it is keyed to the issue body as approved — **edit the issue and this approval goes stale**, exactly like a triage verdict. `hold:human`, `hold:info` and `hold:unknown` are never liftable this way (DR-072 §3).%s\n\nThe resulting PR still requires a human merge keystroke.' \
  "$APPROVER" "$V_HOLD" "$REASON" "$APPROVAL" "$PRIOR_NOTE")" >/dev/null

gh issue edit "$ISSUE" --repo "$REPO" --add-label "agent-ready" >/dev/null

# Clear the labels this approval supersedes. Load-bearing: these are COUNTERMANDING
# labels at dispatch (dispatch-ready-check.sh's `countermanded` arm), so leaving any
# of them in place would let a valid approval be vetoed forever — silently, since a
# countermanded `agent-ready` refuses with no label and no comment (#2644). Best-effort
# but LOUD, never silent (DR-066) — and a failure here HOLDS the issue, it never
# releases it.
#
# `agent-done` and `agent-escalated` are included as of #2644: both are written by the
# dispatcher about a PRIOR run, and escalation means "a human must look" — this script
# running IS that human having looked, so clearing them here is the human's call, not
# a bypass of it. The terminal prompt and the approval comment above both say so when
# either was present, so the clear is never silent about what it is clearing.
#
# `agent-quarantined` is the one deliberate exception, left out on purpose: it is a
# security quarantine from the egress guard, and only a human retires it explicitly,
# never as a side effect of approving unrelated work.
#
# This set is held aligned with the gate's `countermanded` arm
# (`dispatch-ready-check.sh`'s `for gate in ...` list) by
# `approve-issue-countermanding-labels.test.ts`, which extracts both lists from source
# and fails if they diverge by anything other than the named exception above — a
# comment claiming alignment is not a check (#2644).
CLEAR_LABELS="needs-review,needs-info,needs-human-review,inbox,agent-done,agent-escalated,agent-crashed"
if ! gh issue edit "$ISSUE" --repo "$REPO" \
     --remove-label "$CLEAR_LABELS" >/dev/null 2>&1; then
  # `gh` fails the whole request if ANY named label is absent from the repo, which
  # would leave every one of them in place. Retry singly so one unknown name cannot
  # veto the rest.
  failed=""
  for one in needs-review needs-info needs-human-review inbox agent-done agent-escalated agent-crashed; do
    gh issue edit "$ISSUE" --repo "$REPO" --remove-label "$one" >/dev/null 2>&1 || failed+="${one} "
  done
  if [[ -n "$failed" ]]; then
    echo "WARNING: could not clear label(s) on #${ISSUE}: ${failed}— if a human-gate label lingers it will keep countermanding this approval at dispatch; clear it by hand." >&2
  fi
fi

# `awaiting-spec-signoff` is not in the set above because it countermands nothing. It is
# cleared because this approval starts a build, and that state ends here (#3351 review).
# Only when carried: a repo with no specify run yet has no such label to name.
if grep -qx "awaiting-spec-signoff" <<<"$CURRENT_LABELS" \
   && ! gh issue edit "$ISSUE" --repo "$REPO" --remove-label "awaiting-spec-signoff" >/dev/null 2>&1; then
  echo "WARNING: could not clear awaiting-spec-signoff on #${ISSUE}; clear it by hand. The build's own completion also removes it." >&2
fi

# #4169: the dispatcher leaves a local `minspec-held` marker in a held issue's worktree
# as a second witness. This approval IS the human release of that hold, so clear it —
# else the next dispatch refuses [held] and re-holds. Not for a security quarantine:
# `agent-quarantined` is retired only explicitly (see CLEAR_LABELS above). The label
# alone cannot decide that, because its write may be the one that failed, so
# --keep-quarantine reads the marker itself. Failure is loud, never swallowed.
STILL_HELD=""
if ! grep -qx "agent-quarantined" <<<"$CURRENT_LABELS"; then
  if ! CLEARED="$("$READY_CHECK" --clear-held "$ISSUE" --keep-quarantine)"; then
    echo "WARNING: could not clear the minspec-held marker for #${ISSUE}; delete it by hand or dispatch will keep refusing [held]." >&2
  fi
  [[ -z "$CLEARED" ]] || printf '%s\n' "$CLEARED"
  STILL_HELD="$(grep '^kept ' <<<"$CLEARED" || true)"  # swallow-ok: no match only means nothing was kept
fi

if [[ -n "$STILL_HELD" ]]; then
  echo "WARNING: approval recorded for #${ISSUE}, but it is NOT dispatchable: an egress-guard quarantine marker remains. Inspect that worktree, then delete the marker by hand to retire the quarantine:" >&2
  printf '%s\n' "$STILL_HELD" >&2
else
  echo "Approved #${ISSUE} as ${APPROVER} (lifted hold:${V_HOLD}). It is now dispatchable."
fi
