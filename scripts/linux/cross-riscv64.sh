#!/usr/bin/env bash
# Disposable amd64 Debian 13 builder. Use Debian's own RISC-V development packages.
set -euo pipefail
test "$(dpkg --print-architecture)" = amd64
dpkg --add-architecture riscv64
apt-get update -qq
apt-get install -y --no-install-recommends cmake g++-riscv64-linux-gnu pkg-config python3
export RISCV_ROOT="$PWD/src-tauri/target/riscv-sysroot"
mkdir -p "$RISCV_ROOT/archives/partial"
touch "$RISCV_ROOT/status"
apt-get -o APT::Architecture=riscv64 -o Dir::State::status="$RISCV_ROOT/status" \
  -o Dir::Cache::archives="$RISCV_ROOT/archives" --download-only --no-install-recommends -y install \
  libwebkit2gtk-4.1-dev:riscv64 libayatana-appindicator3-dev:riscv64 libxdo-dev:riscv64 \
  librsvg2-dev:riscv64 libssl-dev:riscv64 libgomp1:riscv64 libstdc++6:riscv64 libdbus-1-dev:riscv64
for deb in "$RISCV_ROOT"/archives/*_{riscv64,all}.deb; do
  if [[ -f "$deb" ]]; then dpkg-deb -x "$deb" "$RISCV_ROOT"; fi
done
lib="$RISCV_ROOT/usr/lib/riscv64-linux-gnu"
if [[ ! -e "$RISCV_ROOT/lib" ]]; then ln -s usr/lib "$RISCV_ROOT/lib"; fi
test -e "$lib/libc.so.6"
test -f "$lib/pkgconfig/webkit2gtk-4.1.pc"
export CROSS_RISCV=1
python3 scripts/pack_cpu.py --arch riscv64
rustup target add riscv64gc-unknown-linux-gnu
npm ci
npm run build
export PKG_CONFIG_SYSROOT_DIR_riscv64gc_unknown_linux_gnu="$RISCV_ROOT"
export PKG_CONFIG_LIBDIR_riscv64gc_unknown_linux_gnu="$lib/pkgconfig:$RISCV_ROOT/usr/share/pkgconfig"
export CC_riscv64gc_unknown_linux_gnu=riscv64-linux-gnu-gcc
export CXX_riscv64gc_unknown_linux_gnu=riscv64-linux-gnu-g++
export AR_riscv64gc_unknown_linux_gnu=riscv64-linux-gnu-ar
export CARGO_TARGET_RISCV64GC_UNKNOWN_LINUX_GNU_LINKER=riscv64-linux-gnu-gcc
export CARGO_TARGET_RISCV64GC_UNKNOWN_LINUX_GNU_RUSTFLAGS="-Lnative=$lib -Clink-arg=--sysroot=$RISCV_ROOT -Clink-arg=-Wl,-rpath-link,$lib"
cargo build --manifest-path src-tauri/Cargo.toml --locked --release --target riscv64gc-unknown-linux-gnu --features tauri/custom-protocol
bash scripts/linux/stage-lsp.sh src-tauri/target/riscv64gc-unknown-linux-gnu/release
bash scripts/linux/package.sh
dpkg-deb --info dist-linux/*_riscv64.deb
