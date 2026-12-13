# Timing of the safety loop on QNX

Measured by `qnx/tests/timing_bench.sh` on 2026-12-13. Target: `QNX tether 8.0.0 2026/10/30-09:10:05EDT x86pc x86_64`, the QEMU/KVM image.

Two loops tick every 10 ms for 30 s, side by side: **safety** runs as `tether-envelope` does (`SCHED_FIFO 50`, pinned to CPU 1), **default** runs at ordinary time-sharing priority. First on a quiet system, then **loaded**: `tether-video` spinning inside its `SCHED_SPORADIC` budget and 4 busy loops at default priority, one per CPU. The last column is the live envelope's own counter over the same window.

| Run | Scheduling | Ticks / expected | Mean deviation (µs) | Within 250 µs | p99 (µs) | Max (µs) | Ticks later than 15 ms | Envelope ticks / overruns |
|---|---|---|---|---|---|---|---|---|
| quiet safety | SCHED_FIFO 50, runmask 0x2 | 2999 / 3000 | 150 | 84 % | 1000 | 2139 | 0 | 3000 / 0 |
| quiet default | default | 2999 / 3000 | 141 | 85 % | 1000 | 1408 | 0 | 3000 / 0 |
| loaded safety | SCHED_FIFO 50, runmask 0x2 | 2998 / 3000 | 116 | 96 % | 5000 | 9376 | 7 | 3000 / 3 |
| loaded default | default | 2999 / 3000 | 1026 | 31 % | 5000 | 9985 | 5 | 3001 / 3 |

Deviation is the distance of each tick from its 10 ms period. p99 is the upper bound of its histogram bucket.

**With every CPU saturated, the safety loop held a mean deviation of 116 µs with 96 % of ticks within 250 µs of their period. The default-priority loop beside it, on the same machine at the same time, averaged 1026 µs (9 times more) with 31 % within 250 µs.** The live envelope ran 3000 ticks in the loaded window.

That gap is what fixed priorities, the CPU runmask and the sporadic budget buy: the 100 Hz loop keeps its timing while ordinary work around it is slowed by the load.

Histogram of deviations (µs bucket: ticks):

- quiet safety: <50: 827, <100: 681, <250: 1006, <500: 345, <1000: 123, <2000: 16, <5000: 1, >=5000: 0
- quiet default: <50: 867, <100: 696, <250: 988, <500: 325, <1000: 115, <2000: 8, <5000: 0, >=5000: 0
- loaded safety: <50: 1609, <100: 759, <250: 508, <500: 64, <1000: 18, <2000: 10, <5000: 17, >=5000: 13
- loaded default: <50: 412, <100: 271, <250: 247, <500: 49, <1000: 534, <2000: 1136, <5000: 342, >=5000: 8

Reproduce: `scripts/tether.sh up`, then `cd qnx && ./tests/timing_bench.sh` (standard image).
