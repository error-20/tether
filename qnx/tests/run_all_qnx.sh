#!/bin/bash
# Rebuild the QNX image, boot it in QEMU, and run the end-to-end test.
#   ./tests/run_all_qnx.sh
# SPDX-License-Identifier: Apache-2.0
cd "$(dirname "$0")/.."
source ~/qnx800/qnxsdp-env.sh > /dev/null
echo "host load: $(cut -d' ' -f1-3 /proc/loadavg) on $(nproc) cores"
./target/stop-qemu.sh
./target/build-image.sh 2>&1 | grep -E 'error|warning|image built'
HEADLESS=1 ./target/run-qemu.sh
for i in $(seq 1 30); do
  ./target/qnx-ssh.sh 'test -e /dev/name/local/tether/envelope' 2>/dev/null && break
  sleep 2
done
sleep 3
./tests/integration_qnx.sh
rc=$?
echo "host load: $(cut -d' ' -f1-3 /proc/loadavg)"
exit $rc
