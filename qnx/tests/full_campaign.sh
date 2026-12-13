#!/bin/bash
# The full evidence campaign on real QNX (run from WSL):
#   1. host unit + integration tests
#   2. SECPOL=secure image: policy compiled and enforced, root refused at the
#      kernel, unit tests on target, end-to-end suite, hash chain
#   3. station + network-impairment matrix (6 profiles x RUNS) -> docs/RESULTS.md
#   RUNS=5 SECONDS_PER_RUN=35 ./tests/full_campaign.sh
# SPDX-License-Identifier: Apache-2.0
cd "$(dirname "$0")/.."
ROOT="$(cd .. && pwd)"
RUNS="${RUNS:-5}"
SECS="${SECONDS_PER_RUN:-35}"
rc=0
echo "### 1. host tests"
make test 2>&1 | tail -1 | grep -q " 0 failed" || rc=1
sh tests/integration_host.sh 2>&1 | grep -E "integration exit|chain" | tail -2
echo "### 2. secure image"
./tests/secpol_verify.sh > build/secpol-verify.txt 2>&1 || rc=1
grep -E 'secpolcompile|secpol.bin|REFUSED|passed|FAIL|OK:|exit' build/secpol-verify.txt
echo "### 3. impairment matrix ($RUNS runs per profile)"
node "$ROOT/station/server.js" --http-port 8090 > build/station.log 2>&1 &
ST=$!
# the station may take a while to start on WSL (it asks Windows for the LAN addresses)
for i in $(seq 1 60); do curl -fsS -o /dev/null http://127.0.0.1:8090/api/info 2>/dev/null && break; sleep 1; done
sleep 2
node "$ROOT/tools/impairment-matrix.js" --url ws://localhost:8090/ws --runs "$RUNS" --seconds "$SECS" --quiet \
     --label "QNX OS 8.0 (QEMU/KVM), secure image: secpol enforced" \
     --out build/matrix-results.json --md "$ROOT/docs/RESULTS.md" > build/matrix.log 2>&1 || rc=1
kill $ST 2>/dev/null
tail -8 build/matrix.log
grep -m1 "^\*\*Result" "$ROOT/docs/RESULTS.md"
echo "campaign exit $rc"
exit $rc
