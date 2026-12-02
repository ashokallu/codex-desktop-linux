#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "${script_dir}/../.." && pwd)"

usage() {
  cat <<'USAGE'
Usage:
  scripts/harness/prepare-worktree-readiness.sh <worktree-path>

Validates one existing codex-desktop linked worktree for a harness-owned task.
The worktree must be registered under this repository's tmp/worktrees directory,
share this repository's common Git directory, have a checked-out commit, and be
clean. This helper does not install dependencies, alter Git configuration, or
create, remove, reset, commit, or publish Git state.
USAGE
}

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

real_path() {
  realpath -e -- "$1" 2>/dev/null || die "path does not exist: $1"
}

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  usage
  exit 0
fi
[[ "$#" -eq 1 ]] || {
  usage >&2
  exit 2
}

command -v git >/dev/null 2>&1 || die "git is required"
command -v realpath >/dev/null 2>&1 || die "realpath is required"

worktree="$(real_path "$1")"
allowed_prefix="$(real_path "$repo_root/tmp")/worktrees/"
[[ "$worktree/" == "$allowed_prefix"* ]] ||
  die "refusing path outside $allowed_prefix: $worktree"

git_top="$(git -C "$worktree" rev-parse --show-toplevel 2>/dev/null || true)"
[[ -n "$git_top" ]] || die "target is not a Git worktree: $worktree"
git_top="$(real_path "$git_top")"
[[ "$git_top" == "$worktree" ]] ||
  die "target is not the exact worktree root: $worktree"

source_common="$(git -C "$repo_root" rev-parse --path-format=absolute --git-common-dir)"
target_common="$(git -C "$worktree" rev-parse --path-format=absolute --git-common-dir)"
source_common="$(real_path "$source_common")"
target_common="$(real_path "$target_common")"
[[ "$source_common" == "$target_common" ]] ||
  die "target does not share this repository's Git common directory"

git -C "$worktree" rev-parse --verify 'HEAD^{commit}' >/dev/null ||
  die "worktree has no checked-out commit"
status="$(git -C "$worktree" status --short --untracked-files=all)"
[[ -z "$status" ]] || {
  printf '%s\n' "$status" >&2
  die "worktree must be clean before harness dispatch"
}

printf 'worktree ready: %s\n' "$worktree"
printf 'HEAD: %s\n' "$(git -C "$worktree" rev-parse HEAD)"
