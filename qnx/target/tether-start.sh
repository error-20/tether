#!/bin/sh
# Start Tether under SLM. Called at the end of QNX boot (post_start.custom).
# SPDX-License-Identifier: Apache-2.0
mkdir -p /data/tether/log
chown 1103:1103 /data/tether/log
chmod 755 /data/tether/log
echo "tether: starting SLM with /data/tether/slm-tether.xml (station: $(cat /data/tether/station.conf | grep -v '^#' | head -1))"
/data/tether/bin/slm -v /data/tether/slm-tether.xml > /data/tether/log/slm.out 2>&1 &
