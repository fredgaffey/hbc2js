#!/usr/bin/env bash
# Create a ready-to-test worktree: tools/wt-new.sh <name> [base=main]
# -> ~/hbc2js/wt/<name> on a new branch <name>, with the gitignored inputs the tests
# need symlinked from the main checkout. The list is derived from the main checkout's
# `git status --ignored` (not hardcoded); build output and scratch state are skipped.
set -euo pipefail
self="$(cd "$(dirname "$0")" && pwd)"
name="${1:?usage: tools/wt-new.sh <name> [base]}"
base="${2:-main}"
common="$(git rev-parse --path-format=absolute --git-common-dir)"
main="$(cd "$(dirname "$common")" && pwd)"
root="${HBC2JS_WT_ROOT:-$HOME/hbc2js/wt}"
dest="$root/$name"
[ -e "$dest" ] && { echo "exists: $dest" >&2; exit 1; }
mkdir -p "$root"
git -C "$main" worktree add -b "$name" "$dest" "$base"
"$self/wt-link.sh" "$dest"
echo "worktree $dest on branch $name (base $base)"
(cd "$dest" && "$self/wt-check.sh") || true
