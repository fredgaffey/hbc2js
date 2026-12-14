#!/usr/bin/env bash
# Build the hbc2js-vm image for one architecture, or resolve base-image digests.
#   tools/docker/build-vm-image.sh --pin                 resolve @sha256:<pin> placeholders (needs network)
#   tools/docker/build-vm-image.sh [--arch arm64|amd64] [--tag hbc2js-vm:local]
# Refuses to build while the Dockerfile still contains an unresolved `<pin>`.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
df="${VM_DOCKERFILE:-$here/hbc2js-vm.Dockerfile}"
mode=build; arch=""; tag="hbc2js-vm:local"
while [ $# -gt 0 ]; do
  case "$1" in
    --pin) mode=pin ;;
    --arch) arch="${2:?--arch needs a value}"; shift ;;
    --tag) tag="${2:?--tag needs a value}"; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

if [ "$mode" = pin ]; then
  tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT
  : > "$tmp"
  while IFS= read -r line; do
    if [[ "$line" =~ ^FROM[[:space:]]+([^@[:space:]]+)@sha256:([<]pin[>]|[0-9a-f]{64}) ]]; then
      ref="${BASH_REMATCH[1]}"; old="${BASH_REMATCH[2]}"
      digest="$(docker buildx imagetools inspect "$ref" --format '{{.Manifest.Digest}}' </dev/null)"
      [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "could not resolve a digest for $ref (got: $digest)" >&2; exit 1; }
      line="${line/@sha256:${old}/@$digest}"
    fi
    printf '%s\n' "$line" >> "$tmp"
  done < "$df"
  cat "$tmp" > "$df"
  echo "pinned: $df"
  exit 0
fi

if grep -q '<pin>' "$df"; then
  echo "refusing to build: $df still contains an unresolved <pin>; run $0 --pin first" >&2
  exit 1
fi
if [ -z "$arch" ]; then
  case "$(uname -m)" in arm64|aarch64) arch=arm64 ;; *) arch=amd64 ;; esac
fi
exec docker build --platform "linux/$arch" -f "$df" -t "$tag" "$root"
