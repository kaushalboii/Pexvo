#!/usr/bin/env bash
# Builds and runs the single unified Pexvo binary (Rust + Blood 0.0.28 + embedded UI).
set -euo pipefail
export PATH="$HOME/.blood/bin:$PATH"
cd "$(dirname "$0")"
exec cargo run --release
