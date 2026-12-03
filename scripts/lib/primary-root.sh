# shellcheck shell=bash
# primary-root.sh (#4221) - which checkout is the repository's primary (main worktree).
# Sourced by drain-inbox.sh and drain-service/drain-service.sh. Defines only.

# The value a caller stores when git cannot say. Nothing can exist below /dev/null, so
# every `git -C` on it fails. Never empty: `git -C ""` runs in the current directory.
PRIMARY_ROOT_UNKNOWN="/dev/null/minspec-primary-unknown"

# resolve_primary_root <dir>: print the main worktree of the repository <dir> is in -
# the parent of the repository's common git dir, never the checkout <dir> happens to sit
# in, which is a linked worktree when a session starts the drain. The same definition of
# "first checkout" as launcher_worktree_git_dir (agent-worktree.sh).
# Returns 1 and prints nothing when the answer is unreadable: not a repository, a bare
# repository (it has no main worktree), or a git dir not named `.git` (separate git dir,
# submodule), whose parent says nothing about where the main worktree is.
resolve_primary_root() {
  local common
  common="$(git -C "${1:?resolve_primary_root needs a directory}" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 1
  [[ "$common" == /*/.git ]] || return 1
  [[ "$(git --git-dir="$common" rev-parse --is-bare-repository 2>/dev/null)" == "false" ]] || return 1
  printf '%s\n' "${common%/.git}"
}
