#!/usr/bin/env bash
set -euo pipefail
root=$(pwd)
git -c core.autocrlf=false clone --depth 1 --branch v0.10.0-ada.1 https://github.com/KurrynDev13/Basalt-Ada.git "$1"
cd "$1"
test "$(git rev-parse HEAD)" = 417b5c4bd3179564c54ebcb6ebc41cd97da26893
git apply "$root/scripts/ada/basalt.patch"
cp "$root/scripts/ada/ada_q5_tiles.hpp" src/kernels/cuda/
cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTING=OFF   -DBASALT_BUILD_BENCH=ON -DBASALT_MODELS=qwen4exp -DBASALT_PYTHON_ENV=OFF   -DBASALT_CUDA_RUNPATH=OFF -DCMAKE_CUDA_ARCHITECTURES=89
cmake --build build -j 2
python3 tools/package_release.py --tag v0.10.0-gleipnir-sm89 --platform linux-x64 --out "$root/dist-ada"
