#!/bin/bash
# Copy a script to the QNX VM and run it there. Usage: qnx-run.sh script.sh [args]
# SPDX-License-Identifier: Apache-2.0
S="$1"; shift
HERE="$(cd "$(dirname "$0")" && pwd)"
scp -q -O -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -P "${SSH_PORT:-2240}" "$S" root@127.0.0.1:/tmp/run.sh || exit 1
"$HERE/qnx-ssh.sh" "sh /tmp/run.sh $*"
