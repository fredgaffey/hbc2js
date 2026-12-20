#!/usr/bin/env bash
# Self-hosted stack safety check (needs docker; run by hand, not by the gate).
# usage: tools/docker/backend-check.sh <target-dir>   (holds backend.env + compose.override.yml)
set -euo pipefail
t="${1:?target dir}"; here="$(cd "$(dirname "$0")" && pwd)"
export TARGET_ENV="$t/backend.env" JOB_IN="${JOB_IN:-$(mktemp -d)}" JOB_OUT="${JOB_OUT:-$(mktemp -d)}"
dc=(docker compose --env-file "$t/backend.env" -f "$here/compose.selfhosted.yml")
[ -f "$t/compose.override.yml" ] && dc+=(-f "$t/compose.override.yml")
trap '"${dc[@]}" down -v >/dev/null 2>&1 || true' EXIT
"${dc[@]}" config >/dev/null
"${dc[@]}" up -d --wait
if "${dc[@]}" ps --format json | grep -q '"PublishedPort":[1-9]'; then echo "FAIL: published port" >&2; exit 1; fi
echo "ok: stack up, no published ports"
