#!/usr/bin/env bash
set -euo pipefail
umask 022
version=$(node -p "require('./package.json').version")
dir=src-tauri/target/release
arch=$(dpkg --print-architecture)
if [[ "${CROSS_RISCV:-}" == 1 ]]; then
  arch=riscv64
  dir=src-tauri/target/riscv64gc-unknown-linux-gnu/release
fi
case "$arch" in
  amd64) cpu=cpu-package ;;
  arm64|riscv64) cpu=cpu-package-$arch ;;
  *) echo "Unsupported architecture: $arch" >&2; exit 1 ;;
esac
# The ARM64 and RISC-V CPU packages link llama.cpp statically.
(
  shopt -s nullglob
  python3 scripts/linux/check_arch.py "$arch" "$dir/gleipnir" "src-tauri/target/$cpu/llama-server" "src-tauri/target/$cpu"/*.so*
)
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
lib=$root/usr/lib/gleipnir
mkdir -p "$lib" "$root/usr/bin" "$root/usr/share/applications" "$root/DEBIAN" dist-linux
install -m755 "$dir/gleipnir" "$root/usr/bin/"
install -Dm644 LICENSE "$root/usr/share/licenses/gleipnir/LICENSE"
install -Dm644 REQUIREMENTS.md "$lib/cluster/REQUIREMENTS.md"
install -Dm644 scripts/cluster/worker.mjs "$lib/cluster/worker.mjs"
cp -a "$dir/lsp" "$lib/"
cp -a "src-tauri/target/$cpu" "$lib/cpu"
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
Architecture: $arch
Maintainer: Gleipnir <cursedworld@users.noreply.github.com>
Depends: libxdo3, libwebkit2gtk-4.1-0, libgtk-3-0, libssl3, libgomp1, numactl, libstdc++6, bash, openssl, libayatana-appindicator3-1, librsvg2-2, nodejs (>= 18)
Description: Local coding agent with embedded llama.cpp CPU server
EOF
test -f "$lib/lsp/server/lib/cli.mjs"
if [[ "$arch" == amd64 ]]; then test -f "$lib/cpu/libggml-cpu-haswell.so"; fi
if [[ "${CROSS_RISCV:-}" == 1 ]]; then
  # Resolve each imported SONAME in the Debian target image without executing target code.
  for file in "$root/usr/bin/gleipnir" "$lib/cpu/llama-server"; do
    riscv64-linux-gnu-readelf -d "$file" | awk -F'[][]' '/NEEDED/{print $2}' > "$dir/$(basename "$file")-deps"
    while read -r soname; do
      test -e "$RISCV_ROOT/usr/lib/riscv64-linux-gnu/$soname" || { echo "Missing $soname"; exit 1; }
    done < "$dir/$(basename "$file")-deps"
  done
else
  ldd "$root/usr/bin/gleipnir" > "$dir/app-deps"
  # Parse NUMA arguments without providing weights or starting a server.
  LD_LIBRARY_PATH="$lib/cpu" "$lib/cpu/llama-server" --load-mode none --help > /dev/null
  LD_LIBRARY_PATH="$lib/cpu" ldd "$lib/cpu/llama-server" > "$dir/cpu-deps"
  for plugin in "$lib/cpu"/libggml-cpu-*.so; do
    if [[ -f "$plugin" ]]; then
      LD_LIBRARY_PATH="$lib/cpu" ldd "$plugin" >> "$dir/cpu-deps"
    fi
  done
fi
cat "$dir/"*-deps
if grep -q 'not found' "$dir/"*-deps; then exit 1; fi
dpkg-deb -Zxz --root-owner-group --build "$root" "dist-linux/gleipnir_${version}_$arch.deb"
if [[ "$arch" != amd64 ]]; then exit 0; fi
tar --owner=0 --group=0 -C "$root" -czf dist-linux/rootfs.tar.gz usr
sed -e "s/@version@/$version/" -e "s/@digest@/$(sha256sum dist-linux/rootfs.tar.gz | cut -d' ' -f1)/" scripts/linux/PKGBUILD.in > dist-linux/PKGBUILD
