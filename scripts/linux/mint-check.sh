#!/usr/bin/env bash
# Disposable hosted runner only. Keep the ISO and squashfs read-only.
set -euo pipefail
base=$(mktemp -d)
cd "$base"
mkdir iso lower upper work root
sudo mount -o ro,loop "$OLDPWD/mint.iso" iso
sudo mount -o ro,loop iso/casper/filesystem.squashfs lower
sudo mount -t overlay overlay -o "lowerdir=$base/lower,upperdir=$base/upper,workdir=$base/work" root
sudo mount -t proc proc root/proc
sudo mount --bind /dev root/dev
sudo cp --remove-destination -L /etc/resolv.conf root/etc/resolv.conf
sudo cp "$OLDPWD"/packages/*.deb root/tmp/gleipnir.deb
sudo chroot root /bin/bash -eu <<'EOF'
cat /etc/linuxmint/info
export DEBIAN_FRONTEND=noninteractive
printf '#!/bin/sh\nexit 101\n' >/usr/sbin/policy-rc.d
chmod 755 /usr/sbin/policy-rc.d
# Only use the Ubuntu base for missing dependencies on the live system.
printf 'deb https://archive.ubuntu.com/ubuntu noble main universe\ndeb https://archive.ubuntu.com/ubuntu noble-updates main universe\n' >/tmp/base.list
opts=(-o Dir::Etc::sourcelist=/tmp/base.list -o Dir::Etc::sourceparts=-)
apt-get "${opts[@]}" update -qq
apt-get "${opts[@]}" install -y --no-install-recommends /tmp/gleipnir.deb
dpkg -i /tmp/gleipnir.deb
dpkg-query -W gleipnir
test -x /usr/bin/gleipnir
test -x /usr/lib/gleipnir/cpu/llama-server
ldd /usr/bin/gleipnir >/tmp/deps
LD_LIBRARY_PATH=/usr/lib/gleipnir/cpu ldd /usr/lib/gleipnir/cpu/llama-server >>/tmp/deps
if grep 'not found' /tmp/deps; then exit 1; fi
EOF
sudo umount root/dev root/proc root lower iso
