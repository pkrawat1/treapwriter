#!/usr/bin/env bash
# Runs the DOM view's browser tests in headless Chrome against both
# backends. Needs web/pkg (./scripts/build-wasm.sh) and Python Playwright.
# Usage: [TPW_JOBS=4] [TPW_BROWSER=firefox] web/e2e/run.sh [test_file.py ...]
# TPW_BROWSER=firefox runs them in the installed Firefox (see firefox.py), on a
# temporary profile. TPW_FIREFOX names another binary.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
web="$(dirname "$here")"

if [ "${TPW_BROWSER:-}" = firefox ]; then
  firefox="${TPW_FIREFOX:-/Applications/Firefox.app/Contents/MacOS/firefox}"
  if [ ! -x "$firefox" ]; then
    echo "SKIPPED: no Firefox at $firefox (set TPW_FIREFOX to its binary)"
    exit 0
  fi
fi

logs="$(mktemp -d)"
python3 "$here/serve.py" 8750-8799 "$web" "$logs/port" &
server=$!
trap 'kill $server 2>/dev/null || true; rm -rf "$logs"' EXIT
for _ in $(seq 100); do
  [ -s "$logs/port" ] && break
  kill -0 $server 2>/dev/null || exit 1
  sleep 0.1
done
port="$(cat "$logs/port")"

export TPW_BASE="http://127.0.0.1:$port"
cd "$here"
files=("$@")
[ ${#files[@]} -gt 0 ] || files=(test_*.py)

# These hold timings to a budget, so nothing else may run beside them.
timed=" test_bigdoc.py test_perf.py "
together=() alone=()
for f in "${files[@]}"; do
  case "$timed" in *" $(basename "$f") "*) alone+=("$f") ;; *) together+=("$f") ;; esac
done

# Each file's output is held back and printed whole, so files never mix.
one='log="$0/$(basename "$1").log"; status=0
{ echo "== $1"; python3 "$1"; } >"$log" 2>&1 || status=1
cat "$log"; exit $status'
status=0
if [ ${#together[@]} -gt 0 ]; then
  printf '%s\0' "${together[@]}" | xargs -0 -n 1 -P "${TPW_JOBS:-4}" bash -c "$one" "$logs" || status=1
fi
if [ ${#alone[@]} -gt 0 ]; then
  for f in "${alone[@]}"; do bash -c "$one" "$logs" "$f" || status=1; done
fi
exit $status
