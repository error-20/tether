#!/bin/sh
# Host integration test: all Tether processes (POSIX emulation) + scripted station.
# Link and video run over TLS 1.3 with mutual certificates (docs/PROTOCOL.md 5.1): a throwaway PKI (and a rogue PKI)
# is generated for the run with scripts/gen-pki.sh <dir>. tether-link / tether-video are TLS clients (-A ca -C cert
# -K key -N name); the scripted station is the TLS server. Step 1 checks that the vehicle refuses stations it must not
# trust (certificate from a rogue CA, and a real-CA certificate with the wrong name); step 2 is the full scenario run.
# The recorder creates its own device key (keyed hash chain + authenticated head) in the log directory.
# SPDX-License-Identifier: Apache-2.0
set -u
cd "$(dirname "$0")/.."
B=build/host
LOG=/tmp/tether-it
PKI=$LOG/pki
ROGUE=$LOG/rogue-pki
mkdir -p $LOG
for p in vehicle envelope mrm latency recorder link video; do pkill -x tether-$p; done 2>/dev/null
rm -rf /tmp/tether-ipc $LOG/events.log $LOG/events.head $LOG/recorder.key $PKI $ROGUE
sh ../scripts/gen-pki.sh $PKI > /dev/null || exit 1
sh ../scripts/gen-pki.sh $ROGUE > /dev/null || exit 1
TLSARGS="-A $PKI/ca.crt -C $PKI/vehicle.crt -K $PKI/vehicle.key -N tether-station"
sleep 0.2
$B/tether-recorder -f $LOG/events.log -H $LOG/events.head -k $LOG/recorder.key > $LOG/recorder.log 2>&1 &
$B/tether-latency  > $LOG/latency.log 2>&1 &
$B/tether-vehicle  > $LOG/vehicle.log 2>&1 &
sleep 0.3
$B/tether-mrm -t 300 > $LOG/mrm.log 2>&1 &
$B/tether-envelope > $LOG/envelope.log 2>&1 &
sleep 0.3
$B/tether-link  $TLSARGS -s 127.0.0.1 -p 47100 > $LOG/link.log 2>&1 &
$B/tether-video $TLSARGS -s 127.0.0.1 -p 47101 > $LOG/video.log 2>&1 &

rc=0
echo "== rogue station 1: certificate from a different CA (the vehicle must never connect)"
python3 tests/fake_station.py --pki $PKI --rogue-pki $ROGUE --link-port 47100 --video-port 47101 --rogue-seconds 6 || rc=1
echo "== rogue station 2: real CA, wrong name (vehicle.crt presented as the station)"
python3 tests/fake_station.py --pki $PKI --rogue-pki $ROGUE --rogue-cert-name vehicle --link-port 47100 --video-port 47101 --rogue-seconds 6 || rc=1

echo "== genuine station: full scenario run"
python3 tests/fake_station.py --pki $PKI --link-port 47100 --video-port 47101 \
  --kill-cmd "pkill -9 -x tether-video; sleep 0.5; $B/tether-video $TLSARGS -s 127.0.0.1 -p 47101 >> $LOG/video.log 2>&1 &" \
  --kill-env-cmd "pkill -9 -x tether-envelope" || rc=1
# keyed chain + authenticated head: detects edits, truncation, an empty log and rehashing (docs/PROTOCOL.md 4.6)
$B/tether-verify -k $LOG/recorder.key -H $LOG/events.head $LOG/events.log || rc=1
if [ "$rc" != 0 ]; then
  for f in $LOG/*.log; do echo "===== $f"; tail -15 "$f"; done
  ls -la /tmp/tether-ipc 2>&1 | head
fi
for p in vehicle envelope mrm latency recorder link video; do pkill -x tether-$p; done 2>/dev/null
echo "integration exit $rc (logs in $LOG)"
exit $rc
