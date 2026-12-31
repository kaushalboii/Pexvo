#!/usr/bin/env bash
# One-command launcher for Pexvo.
# Default (no args): unified single binary combining Rust + statically linked Blood 0.0.28 + embedded UI.
set -euo pipefail

MODE="${1:-hybrid}"
ROOT="$(cd "$(dirname "$0")" && pwd)"
export PATH="$HOME/.blood/bin:$PATH"

case "$MODE" in
  hybrid|pexvo|"")
    echo "Building & launching unified Pexvo (Rust + Blood 0.0.28 + embedded UI)..."
    cd "$ROOT"
    cargo run --release
    ;;
  blood)
    echo "Launching pure Blood 0.0.28 engine (branch: blood)..."
    git -C "$ROOT" checkout blood
    cd "$ROOT/backend-blood"
    PORT="${PORT:-8081}" WEB_DIR="$ROOT/web" CACHE_DIR="$ROOT/tmp" blood run --release
    ;;
  rust)
    echo "Launching pure Rust engine (branch: rust)..."
    git -C "$ROOT" checkout rust
    PORT="${PORT:-8080}" WEB_DIR="$ROOT/web" CACHE_DIR="$ROOT/tmp" \
      cargo run --release --manifest-path "$ROOT/backend-rust/Cargo.toml"
    ;;
  *)
    echo "Usage: ./start.sh [hybrid|blood|rust]"
    exit 1
    ;;
esac
