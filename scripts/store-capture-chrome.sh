#!/usr/bin/env bash
set -euo pipefail
args=()
for arg in "$@"; do
  if [[ "$arg" == --headless* ]]; then continue; fi
  args+=("$arg")
done
exec "$REAL_CHROME" --lang="$CAPTURE_LANG" --window-position=0,0 --window-size=1280,800 --force-device-scale-factor=2 --disable-gpu --disable-sync --disable-search-engine-choice-screen "${args[@]}"
