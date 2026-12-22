#!/usr/bin/env bash
# Run from the root on the target Debian host with Node 22+, Rust and build dependencies.
set -euo pipefail
arch=$(dpkg --print-architecture)
case "$arch" in
  arm64|riscv64|amd64) ;;
  *) echo "Unsupported Debian target: $arch" >&2; exit 1 ;;
esac
python3 scripts/pack_cpu.py
npm ci
node --test scripts/cluster/verify.mjs
npm test -- --maxWorkers=2
npm run tauri -- build --no-bundle
bash scripts/linux/stage-lsp.sh src-tauri/target/release
cargo test --manifest-path src-tauri/Cargo.toml --locked --release --lib
bash scripts/linux/package.sh
