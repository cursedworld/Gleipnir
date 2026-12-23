#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  src-tauri/target/release|src-tauri/target/riscv64gc-unknown-linux-gnu/release) ;;
  *) echo "Unexpected LSP build directory" >&2; exit 1 ;;
esac
dir="$1/lsp"
rm -rf -- "$dir"
mkdir -p "$dir/server/lib" "$dir/typescript"
cp node_modules/typescript-language-server/lib/cli.mjs "$dir/server/lib/"
cp node_modules/typescript-language-server/package.json node_modules/typescript-language-server/LICENSE "$dir/server/"
cp -r node_modules/typescript/lib node_modules/typescript/package.json node_modules/typescript/*.txt "$dir/typescript/"
