#!/usr/bin/env bash
# Rebuilds Temper's module_compile exactly as admission's tool lock pins it (vendor/temper/crates/temper-admission/src/
# tool_lock.rs). The pin was made on Ubuntu 24.04 with gcc-13 13.3.0 driving the link; this box is Debian 13 with gcc-14,
# whose link gives different bytes. So we build inside an Ubuntu 24.04 (noble) chroot made by debootstrap at /opt/noble,
# with the same pinned Rust toolchain, then install the binary where admission looks (~/opt/solvers/module_compile).
# Nothing in vendor/temper is changed.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
chroot_dir=/opt/noble
for m in proc dev home/box workspace; do
  sudo mkdir -p "$chroot_dir/$m"
  mountpoint -q "$chroot_dir/$m" || sudo mount --bind "/$m" "$chroot_dir/$m"
done
sudo cp /etc/resolv.conf "$chroot_dir/etc/resolv.conf"
sudo chroot "$chroot_dir" bash -c 'grep -q universe /etc/apt/sources.list || sed -i "s/main$/main universe/" /etc/apt/sources.list; apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq build-essential >/dev/null'
sudo chroot "$chroot_dir" bash -c 'gcc --version | head -1; sha256sum "$(readlink -f /usr/bin/cc)"'
sudo chroot --userspec="$(id -u):$(id -g)" "$chroot_dir" env HOME=/home/box PATH=/home/box/.cargo/bin:/usr/bin:/bin \
  bash "$here/vendor/temper/tools/module-compile/pinned.sh" /workspace/castle-siege-temper/.build-noble/module-compile | tee /tmp/mc-noble.txt
said="$(cat /tmp/mc-noble.txt)"
install -m 755 "${said%% *}" "$HOME/opt/solvers/module_compile"
sha256sum "$HOME/opt/solvers/module_compile"
