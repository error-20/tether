#!/bin/bash
# Generate the Tether security policy with secpolgenerate:
#   1. build + boot a SECPOL=open image (every process typed, nothing enforced)
#   2. exercise the whole system (end-to-end suite)
#   3. fetch /dev/secpolgenerate/{policy,errors,unused} into build/secpol/
# Review the result, then put the final policy in target/secpol/tether.pol and
# build with SECPOL=secure (see tests/secpol_verify.sh).
# SPDX-License-Identifier: Apache-2.0
cd "$(dirname "$0")/.."
source ~/qnx800/qnxsdp-env.sh > /dev/null
Q=./target/qnx-ssh.sh
./target/stop-qemu.sh
SECPOL=open ./target/build-image.sh 2>&1 | grep -E 'rror|warning|secpol|image built'
HEADLESS=1 ./target/run-qemu.sh
for i in $(seq 1 40); do $Q 'test -e /dev/name/local/tether/envelope' 2>/dev/null && break; sleep 2; done
sleep 3
echo "== security types"
$Q 'pidin -f an_' | grep -E 'tether|slm|sshd'
if [ "${SKIP_EXERCISE:-0}" != 1 ]; then
  # Physical-car path: QNX tether-vehicle -> ESP32 simulator on the WSL host
  node ../tools/esp32-sim.js --port 4210 --key ../pki/esp32.key --csv build/esp32-sim.csv > build/esp32-sim.log 2>&1 &
  SIM=$!
  $Q 'echo 10.0.2.2:4210 > /data/tether/esp32.conf; slay tether-vehicle'
  sleep 3
  ./tests/integration_qnx.sh 2>&1 | grep -E 'PASS|FAIL|exit|REFUSED|passed'
  $Q 'echo "# disabled" > /data/tether/esp32.conf'
  kill $SIM 2>/dev/null
  echo "== ESP32 simulator saw: $(wc -l < build/esp32-sim.csv) samples"; tail -3 build/esp32-sim.log
fi
mkdir -p build/secpol
for f in policy errors unused; do
  $Q "cat /dev/secpolgenerate/$f" > build/secpol/$f.txt 2>/dev/null
done
wc -l build/secpol/*.txt
