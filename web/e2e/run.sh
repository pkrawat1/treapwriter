#!/usr/bin/env bash
# Runs the DOM view's browser tests in headless Chrome against both
# backends. Needs web/pkg (./scripts/build-wasm.sh) and Python Playwright.
# Usage: web/e2e/run.sh [test_file.py ...]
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
trap 'kill $server 2>/dev/null || true' EXIT
for _ in $(seq 50); do
  curl -sf "http://127.0.0.1:$port/dom.html" >/dev/null && break
  sleep 0.1
done

export WG_BASE="http://127.0.0.1:$port"
cd "$here"
files=("$@")
[ ${#files[@]} -gt 0 ] || files=(test_*.py)
status=0
for f in "${files[@]}"; do
  echo "== $f"
  python3 "$f" || status=1
done
exit $status
