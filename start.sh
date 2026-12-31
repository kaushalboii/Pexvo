#!/usr/bin/env bash
# One-command launcher for your dedicated local Pexvo server (Rust or Blood).
# Usage:
#   ./start.sh rust    # Recommended: 7.1 GB/s Range 206, 5.8 MB RSS (http://127.0.0.1:8080)
#   ./start.sh blood   # Pure Blood 0.0.28 kqueue + sendfile engine (http://127.0.0.1:8081)
set -euo pipefail

ENGINE="${1:-rust}"
ROOT="$(cd "$(dirname "$0")" && pwd)"

case "$ENGINE" in
  rust)
    echo "Switching to rust branch and starting dedicated Pexvo Rust server..."
    git -C "$ROOT" checkout rust
    PORT="${PORT:-8080}" WEB_DIR="$ROOT/web" CACHE_DIR="$ROOT/tmp" \
      cargo run --release --manifest-path "$ROOT/backend-rust/Cargo.toml"
    ;;
  blood)
    export PATH="$HOME/.blood/bin:$PATH"
    echo "Switching to blood branch and starting dedicated Pexvo Blood server..."
    git -C "$ROOT" checkout blood
    cd "$ROOT/backend-blood"
    PORT="${PORT:-8081}" WEB_DIR="$ROOT/web" CACHE_DIR="$ROOT/tmp" \
      blood run --release
    ;;
  *)
    echo "Usage: ./start.sh [rust|blood]"
    exit 1
    ;;
esac
