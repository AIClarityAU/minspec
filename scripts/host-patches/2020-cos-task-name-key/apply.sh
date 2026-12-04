#!/usr/bin/env bash
# apply.sh - install the #2020 fix into the operator's chief-of-staff script.
#
# The fix: `cos.py task` stores one row per visible name (add/done/remove normalise the name,
# rows already stored are folded without dropping notes) and prints names in full.
#
# cos.py lives outside this repository, so the change is staged here for a host-side apply:
#
#     bash scripts/host-patches/2020-cos-task-name-key/apply.sh
#
# Steps, stopping at the first failure: run the test against the installed file (a pass means
# nothing to do); patch a COPY with --fuzz=0; test the copy; back up; install in place; add the
# test beside the other cos.py tests; re-test live and restore the backup if it fails.
# No network call. Override the target with COS_PY=/path/to/cos.py.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET="${COS_PY:-$HOME/.claude/scripts/cos.py}"
PATCH="$HERE/cos.py.patch"
TEST="$HERE/task-name-key.test.py"
# sha256 of the cos.py the patch was cut against (2026-12-02). Informational: a
# different file may still take the patch cleanly, and step 2 is what decides that.
BASE_SHA="4d5c2202a6c659bd7a64c672550a82c19e021599dbeaffdc907605eecddc2b60"

die() { echo "apply: $*" >&2; exit 1; }

command -v patch >/dev/null   || die "\`patch\` not found on PATH"
command -v python3 >/dev/null || die "\`python3\` not found on PATH"
[[ -f "$PATCH" && -f "$TEST" ]] || die "cos.py.patch / task-name-key.test.py missing beside this script"
[[ -f "$TARGET" ]] || die "no cos.py at $TARGET (set COS_PY=/path/to/cos.py)"
[[ -w "$TARGET" && -w "$(dirname "$TARGET")" ]] \
  || die "$TARGET is not writable - inside the agent container it is a read-only mount; run this on the HOST"

# 1. CONTROL: the defect must be present, or there is nothing to fix.
if COS_PY="$TARGET" python3 "$TEST" >/dev/null 2>&1; then
  echo "apply: $TARGET already passes task-name-key.test.py - already applied, nothing changed."
  exit 0
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp "$TARGET" "$TMP/cos.py"

have_sha="$(sha256sum "$TARGET" | cut -d' ' -f1)"
if [[ "$have_sha" != "$BASE_SHA" ]]; then
  echo "apply: note - $TARGET differs from the build this patch was cut against;"
  echo "       continuing only if every hunk still matches exactly."
fi

# 2. Patch the COPY. --fuzz=0: a hunk whose context changed is a refusal, not a guess.
if ! patch --fuzz=0 --no-backup-if-mismatch "$TMP/cos.py" < "$PATCH" > "$TMP/patch.log" 2>&1; then
  cat "$TMP/patch.log" >&2
  die "the patch does not apply cleanly - cos.py has changed around a patched hunk. Nothing was changed; the patch needs re-cutting against the current file."
fi

# 3. The patched copy must pass before it goes anywhere near the live file.
COS_PY="$TMP/cos.py" python3 "$TEST" \
  || die "the patched copy FAILS its own regression test. Nothing was changed."

# 4. Back up, then write in place (same inode, mode and owner as before).
BACKUP="$(dirname "$TARGET")/.cos.py.bak-2020-$(date +%s)"
cp -p "$TARGET" "$BACKUP"
cat "$TMP/cos.py" > "$TARGET"

# 5. The test lives with the other cos.py tests from here on.
TESTS_DIR="$(dirname "$TARGET")/tests"
mkdir -p "$TESTS_DIR"
cp "$TEST" "$TESTS_DIR/task-name-key.test.py"

# 6. Prove the LIVE file, not the copy.
if ! COS_PY="$TARGET" python3 "$TESTS_DIR/task-name-key.test.py"; then
  cat "$BACKUP" > "$TARGET"
  die "the installed file failed the regression test - restored from $BACKUP"
fi

echo "apply: installed. backup: $BACKUP"
echo "apply: sha256 $(sha256sum "$TARGET" | cut -d' ' -f1)"
