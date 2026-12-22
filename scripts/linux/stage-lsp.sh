#!/usr/bin/env bash
set -euo pipefail
dir="$1/lsp"
rm -rf "$dir"
mkdir -p "$dir/server/lib" "$dir/typescript"
cp node_modules/typescript-language-server/lib/cli.mjs "$dir/server/lib/"
cp node_modules/typescript-language-server/package.json node_modules/typescript-language-server/LICENSE "$dir/server/"
cp -r node_modules/typescript/lib node_modules/typescript/package.json node_modules/typescript/*.txt "$dir/typescript/"
