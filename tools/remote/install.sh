#!/usr/bin/env bash
# tools/remote/install.sh — deploy the hbc2js-ci job server to any compute node
# (docs/specs/24-compute-node.md §2) as a systemd --user service
# (auto-restart, survives reboot via linger). Generalised from a
# `the remote build node`-specific script: any Debian/Ubuntu box reachable over SSH works.
#
# Usage (from anywhere, on the Mac or the node itself): tools/remote/install.sh [host]
# Default host: the remote build node (ssh alias). Idempotent — safe to re-run to redeploy
# server.mjs after edits.
#
# Does NOT run against a real host as part of this repo's own test/CI —
# this script is only ever invoked by hand against a named node.
set -euo pipefail

HOST="${1:-${HBC2JS_REMOTE_HOST:-}}"
if [ -z "$HOST" ] && [ -f "$(dirname "${BASH_SOURCE[0]}")/../../local/remote-host" ]; then
  HOST="$(tr -d '[:space:]' < "$(dirname "${BASH_SOURCE[0]}")/../../local/remote-host")"
fi
if [ -z "$HOST" ]; then echo "no host: pass one, set HBC2JS_REMOTE_HOST, or write it to local/remote-host" >&2; exit 2; fi
# Overrides (all optional; defaults are the original ~/ layout). On a shared
# node where everything must live under one root (e.g. deb: /tmp/hbc2js/ci):
#   HBC2JS_REMOTE_BIN_DIR   where server.mjs + siblings are copied   (default ~/hbc2js-ci-bin)
#   HBC2JS_CI_DIR           job state: mirror, jobs, logs, nm-cache  (server default ~/hbc2js-ci)
#   HBC2JS_TOOLCHAIN_DIR    a tools/ dir holding hermesc/ + hermes-vm/ (server default ~/hbc2js-dev/tools)
#   HBC2JS_NODE_BIN         dir of a Node 22 bin/ (run the server with it; no fnm needed)
#   PLAYWRIGHT_BROWSERS_PATH where the Playwright browsers live (default ~/.cache/ms-playwright)
#   MAX_PARALLEL            concurrency (default nproc/2, min 1)
REMOTE_DIR="${HBC2JS_REMOTE_BIN_DIR:-~/hbc2js-ci-bin}"
UNIT_BIN_DIR="${HBC2JS_REMOTE_BIN_DIR:-%h/hbc2js-ci-bin}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ssh "$HOST" "mkdir -p $REMOTE_DIR ~/.config/systemd/user"
# server.mjs imports sibling pure modules (pick.mjs, install-check.mjs) by
# relative path -- all of tools/remote/*.mjs must ship together, or the
# service fails at startup with ERR_MODULE_NOT_FOUND (seen 2026-09-29: this
# line used to copy only server.mjs, so adding computeLoadScore/pick.mjs
# and later findBrokenInstalls/install-check.mjs broke every future deploy
# until this was noticed).
scp -q "$SCRIPT_DIR"/*.mjs "$HOST:$REMOTE_DIR/"

# MAX_PARALLEL = nproc / 2, min 1 (spec §2 — default 4 baked into
# server.mjs is sized for the remote build node's 32 cores; every other node needs its own
# value computed on the node itself). server.mjs reads this from the
# MAX_PARALLEL env var (tools/remote/server.mjs line ~28).
MAX_PARALLEL="${MAX_PARALLEL:-$(ssh "$HOST" 'n=$(nproc 2>/dev/null || echo 2); half=$((n/2)); if [ "$half" -lt 1 ]; then half=1; fi; echo "$half"')}"
echo "MAX_PARALLEL=$MAX_PARALLEL (nproc/2, min 1) on $HOST" >&2

if [ -n "${HBC2JS_NODE_BIN:-}" ]; then
  EXEC_LINE="$HBC2JS_NODE_BIN/node $UNIT_BIN_DIR/server.mjs"
else
  EXEC_LINE="/bin/bash -lc 'export PATH=\"\$HOME/.local/share/fnm:\$PATH\"; exec fnm exec --using 22 -- node $UNIT_BIN_DIR/server.mjs'"
fi

ssh "$HOST" "cat > ~/.config/systemd/user/hbc2js-ci.service" <<UNIT
[Unit]
Description=hbc2js compute-node job server

[Service]
Type=simple
Environment=PATH=%h/.local/share/fnm:%h/.local/bin:/usr/local/bin:/usr/bin:/bin
Environment=MAX_PARALLEL=$MAX_PARALLEL
${HBC2JS_CI_DIR:+Environment=HBC2JS_CI_DIR=$HBC2JS_CI_DIR}
${HBC2JS_TOOLCHAIN_DIR:+Environment=HBC2JS_TOOLCHAIN_DIR=$HBC2JS_TOOLCHAIN_DIR}
${PLAYWRIGHT_BROWSERS_PATH:+Environment=PLAYWRIGHT_BROWSERS_PATH=$PLAYWRIGHT_BROWSERS_PATH}
${HBC2JS_NODE_BIN:+Environment=PATH=$HBC2JS_NODE_BIN:%h/.local/bin:/usr/local/bin:/usr/bin:/bin}
ExecStart=$EXEC_LINE
Restart=always
RestartSec=5
WorkingDirectory=$UNIT_BIN_DIR

[Install]
WantedBy=default.target
UNIT

ssh "$HOST" '
  loginctl enable-linger "$USER" 2>/dev/null || true
  systemctl --user daemon-reload
  systemctl --user enable hbc2js-ci.service
  systemctl --user restart hbc2js-ci.service
  sleep 1
  systemctl --user --no-pager status hbc2js-ci.service | head -6
'

# Note-only toolchain check (spec §2 "Toolchain" row): warn, never fail —
# jobs on a node missing these just skip oracle-dependent tests
# (docs/TOOLCHAIN.md), they do not error.
TC="${HBC2JS_TOOLCHAIN_DIR:-~/hbc2js-dev/tools}"
if ssh "$HOST" "test -e $TC/hermesc && test -e $TC/hermes-vm" 2>/dev/null; then
  echo "Toolchain present: $TC/{hermesc,hermes-vm} found on $HOST" >&2
else
  echo "WARNING: $TC/{hermesc,hermes-vm} missing on $HOST — oracle-dependent tests will skip on this node until it's fetched (see docs/TOOLCHAIN.md)." >&2
fi

echo "Installed. Try: curl http://$HOST:8787/jobs"
