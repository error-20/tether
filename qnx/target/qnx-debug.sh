#!/bin/sh
# Debug helper run on the QNX target: recent events, MRM log, identity check.
# SPDX-License-Identifier: Apache-2.0
echo "== last events"
tail -14 /data/tether/log/events.log | cut -d'|' -f1,3,4
echo "== mrm.out"
tail -6 /data/tether/log/mrm.out
echo "== envelope.out"
tail -4 /data/tether/log/envelope.out
echo "== actuation as uid 1102"
/data/tether/bin/tether-ctl -U 1102 actuate 1
