#!/bin/bash
# Stop the Tether QEMU VM started by run-qemu.sh.
# The pid file lives outside output/ (mkqnximage --build recreates output/), and
# as a fallback the VM is found by its unique ssh forwarding rule, which no other
# VM on this machine uses. Other QEMU VMs are never touched.
# SPDX-License-Identifier: Apache-2.0
VM="${1:-$HOME/tether-vm}"
PORT="${SSH_PORT:-2240}"
stopped=0
for pf in "$VM/qemu.pid" "$VM/output/qemu.pid"; do
  if [ -f "$pf" ] && kill "$(cat "$pf")" 2>/dev/null; then stopped=1; fi
  rm -f "$pf"
done
for pid in $(pgrep -f "hostfwd=tcp:127.0.0.1:${PORT}-:22"); do
  kill "$pid" 2>/dev/null && stopped=1
done
for i in 1 2 3 4 5 6 7 8 9 10; do
  pgrep -f "hostfwd=tcp:127.0.0.1:${PORT}-:22" > /dev/null || break
  sleep 0.5
done
# still there after 5 s: force it (only our VM matches this rule)
for pid in $(pgrep -f "hostfwd=tcp:127.0.0.1:${PORT}-:22"); do kill -9 "$pid" 2>/dev/null && stopped=1; done
[ $stopped = 1 ] && echo "stopped" || echo "not running"
