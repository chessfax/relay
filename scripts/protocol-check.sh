#!/usr/bin/env bash
# Fails if protocol/ is not chessfax/protocol at the tag in PROTOCOL_VERSION (minus that repository's
# own .github/ and scripts/). The Relay's tests and the page's tests read the vectors from this copy.
#   scripts/protocol-check.sh            compare with the tag on GitHub
#   scripts/protocol-check.sh <dir>      compare with a local checkout of chessfax/protocol at the tag
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
tag=$(tr -d '[:space:]' < PROTOCOL_VERSION)
want=$(mktemp -d)
trap 'rm -rf "$want"' EXIT
if [ $# -gt 0 ]; then
  git -C "$1" archive "$tag" | tar -x -C "$want"
else
  curl -fsSL "https://github.com/chessfax/protocol/archive/refs/tags/$tag.tar.gz" | tar -xz -C "$want" --strip-components=1
fi
rm -rf "$want/.github" "$want/scripts"
if diff -r "$want" protocol >/dev/null; then
  echo "protocol: protocol/ is chessfax/protocol $tag"
else
  echo "protocol: protocol/ differs from chessfax/protocol $tag:" >&2
  diff -r "$want" protocol >&2 || true
  exit 1
fi
