#!/bin/bash
# Stop the Tether QEMU VM started by run-qemu.sh. A pid is only signalled after
# checking that it really is a qemu-system process carrying Tether's unique ssh
# forwarding rule; other QEMU VMs and unrelated processes are never touched.
# SPDX-License-Identifier: Apache-2.0
VM="${1:-$HOME/tether-vm}"
PORT="${SSH_PORT:-2240}"
RULE="hostfwd=tcp:127.0.0.1:${PORT}-:22"
is_ours() {   # pid -> 0 if it is our QEMU
  local cl
  cl=$(tr '\0' ' ' < "/proc/$1/cmdline" 2>/dev/null) || return 1
  case "$cl" in qemu-system-*"$RULE"*) return 0 ;; esac
  return 1
}
ours() { for p in $(pgrep -x qemu-system-x86 2>/dev/null; pgrep -f '^qemu-system-x86_64' 2>/dev/null); do is_ours "$p" && echo "$p"; done | sort -u; }
stopped=0
for pf in "$VM/qemu.pid" "$VM/output/qemu.pid"; do
  if [ -f "$pf" ]; then p=$(cat "$pf"); is_ours "$p" && kill "$p" 2>/dev/null && stopped=1; rm -f "$pf"; fi
done
for p in $(ours); do kill "$p" 2>/dev/null && stopped=1; done
for i in 1 2 3 4 5 6 7 8 9 10; do [ -z "$(ours)" ] && break; sleep 0.5; done
for p in $(ours); do kill -9 "$p" 2>/dev/null && stopped=1; done   # still there after 5 s
[ $stopped = 1 ] && echo "stopped" || echo "not running"
