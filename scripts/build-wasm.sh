#!/usr/bin/env bash
# Build the WASM bindings for both targets:
#   web/pkg       — ES modules for the browser demo (release)
#   crates/treapwriter-wasm/pkg-node — CommonJS for Node integration tests (dev, fast build)
set -euo pipefail
cd "$(dirname "$0")/.."

wasm-pack build crates/treapwriter-wasm --target web --release --out-dir ../../web/pkg
wasm-pack build crates/treapwriter-wasm --target nodejs --dev --out-dir pkg-node
echo "OK: web/pkg + crates/treapwriter-wasm/pkg-node"
