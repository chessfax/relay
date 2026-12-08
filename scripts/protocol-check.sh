#!/usr/bin/env bash
# Fails if the committed protocol/ is not chessfax/protocol at the tag and commit in PROTOCOL_VERSION
# ("<tag> <commit>"), minus that repository's own .github/ and scripts/, or if public/chess.js, which
# the page serves, is not protocol/rules/chess.js (PV70). The tests and the referee read this copy.
#   scripts/protocol-check.sh            compare with chessfax/protocol on GitHub
#   scripts/protocol-check.sh <dir>      compare with a local clone of chessfax/protocol
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
read -r tag commit < PROTOCOL_VERSION
[ -n "${commit:-}" ] || { echo "protocol: PROTOCOL_VERSION must read \"<tag> <commit>\"" >&2; exit 1; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/want" "$work/have"
if [ $# -gt 0 ]; then
  tagged=$(git -C "$1" rev-parse "$tag^{commit}")
else
  tagged=$(git ls-remote https://github.com/chessfax/protocol.git "refs/tags/$tag^{}" | cut -f1)
  [ -n "$tagged" ] || tagged=$(git ls-remote https://github.com/chessfax/protocol.git "refs/tags/$tag" | cut -f1)
fi
[ "$tagged" = "$commit" ] || { echo "protocol: chessfax/protocol $tag is ${tagged:-missing}, not $commit (PROTOCOL_VERSION)" >&2; exit 1; }
if [ $# -gt 0 ]; then
  git -C "$1" archive "$commit" | tar -x -C "$work/want"
else
  curl -fsSL --retry 3 --max-time 60 "https://github.com/chessfax/protocol/archive/$commit.tar.gz" \
    | tar -xz -C "$work/want" --strip-components=1
fi
rm -rf "$work/want/.github" "$work/want/scripts"
git archive HEAD protocol | tar -x -C "$work/have"
if diff -r "$work/want" "$work/have/protocol" >/dev/null; then
  echo "protocol: protocol/ at HEAD is chessfax/protocol $tag ($commit)"
else
  echo "protocol: protocol/ at HEAD differs from chessfax/protocol $tag ($commit):" >&2
  diff -r "$work/want" "$work/have/protocol" >&2 || true
  exit 1
fi
if git show HEAD:public/chess.js | cmp -s - "$work/have/protocol/rules/chess.js"; then
  echo "protocol: public/chess.js is protocol/rules/chess.js"
else
  echo "protocol: public/chess.js is not protocol/rules/chess.js; copy it from there (PV70)" >&2
  exit 1
fi
