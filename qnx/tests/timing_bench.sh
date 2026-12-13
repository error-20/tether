#!/bin/bash
# Timing benchmark of the 100 Hz safety loop on the running QNX target.
#
# Two loops tick every 10 ms for SECS seconds, side by side:
#   safety   SCHED_FIFO 50 on CPU 1, exactly as tether-envelope runs
#   default  ordinary time-sharing priority, any CPU
# first on a quiet system, then under load: tether-video spinning inside its
# SCHED_SPORADIC budget plus HOGS busy loops at default priority on every CPU.
# The live envelope's own tick and overrun counters are read over the same windows.
#
#   SECS=30 HOGS=4 ./tests/timing_bench.sh        (the VM must be up: scripts/tether.sh up)
# Writes build/timing.json and docs/TIMING.md.
# SPDX-License-Identifier: Apache-2.0
cd "$(dirname "$0")/.."
ROOT="$(cd .. && pwd)"
SECS="${SECS:-30}"; HOGS="${HOGS:-4}"
Q=./target/qnx-ssh.sh
BIN=build/qnx-x86_64/tether-rtbench
[ -x "$BIN" ] || { echo "build first: source ~/qnx800/qnxsdp-env.sh && make qnx"; exit 1; }
$Q true || { echo "no QNX target on ssh port ${SSH_PORT:-2240}: scripts/tether.sh up"; exit 1; }
scp -q -O -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -P "${SSH_PORT:-2240}" "$BIN" root@127.0.0.1:/tmp/tether-rtbench || exit 1

cat > build/timing_remote.sh <<REMOTE
#!/bin/sh
B=/tmp/tether-rtbench; chmod 755 \$B
phase() {   # name
  \$B -t $SECS -f 50 -m 2 -n "\$1 safety"  > /tmp/rt_a.json &
  A=\$!
  \$B -t $SECS -n "\$1 default" > /tmp/rt_b.json &
  D=\$!
  wait \$A; wait \$D      # only the two benchmark loops: the busy loops below never end by themselves
  cat /tmp/rt_a.json /tmp/rt_b.json
}
phase quiet
HP=""
i=0; while [ \$i -lt $HOGS ]; do sh -c 'while :; do :; done' & HP="\$HP \$!"; i=\$((i+1)); done
slay -s SIGUSR1 tether-video >/dev/null 2>&1      # spin inside its sporadic budget
sleep 1
phase loaded
slay -s SIGUSR1 tether-video >/dev/null 2>&1      # stop spinning
kill \$HP 2>/dev/null
uname -a | sed 's/^/# /'
REMOTE
./target/qnx-run.sh build/timing_remote.sh > build/timing.raw 2>&1
grep '^{' build/timing.raw > build/timing.json
[ "$(wc -l < build/timing.json)" -eq 4 ] || { echo "benchmark incomplete:"; cat build/timing.raw; exit 1; }

python3 - "$ROOT/docs/TIMING.md" "$SECS" "$HOGS" <<'PY'
import json, sys, datetime
rows = [json.loads(l) for l in open("build/timing.json")]
notes = [l[2:].strip() for l in open("build/timing.raw") if l.startswith("# ")]
out, secs, hogs = sys.argv[1], sys.argv[2], sys.argv[3]
def row(r):
    env = r.get("envelope")
    e = f"{env['ticks']} / {env['overruns']}" if env else "n/a"
    return (f"| {r['name']} | {r['sched']} | {r['ticks']} / {r['expected']} | {r['mean_us']:.0f} | {within(r):.0f} % | "
            f"{r['p99_us']} | {r['max_us']} | {r['late_over_15ms']} | {e} |")
q, l = [r for r in rows if r["name"].startswith("quiet")], [r for r in rows if r["name"].startswith("loaded")]
s_l = next(r for r in l if "safety" in r["name"]); d_l = next(r for r in l if "default" in r["name"])
def within(r, edge="<250"):
    keys = list(r["hist_us"].keys()); n = sum(r["hist_us"].values())
    return 100.0 * sum(r["hist_us"][k] for k in keys[:keys.index(edge) + 1]) / max(1, n)
uname = next((x for x in notes if x.startswith("QNX")), "QNX OS 8.0 x86_64")
ratio = d_l["mean_us"] / max(1e-9, s_l["mean_us"])
md = f"""# Timing of the safety loop on QNX

Measured by `qnx/tests/timing_bench.sh` on {datetime.date.today().isoformat()}. Target: `{uname}`, the QEMU/KVM image.

Two loops tick every 10 ms for {secs} s, side by side: **safety** runs as `tether-envelope` does (`SCHED_FIFO 50`, pinned to CPU 1), **default** runs at ordinary time-sharing priority. First on a quiet system, then **loaded**: `tether-video` spinning inside its `SCHED_SPORADIC` budget and {hogs} busy loops at default priority, one per CPU. The last column is the live envelope's own counter over the same window.

| Run | Scheduling | Ticks / expected | Mean deviation (µs) | Within 250 µs | p99 (µs) | Max (µs) | Ticks later than 15 ms | Envelope ticks / overruns |
|---|---|---|---|---|---|---|---|---|
""" + "\n".join(row(r) for r in q + l) + f"""

Deviation is the distance of each tick from its 10 ms period. p99 is the upper bound of its histogram bucket.

**With every CPU saturated, the safety loop held a mean deviation of {s_l['mean_us']:.0f} µs with {within(s_l):.0f} % of ticks within 250 µs of their period. The default-priority loop beside it, on the same machine at the same time, averaged {d_l['mean_us']:.0f} µs ({ratio:.0f} times more) with {within(d_l):.0f} % within 250 µs.** The live envelope ran {s_l.get('envelope', {}).get('ticks', 'n/a')} ticks in the loaded window.

That gap is what fixed priorities, the CPU runmask and the sporadic budget buy: the 100 Hz loop keeps its timing while ordinary work around it is slowed by the load.

Histogram of deviations (µs bucket: ticks):

""" + "\n".join(f"- {r['name']}: " + ", ".join(f"{k}: {v}" for k, v in r["hist_us"].items()) for r in q + l) + "\n\nReproduce: `scripts/tether.sh up`, then `cd qnx && ./tests/timing_bench.sh` (standard image).\n"
open(out, "w", newline="\n", encoding="utf-8").write(md)
print(md)
PY
