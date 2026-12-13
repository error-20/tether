#!/bin/sh
# Host integration test: all Tether processes (POSIX emulation) + scripted station.
# Link and video run over TLS 1.3 with mutual certificates (docs/PROTOCOL.md 5.1): a throwaway PKI (and a rogue PKI)
# is generated for the run with scripts/gen-pki.sh <dir>. tether-link / tether-video are TLS clients (-A ca -C cert
# -K key -N name); the scripted station is the TLS server. Step 1 checks that the vehicle refuses stations it must not
# trust (certificate from a rogue CA, a real-CA certificate with the wrong name, a real-CA station certificate that is
# REVOKED in the CRL given with -R, and any station while the CRL has expired: fail closed), with a control showing the
# revoked certificate is accepted when no CRL is given; step 2 is the full scenario run (with -R, so the CRL check is
# exercised on every genuine handshake too).
# The recorder creates its own device key (keyed hash chain + authenticated head) in the log directory.
# SPDX-License-Identifier: Apache-2.0
set -u
cd "$(dirname "$0")/.."
B=build/host
LOG=/tmp/tether-it
PKI=$LOG/pki
ROGUE=$LOG/rogue-pki
REVPKI=$LOG/revoked-pki
EXPPKI=$LOG/expired-crl-pki
mkdir -p $LOG
for p in vehicle envelope mrm latency recorder link video; do pkill -x tether-$p; done 2>/dev/null
rm -rf /tmp/tether-ipc $LOG/events.log $LOG/events.head $LOG/recorder.key $PKI $ROGUE $REVPKI $EXPPKI
sh ../scripts/gen-pki.sh $PKI > /dev/null || exit 1
sh ../scripts/gen-pki.sh $ROGUE > /dev/null || exit 1
sh ../scripts/gen-pki.sh $REVPKI > /dev/null || exit 1
sh ../scripts/gen-pki.sh revoke $REVPKI station > /dev/null || exit 1      # a station certificate that chains to its CA but is revoked
cp -r $PKI $EXPPKI
TETHER_CRL_LASTUPDATE=20200101000000Z TETHER_CRL_NEXTUPDATE=20200201000000Z sh ../scripts/gen-pki.sh crl $EXPPKI > /dev/null || exit 1   # an expired CRL
TLSARGS="-A $PKI/ca.crt -C $PKI/vehicle.crt -K $PKI/vehicle.key -N tether-station -R $PKI/ca.crl"
TLSARGS_EXP="-A $PKI/ca.crt -C $PKI/vehicle.crt -K $PKI/vehicle.key -N tether-station -R $EXPPKI/ca.crl"
REVARGS="-A $REVPKI/ca.crt -C $REVPKI/vehicle.crt -K $REVPKI/vehicle.key -N tether-station"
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

# (re)start the vehicle's two TLS clients with the given arguments, logging to $LOG/link$2.log / video$2.log
vstart() {
  pkill -x tether-link; pkill -x tether-video; sleep 0.3
  $B/tether-link  $1 -s 127.0.0.1 -p 47100 > $LOG/link$2.log 2>&1 &
  $B/tether-video $1 -s 127.0.0.1 -p 47101 > $LOG/video$2.log 2>&1 &
}

rc=0
echo "== rogue station 1: certificate from a different CA (the vehicle must never connect)"
python3 tests/station_harness.py --pki $PKI --rogue-pki $ROGUE --link-port 47100 --video-port 47101 --rogue-seconds 6 || rc=1
echo "== rogue station 2: real CA, wrong name (vehicle.crt presented as the station)"
python3 tests/station_harness.py --pki $PKI --rogue-pki $ROGUE --rogue-cert-name vehicle --link-port 47100 --video-port 47101 --rogue-seconds 6 || rc=1

echo "== rogue station 3: real CA, correct name, but the station certificate is REVOKED (the vehicle must not connect)"
vstart "$REVARGS -R $REVPKI/ca.crl" -revoked
python3 tests/station_harness.py --pki $PKI --rogue-pki $REVPKI --rogue-label "REVOKED station certificate (valid chain and name, listed in the CRL)" --link-port 47100 --video-port 47101 --rogue-seconds 6 || rc=1
grep -q "station certificate is REVOKED" $LOG/link-revoked.log && grep -q "station certificate is REVOKED" $LOG/video-revoked.log \
  && echo "PASS tether-link and tether-video both logged the revocation" || { echo "FAIL vehicle did not log the revocation distinctly"; rc=1; }
echo "== control for 3: the same revoked certificate is accepted when the vehicle is given no CRL (station_harness must report that it connected)"
vstart "$REVARGS" -nocrl
python3 tests/station_harness.py --pki $PKI --rogue-pki $REVPKI --link-port 47100 --video-port 47101 --rogue-seconds 4 > $LOG/control.out 2>&1
if grep -q "handshakes completed [1-9]" $LOG/control.out; then echo "PASS control: without -R the revoked certificate is accepted, so the refusal above is the CRL"; else echo "FAIL control: vehicle refused the revoked certificate without a CRL"; cat $LOG/control.out; rc=1; fi
echo "== rogue station 4: valid station certificate, but the CRL has expired (fail closed: the vehicle must not connect)"
vstart "$TLSARGS_EXP" -expired
python3 tests/station_harness.py --pki $PKI --rogue-pki $PKI --rogue-label "valid station certificate while the vehicle's CRL has expired" --link-port 47100 --video-port 47101 --rogue-seconds 6 || rc=1
grep -q "CRL .* is EXPIRED" $LOG/link-expired.log && grep -q "failing closed" $LOG/link-expired.log \
  && echo "PASS tether-link logged the expired CRL and failed closed" || { echo "FAIL expired CRL not reported distinctly"; rc=1; }

echo "== genuine station: restart the vehicle clients with the CRL, then the full scenario run"
vstart "$TLSARGS" ""
sleep 1
echo "== genuine station: full scenario run"
python3 tests/station_harness.py --pki $PKI --link-port 47100 --video-port 47101 \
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
