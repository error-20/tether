#!/bin/bash
# Stop the Tether QEMU VM started by run-qemu.sh. SPDX-License-Identifier: Apache-2.0
VM="${1:-$HOME/tether-vm}"
[ -f "$VM/output/qemu.pid" ] && kill "$(cat "$VM/output/qemu.pid")" 2>/dev/null && echo "stopped" || echo "not running"
rm -f "$VM/output/qemu.pid"
