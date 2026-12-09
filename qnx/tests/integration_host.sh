#!/bin/sh
# Host integration test: all Tether processes (POSIX emulation) + scripted station.
# SPDX-License-Identifier: Apache-2.0
set -u
cd "$(dirname "$0")/.."
B=build/host
LOG=/tmp/tether-it
mkdir -p $LOG
for p in vehicle envelope mrm latency recorder link video; do pkill -x tether-$p; done 2>/dev/null
rm -rf /tmp/tether-ipc /tmp/tether-it/events.log
sleep 0.2
$B/tether-recorder -f $LOG/events.log > $LOG/recorder.log 2>&1 &
$B/tether-latency  > $LOG/latency.log 2>&1 &
$B/tether-vehicle  > $LOG/vehicle.log 2>&1 &
sleep 0.3
$B/tether-mrm -t 300 > $LOG/mrm.log 2>&1 &
$B/tether-envelope > $LOG/envelope.log 2>&1 &
sleep 0.3
$B/tether-link  -s 127.0.0.1 -p 47100 > $LOG/link.log 2>&1 &
$B/tether-video -s 127.0.0.1 -p 47101 > $LOG/video.log 2>&1 &

python3 tests/fake_station.py --link-port 47100 --video-port 47101 \
  --kill-cmd "pkill -9 -x tether-video; sleep 0.5; $B/tether-video -s 127.0.0.1 -p 47101 >> $LOG/video.log 2>&1 &" \
  --kill-env-cmd "pkill -9 -x tether-envelope"
rc=$?
$B/tether-verify $LOG/events.log || rc=1
if [ "$rc" != 0 ]; then
  for f in $LOG/*.log; do echo "===== $f"; tail -15 "$f"; done
  ls -la /tmp/tether-ipc 2>&1 | head
fi
for p in vehicle envelope mrm latency recorder link video; do pkill -x tether-$p; done 2>/dev/null
echo "integration exit $rc (logs in $LOG)"
exit $rc
