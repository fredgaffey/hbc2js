#!/usr/bin/env bash
# Link the main checkout's gitignored inputs (node_modules, tools/hermesc, tools/hermes-vm,
# generated tables, ...) into a worktree, so its tests run without a rebuild.
#   tools/wt-link.sh [worktree-dir]   (default: the current worktree)
# Idempotent: existing files and links are left alone. The list comes from the main
# checkout's `git status --ignored` (not hardcoded). Never linked: dist/ (per-worktree build
# output), local/ (irreplaceable scratch: a worktree must not write into it), test results.
set -euo pipefail
dest="$(cd "${1:-.}" && git rev-parse --show-toplevel)"
common="$(git -C "$dest" rev-parse --path-format=absolute --git-common-dir)"
main="$(cd "$(dirname "$common")" && pwd)"
[ "$dest" = "$main" ] && { echo "wt-link: main checkout, nothing to link"; exit 0; }
skip='^(dist/|local/|ui/test-results/|.*\.DS_Store$)'
n=0
while IFS= read -r p; do
  p="${p%/}"
  [ -e "$main/$p" ] || continue
  mkdir -p "$dest/$(dirname "$p")"
  [ -e "$dest/$p" ] || [ -L "$dest/$p" ] || { ln -s "$main/$p" "$dest/$p"; n=$((n+1)); }
done < <(git -C "$main" status --ignored --short | sed -n 's/^!! //p' | grep -Ev "$skip" || true)
echo "wt-link: $n ignored inputs linked into $dest from $main"
