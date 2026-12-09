#!/bin/sh
# Show Tether's processes, scheduling and logs on the QNX target (run on QNX).
# SPDX-License-Identifier: Apache-2.0
echo "== processes (pid, name, tid, priority+policy, cpu, state)"
pidin -f aNhpJl | grep -E 'tether|^ +pid' 
echo "== name_attach services and resource manager"
ls /dev/name/local/tether /dev/tether
echo "== /dev/tether/latency"
cat /dev/tether/latency
echo "== startup lines"
for f in recorder latency vehicle mrm envelope link video; do head -2 /data/tether/log/$f.out; done
