#!/bin/bash
# Engine only. Never invoke the binary or load weights during installation.
set -euo pipefail
umask 077
root=$GLEIPNIR_ROOT
[[ $root == /*/Basalt-Ada && $root != *$'\n'* && $root != *$'\r'* ]] || exit 2
case "$GLEIPNIR_ENGINE" in
  ampere)
    release=basalt-v0.11.0-ampere.2-linux-x64
    url=https://github.com/dunkman/Basalt-Ampere/releases/download/v0.11.0-ampere.2
    sha=478b5d7ea9297a4dfe5d0e8d5ae286961fc1cf497cfa50ff0f82103a18b8b525 ;;
  ada)
    if [[ ${GLEIPNIR_LINUX_ADA_SHA256:-} =~ ^[0-9a-f]{64}$ ]]; then
      release=basalt-v0.10.0-gleipnir-sm89-026-linux-x64
      url=https://github.com/cursedworld/Gleipnir/releases/download/v0.26.0
      sha=$GLEIPNIR_LINUX_ADA_SHA256
    else
      release=basalt-v0.10.0-gleipnir-sm89-linux-x64
      url=https://github.com/cursedworld/Gleipnir/releases/download/v0.25.2
      sha=56ae7d1365f2b60988452dcf4fd1777141b3e7535c69dc08f24e93ca8a89cbe7
    fi ;;
  *) exit 2 ;;
esac
for tool in curl tar sha256sum; do
  command -v "$tool" >/dev/null || { echo "Install $tool first" >&2; exit 1; }
done
mkdir -p -- "$root"
cd -- "$root"
stage=$(mktemp -d .basalt-install.XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
download() {
  curl -q -fLsS --proto '=https' --proto-redir '=https' --retry 3 --speed-time 90 --speed-limit 1024 -o "$stage/archive" "$1"
  echo "$2  $stage/archive" | sha256sum -c -
  tar --no-same-owner -xzf "$stage/archive" -C "$stage"
}
if [[ ! -f "$release/.gleipnir-installed" ]]; then
  [[ ! -e "$release" && ! -L "$release" ]] || { echo "Folder already exists: $release" >&2; exit 1; }
  echo "GET $release"
  download "$url/$release.tar.gz" "$sha"
  [[ -x "$stage/$release/bin/basalt" && -f "$stage/$release/uv.lock" ]] || exit 1
  touch "$stage/$release/.gleipnir-installed"
  mv -T -- "$stage/$release" "$release"
fi
uv=$(type -P uv || true)
if [[ -z "$uv" ]]; then
  echo "GET uv"
  download https://github.com/astral-sh/uv/releases/download/0.13.10/uv-x86_64-unknown-linux-gnu.tar.gz \
    bf65ac1a0af10f92c522d91ac096c7c0a39657647b155577e7836c2cbbb4526c
  uv="$root/$stage/uv-x86_64-unknown-linux-gnu/uv"
fi
echo 'Python / uv sync'
UV_PROJECT_ENVIRONMENT="$root/$release/.venv" "$uv" sync --directory "$release" --frozen --no-build --python 3.12 --quiet
[[ -x "$release/bin/basalt" && -x "$release/.venv/bin/python" ]] || { echo "Incomplete installation: $release" >&2; exit 1; }
echo "EXE=$root/$release/bin/basalt"
