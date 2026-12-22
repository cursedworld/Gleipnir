#!/usr/bin/env bash
set -euo pipefail
arch=$1
out=$2
rev=12e4ac331a5de4b905a9f07a0af6de7aa7d61666
src=src-tauri/target/cpu-stage/llama-$rev
build=src-tauri/target/cpu-stage/build-$rev-$arch
options=()
host=$(uname -m)
if [[ "$arch" == riscv64 && "$host" == x86_64 && "${CROSS_RISCV:-}" == 1 ]]; then
  options+=(-DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=riscv64
    -DCMAKE_C_COMPILER=riscv64-linux-gnu-gcc -DCMAKE_CXX_COMPILER=riscv64-linux-gnu-g++
    -DCMAKE_FIND_ROOT_PATH=/usr/riscv64-linux-gnu -DCMAKE_FIND_ROOT_PATH_MODE_LIBRARY=ONLY
    -DCMAKE_FIND_ROOT_PATH_MODE_INCLUDE=ONLY -DCMAKE_FIND_ROOT_PATH_MODE_PACKAGE=ONLY)
  build=$build-cross
  host=riscv64
fi
case "$arch:$host" in
  arm64:aarch64) ;;
  riscv64:riscv64)
    # No optional vector, half or bit manipulation instructions required.
    for ext in RVV RV_ZFH RV_ZVFH RV_ZICBOP RV_ZIHINTPAUSE RV_ZBA; do
      options+=("-DGGML_$ext=OFF")
    done ;;
  *) echo "Expected a native $arch Linux host" >&2; exit 1 ;;
esac
if [[ ! -d "$src/.git" ]]; then git init "$src"; fi
if [[ -n "$(git -C "$src" status --porcelain)" ]]; then echo "Modified CPU sources" >&2; exit 1; fi
if [[ ! -f "$src/CMakeLists.txt" ]]; then
  git -C "$src" fetch --depth=1 https://github.com/ggml-org/llama.cpp.git "$rev"
  git -C "$src" checkout --detach "$rev"
fi
test "$(git -C "$src" rev-parse HEAD)" = "$rev"
cmake -S "$src" -B "$build" -DCMAKE_BUILD_TYPE=Release \
  -DGGML_NATIVE=OFF -DBUILD_SHARED_LIBS=OFF -DLLAMA_BUILD_TESTS=OFF \
  -DLLAMA_BUILD_EXAMPLES=OFF -DLLAMA_BUILD_SERVER=ON -DLLAMA_OPENSSL=OFF "${options[@]}"
cmake --build "$build" --target llama-server -j2
install -m755 "$build/bin/llama-server" "$out/"
python3 scripts/linux/check_arch.py "$arch" "$out/llama-server"
