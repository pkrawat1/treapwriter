#!/usr/bin/env bash
# Build the WASM bindings for both targets:
#   web/pkg       — ES modules for the browser demo (release)
#   crates/wordgard-wasm/pkg-node — CommonJS for Node integration tests (dev, fast build)
set -euo pipefail
cd "$(dirname "$0")/.."

wasm-pack build crates/wordgard-wasm --target web --release --out-dir ../../web/pkg
wasm-pack build crates/wordgard-wasm --target nodejs --dev --out-dir pkg-node
echo "OK: web/pkg + crates/wordgard-wasm/pkg-node"
