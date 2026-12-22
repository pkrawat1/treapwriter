#!/usr/bin/env bash
# Runs the DOM view's browser tests in headless Chrome against both
# backends. Needs web/pkg (./scripts/build-wasm.sh) and Python Playwright.
# Usage: [WG_JOBS=4] web/e2e/run.sh [test_file.py ...]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
web="$(dirname "$here")"

port=""
for p in $(seq 8750 8799); do
  if ! lsof -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; then port=$p; break; fi
done
[ -n "$port" ] || { echo "no free port in 8750-8799" >&2; exit 1; }

python3 "$here/serve.py" "$port" "$web" &
server=$!
logs="$(mktemp -d)"
trap 'kill $server 2>/dev/null || true; rm -rf "$logs"' EXIT
for _ in $(seq 50); do
  curl -sf "http://127.0.0.1:$port/dom.html" >/dev/null && break
  sleep 0.1
done

export WG_BASE="http://127.0.0.1:$port"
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
  printf '%s\0' "${together[@]}" | xargs -0 -n 1 -P "${WG_JOBS:-4}" bash -c "$one" "$logs" || status=1
fi
if [ ${#alone[@]} -gt 0 ]; then
  for f in "${alone[@]}"; do bash -c "$one" "$logs" "$f" || status=1; done
fi
exit $status
