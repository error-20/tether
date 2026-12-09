#!/bin/bash
# Build and boot the SECPOL=secure image (target/secpol/tether.pol enforced by
# the kernel), prove the vehicle channel is closed to everyone but the envelope
# and the MRM executor, then run the full end-to-end suite on the secure system.
# SPDX-License-Identifier: Apache-2.0
cd "$(dirname "$0")/.."
source ~/qnx800/qnxsdp-env.sh > /dev/null
Q=./target/qnx-ssh.sh
rc=0
./target/stop-qemu.sh
echo "== compile check"
secpolcompile -o /tmp/tether-secpol.bin target/secpol/tether.pol && echo "secpolcompile: OK" || exit 1
SECPOL=secure ./target/build-image.sh 2>&1 | grep -E 'rror|warning|secpol|image built'
HEADLESS=1 ./target/run-qemu.sh
for i in $(seq 1 45); do $Q 'test -e /dev/name/local/tether/envelope' 2>/dev/null && break; sleep 2; done
sleep 3
echo "== policy in force"
$Q 'ls -l /proc/boot/secpol.bin; pidin -f an_' | grep -E 'secpol.bin|tether'
echo "== root shell -> vehicle channel (must be refused by the kernel policy)"
$Q '/data/tether/bin/tether-ctl actuate 3.0' | tee /tmp/secpol-root.txt
grep -q "REFUSED by the security policy" /tmp/secpol-root.txt || { echo "FAIL: root reached the vehicle channel"; rc=1; }
echo "== root shell -> envelope (read-only diagnostics allowed)"
$Q '/data/tether/bin/tether-ctl status' || { echo "FAIL: status refused"; rc=1; }
echo "== end-to-end suite on the secure system"
./tests/integration_qnx.sh > /tmp/secpol-e2e.txt 2>&1 || rc=1
grep -E 'PASS|FAIL|exit|REFUSED|passed|chain' /tmp/secpol-e2e.txt
echo "secpol verify exit $rc"
exit $rc
