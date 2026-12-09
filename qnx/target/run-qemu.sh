#!/bin/bash
# Boot the Tether QNX image in QEMU/KVM with user-mode networking (no root,
# no bridge setup). The guest reaches the station on the WSL host at 10.0.2.2;
# the host reaches the guest sshd on localhost:2240 (SSH_PORT).
#
#   ./target/run-qemu.sh [vm-dir]           serial console on this terminal
#   HEADLESS=1 ./target/run-qemu.sh         background, console log in vm-dir/console.log
#
# SPDX-License-Identifier: Apache-2.0
VM="${1:-$HOME/tether-vm}"
cd "$VM" || exit 1
KVM="-enable-kvm -cpu host"
[ -w /dev/kvm ] || KVM="-cpu max"
ARGS=(-smp 4 $KVM -m 1G
      -kernel output/ifs.bin
      -drive file=output/disk-qemu.vmdk,if=ide,id=drv0
      -netdev user,id=net0,hostfwd=tcp:127.0.0.1:${SSH_PORT:-2240}-:22
      -device virtio-net-pci,netdev=net0
      -object rng-random,filename=/dev/urandom,id=rng0 -device virtio-rng-pci,rng=rng0
      -pidfile output/qemu.pid)
if [ -n "$HEADLESS" ]; then
  rm -f console.log
  qemu-system-x86_64 "${ARGS[@]}" -daemonize -display none -monitor none -serial file:console.log > qemu.out 2>&1 || { cat qemu.out; exit 1; }
  echo "QEMU started (pid $(cat output/qemu.pid)), console: $VM/console.log, ssh: ssh -p ${SSH_PORT:-2240} root@localhost"
else
  exec qemu-system-x86_64 "${ARGS[@]}" -nographic -serial mon:stdio
fi
