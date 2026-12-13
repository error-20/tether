#!/bin/bash
# End-to-end test against Tether running on QNX 8.0 in QEMU (target/run-qemu.sh).
# The scripted station runs on the WSL host (10.0.2.2 from the guest). Faults are
# injected on the target over ssh: `slay -9 tether-video` / `slay -9 tether-envelope`;
# SLM restarts them. Also checks secpol-style actuation authorisation and the
# recorder's hash chain on the target.
# SPDX-License-Identifier: Apache-2.0
cd "$(dirname "$0")/.."
Q=./target/qnx-ssh.sh
# The scripted station is the TLS 1.3 server with <repo>/pki (docs/PROTOCOL.md 5.1); build-image.sh copied the matching
# ca.crt / vehicle.crt / vehicle.key into the image.
PKI="${TETHER_PKI:-../pki}"
[ -s "$PKI/station.crt" ] || { echo "FAIL: PKI $PKI missing: run scripts/gen-pki.sh and rebuild the image"; exit 1; }
rc=0
echo "== unit tests on QNX"
$Q /data/tether/bin/test_core | tail -1 || rc=1

echo "== unauthorised actuation (as an unprivileged uid) must be refused by the vehicle"
$Q '/data/tether/bin/tether-ctl -U 1102 actuate 3.0' | tee /tmp/tether-actuate.txt
grep -qE "uid 1102.*REFUSED" /tmp/tether-actuate.txt || { echo "FAIL: unauthorised actuation not refused"; rc=1; }
$Q '/data/tether/bin/tether-ctl actuate 3.0'   # root is not a safety identity either

python3 tests/station_harness.py --slm --pki "$PKI" \
  --kill-cmd "$Q 'slay -9 tether-video'" \
  --kill-env-cmd "$Q 'slay -9 tether-envelope'" || rc=1

echo "== SLM restarted the killed processes"
sleep 2
$Q 'pidin -f aNp | grep -E "tether-(video|envelope)"; grep -h "REJECTED" /data/tether/log/vehicle.out | tail -1' || rc=1
echo "== recorder hash chain on the target"
$Q '/data/tether/bin/tether-verify /data/tether/log/events.log' || rc=1
echo "integration (QNX) exit $rc"
exit $rc
