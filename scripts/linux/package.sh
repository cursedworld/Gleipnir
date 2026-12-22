#!/usr/bin/env bash
set -euo pipefail
version=$(node -p "require('./package.json').version")
dir=src-tauri/target/release
root=$(mktemp -d)
lib=$root/usr/lib/gleipnir
mkdir -p "$lib" "$root/usr/bin" "$root/usr/share/applications" "$root/DEBIAN" dist-linux
install -m755 "$dir/gleipnir" "$root/usr/bin/"
install -Dm644 scripts/cluster/worker.mjs "$lib/cluster/worker.mjs"
cp -a "$dir/lsp" "$lib/"
cp -a src-tauri/target/cpu-package "$lib/cpu"
cp src-tauri/TREE-SITTER-NOTICES.txt "$lib/"
cp scripts/linux/prepare_q5.py src-tauri/src/basalt_draft.py src-tauri/src/basalt_packs.json "$lib/"
python3 -B "$lib/prepare_q5.py" --help
install -Dm644 src-tauri/icons/128x128.png "$root/usr/share/icons/hicolor/128x128/apps/gleipnir.png"
cat > "$root/usr/share/applications/gleipnir.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=Gleipnir
Exec=gleipnir
Icon=gleipnir
Categories=Development;
Terminal=false
EOF
cat > "$root/DEBIAN/control" <<EOF
Package: gleipnir
Version: $version
Section: devel
Priority: optional
Architecture: amd64
Maintainer: Gleipnir <cursedworld@users.noreply.github.com>
Depends: libxdo3, libwebkit2gtk-4.1-0, libgtk-3-0, libssl3, libgomp1, libstdc++6, bash, openssl, libayatana-appindicator3-1, librsvg2-2, nodejs (>= 18)
Description: Local coding agent with embedded llama.cpp CPU server
EOF
test -f "$lib/lsp/server/lib/cli.mjs"
test -f "$lib/cpu/libggml-cpu-haswell.so"
ldd "$root/usr/bin/gleipnir" > "$dir/app-deps"
LD_LIBRARY_PATH="$lib/cpu" ldd "$lib/cpu/llama-server" > "$dir/cpu-deps"
cat "$dir/"*-deps
if grep -q 'not found' "$dir/"*-deps; then exit 1; fi
dpkg-deb -Zxz --root-owner-group --build "$root" "dist-linux/gleipnir_${version}_amd64.deb"
tar -C "$root" -czf dist-linux/rootfs.tar.gz usr
sed -e "s/@version@/$version/" -e "s/@digest@/$(sha256sum dist-linux/rootfs.tar.gz | cut -d' ' -f1)/" scripts/linux/PKGBUILD.in > dist-linux/PKGBUILD
