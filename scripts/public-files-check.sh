#!/usr/bin/env bash
# Every file in public/ is served at https://chessfax.com, except the files Workers Static Assets
# reads as configuration. A committed file whose name starts with "." or "_" is a mistake (an editor's
# temporary file, a system file) unless it is one of these. Add a name here only when the page needs it.
set -euo pipefail
cd "$(dirname "$0")/.."

allowed=(
  public/_headers # the page's response headers; Workers Static Assets never serves it
)

bad=0
while IFS= read -r file; do
  name=${file##*/}
  case "$name" in .* | _*) ;; *) continue ;; esac
  ok=0
  for a in "${allowed[@]}"; do [ "$file" = "$a" ] && ok=1; done
  if [ "$ok" = 0 ]; then
    echo "::error file=$file::$file is not an allowed hidden or configuration file in public/ (scripts/public-files-check.sh)"
    bad=1
  fi
done < <(git ls-files public)
[ "$bad" = 0 ] && echo "public/ holds no hidden or configuration file but: ${allowed[*]}"
exit "$bad"
