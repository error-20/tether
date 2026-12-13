# TETHER

**The vehicle-side safety unit for remote-driven cars, on QNX OS 8.0.**

Since December 2025, remote driving has been legal on German public roads (StVFernLV). The remote driver sits 50 km away, sees the road late (camera → encode → network → display), and their commands arrive late. At 50 km/h, 300 ms of total delay means 4.2 m driven blind. When the network degrades, the car cannot wait for the human to notice.

Tether runs on the car. Every 10 ms it decides how fast the remote driver may go, given the delay **measured right now**, the braking physics and the free space ahead. It clamps the driver's commands to that envelope, and it stops the car on its own (a minimal risk maneuver, MRM) when the link, the video or the latency fails. Every intervention goes into a tamper-evident log.

[![license](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE) ![QNX](https://img.shields.io/badge/QNX%20OS-8.0-red) ![target](https://img.shields.io/badge/target-x86__64%20QEMU%2FKVM-informational) ![tests](https://img.shields.io/badge/tests-149%20unit%20%2B%20end--to--end-success)

---

## Contents

1. [What it does](#what-it-does)
2. [How it differs from robot teleop safe-stops](#how-it-differs-from-robot-teleop-safe-stops)
3. [Architecture on QNX](#architecture-on-qnx)
4. [The envelope](#the-envelope)
5. [Faults and the minimal risk maneuver](#faults-and-the-minimal-risk-maneuver)
6. [QNX technology used, and where](#qnx-technology-used-and-where)
7. [Build and run](#build-and-run)
8. [Tests and results](#tests-and-results)
9. [Hardware setup for the live demo](#hardware-setup-for-the-live-demo)
10. [Honest limits](#honest-limits)
11. [Repository map and proof of QNX use](#repository-map-and-proof-of-qnx-use)
12. [Regulatory context and sources](#regulatory-context-and-sources)

---

## What it does

| | |
|---|---|
| **Measures** | Glass-to-glass video latency on every frame, and command uplink latency on every command, continuously. Exposed by a QNX resource manager at `/dev/tether/latency`. |
| **Limits** | Computes `v_max` every 10 ms so that the distance driven during the total delay plus the braking distance fits the free space the operator can see. Enforces the StVFernLV 80 km/h cap and the approved-area geofence. Clamps the operator's commands to the envelope; braking always passes through. |
| **Stops** | On link loss, latency above the threshold, loss of the operator's video, a crashed safety process, or leaving the approved area: a deterministic controlled stop at 3.5 m/s² with hazard lights. It has no network code and does not depend on the network. |
| **Anticipates** | Learns a connectivity map as it drives and tightens the envelope *before* a known dead zone or a rising latency trend arrives. |
| **Records** | Arming, handovers, envelope interventions, MRMs and restarts, as a SHA-256 hash chain. `tether-verify` finds the first altered line, and `tools/trip-report.js` turns the log into a printable, chain-verified trip report for regulators and insurers. |
| **Sees** | Optional perception on the car's camera: an object detector runs on the phone's own frames, estimates the distance to the nearest person or vehicle in the path, and bounds the free distance with it. It can only make the envelope tighter; stale or missing detections change nothing. |
| **Shadows** | Shadow mode for a real car: a phone in a car driven normally by a human sends video, GPS position and speed. Tether measures the real latency, computes the speed it would permit, and records every moment it would have limited or stopped the car. It never actuates anything. |
| **Survives** | Kill any process mid-drive: SLM restarts it. Kill the envelope: the MRM executor notices within 50 ms and stops the car alone. |

The full loop is real: a phone camera streams video to the operator's iPad, the iPad steers by tilt with on-screen pedals, the commands go to QNX, and a TV shows the mission view (map, envelope, latency graph, event log). Walk the iPad away from the router and you can watch the latency climb, `v_max` fall, and the car slow down before it becomes dangerous.

## How it differs from robot teleop safe-stops

| Robot teleop entries (e.g. joystick robot with a latency-bounded safe stop) | Tether |
|---|---|
| Stops when the command link goes stale | A **continuous speed envelope** computed from measured glass-to-glass latency, braking physics and visible free space, so the car slows down *before* it has to stop |
| Generic robot | **Road vehicle under StVFernLV**: 80 km/h cap, approved-area geofence, operator arming and handover, legally relevant event log |
| Joystick, command path only | **Full remote-driving loop**: real phone-camera video to the operator station, tilt-to-steer, commands back, latency measured on both paths |
| One process | **Seven isolated QNX processes**, with the MRM executor independent of the envelope, the network and the video |

## Architecture on QNX

```mermaid
flowchart LR
  subgraph Station["Operator station (laptop, Node, no dependencies)"]
    S[station/server.js<br/>HTTPS + WebSocket + TLS 1.3]
  end
  subgraph People
    CAM[Phone: camera.html]
    OP[iPad: operator.html]
    TV[TV: mission.html]
  end
  CAM -- JPEG frames + capture time --> S
  S -- frames --> OP
  OP -- commands 50 Hz, g2g per frame --> S
  S -- telemetry, events --> TV

  subgraph QNX["QNX OS 8.0, x86_64 in QEMU/KVM, started by SLM"]
    LINK[tether-link<br/>SPORADIC 32, CPU0]
    VID[tether-video<br/>SPORADIC 35, CPU0]
    LAT[/dev/tether/latency<br/>tether-latency resmgr/]
    ENV[tether-envelope<br/>FIFO 50, CPU1]
    MRM[tether-mrm<br/>FIFO 55, CPU1]
    VEH[tether-vehicle<br/>FIFO 40, 100 Hz model]
    REC[tether-recorder<br/>SHA-256 chain]
  end
  S <-- "TLS 1.3, mutual certs: CMD / TEL / EVT" --> LINK
  S -- "TLS 1.3: G2G" --> VID
  VID -- "write()" --> LAT
  LINK -- "write() uplink" --> LAT
  LINK -- "MsgSend OPCMD" --> ENV
  ENV -- "devctl() every 10 ms" --> LAT
  ENV -- "MsgSend ACTUATE (uid 1101 only)" --> VEH
  ENV -. "heartbeat pulse every 10 ms" .-> MRM
  MRM -- "MsgSend ACTUATE (uid 1101 only)" --> VEH
  ENV -- "events (non-blocking queue)" --> REC
  MRM -- events --> REC
```

| Process | Role | Scheduling | Identity |
|---|---|---|---|
| `tether-mrm` | Minimal risk maneuver executor; watchdog on the envelope | `SCHED_FIFO 55`, runmask CPU 1 | uid 1101 (may actuate) |
| `tether-envelope` | Hard real-time envelope controller, 100 Hz timer pulse | `SCHED_FIFO 50`, runmask CPU 1 | uid 1101 (may actuate) |
| `tether-vehicle` | Simulated car: kinematic bicycle, actuator lag, 100 Hz | `SCHED_FIFO 40` | uid 1103 |
| `tether-video` | Vehicle side of the video path: frame timing → latency observer | `SCHED_SPORADIC 35`, 2 ms per 10 ms budget, then priority 8, CPU 0 | uid 1102 (network) |
| `tether-link` | Command and telemetry link to the station | `SCHED_SPORADIC 32`, 3 ms per 10 ms budget, then priority 9, CPU 0 | uid 1102 (network) |
| `tether-recorder` | Tamper-evident event log | `SCHED_FIFO 20` | uid 1103 |
| `tether-latency` | Resource manager `/dev/tether/latency` | `SCHED_FIFO 15` base, inherits the client's priority | uid 1103 |

What `pidin` shows on the target while driving (priority, policy `f`=FIFO / `s`=sporadic, CPU). Note the **priority inheritance**: `tether-latency` (base 15) and `tether-vehicle` (base 40) run at 50 while they serve the envelope.

```
     pid name               thread name          prio STATE          cpu
  348181 tether-recorder    1                     32f RECEIVE          0
  348182 tether-latency     1                     50f RECEIVE          1
  348184 tether-vehicle     1                     50f RECEIVE          1
  352283 tether-video       1                     35s SIGWAITINFO      0
  376834 tether-mrm         1                     50f RECEIVE          1
  376850 tether-envelope    1                     50f RECEIVE          1
  376855 tether-link        1                     32s SIGWAITINFO      0
```

## The envelope

The operator reacts to what they saw `t_lat` ago, and the car reacts to their command `t_lat` later. So the car may only go as fast as lets it stop within the free space the operator can see, after driving blind for `t_lat`:

```
v · t_lat  +  v² / (2 · a_brake)  ≤  d_free

v_max = a_brake · ( √(t_lat² + 2·d_free / a_brake) − t_lat ),   then   v_max ≤ 80 km/h
```

| Term | Value | Source |
|---|---|---|
| `t_lat` | p95 glass-to-glass + p95 uplink + 40 ms camera + 50 ms actuation | measured every frame and command, 2 s window |
| `d_free` | min(camera range 40 m, obstacle in the lane corridor straight ahead **or along the arc the car is steering onto**, distance to the approved-area boundary) − 3 m margin | world model |
| `a_brake` | 4.5 m/s² for planning (the vehicle can do 8) | conservative wet-road figure |

Worked numbers for 37 m of free space: 231 ms total delay gives `v_max` = 62 km/h, 490 ms gives 58 km/h, and above 600 ms Tether stops the car instead. With 15 m free (a parked van ahead) the same delays give 38 and 35 km/h. Latency costs most when free space is short, which is exactly where it is dangerous. This is the curve the mission view draws live.

**Clamping.** Below `v_max`, acceleration is limited so the car settles at `v_max`. Above it, the envelope brakes on its own with at least the deceleration needed to stop within the free space. The envelope acts on board, so its own reaction time is the local actuation delay, not the operator's latency. Operator braking is never reduced. Steering is limited with speed (lateral acceleration ≤ 4 m/s²). A creep mode allows walking pace (≤ 0.8 m/s), only while the car body (1.0 m footprint) can still stop 0.5 m short of the hazard, so an operator can edge around a parked car instead of being stuck.

### Anticipation: the car remembers where the network is bad

Measured latency reacts after the fact, but Wi-Fi and cellular dead zones sit in the same places. Tether keeps a **connectivity map**: the measured delay per 10 m cell, learned as it drives, rising fast and forgetting slowly. Every tick the envelope plans with the worst of three delays:

| | |
|---|---|
| `total` | measured now (p95) |
| `pred` | `total` + rising trend × 0.5 s (least-squares slope over the last second) |
| `ahead` | the worst remembered cell between 5 m and 2 s of travel ahead |

`used = max(total, pred, ahead)`, capped at `total` + 400 ms. Anticipation only ever **tightens** the envelope; the MRM threshold stays on the measured value. The car slows *before* it re-enters a known dead zone and logs `ANTICIPATION connectivity dead zone ahead: 430 ms remembered (now 230 ms), envelope pre-tightened to ...`. The mission view draws the learned map as a heatmap. Shared across a fleet, the same map becomes a live connectivity atlas of the approved operating area, which is the natural next step for remote-driving operators.

### StVFernLV Annex 1 adapted speed

Annex 1 no. 2.6.1 requires an adapted speed to be calculated and displayed at high latency. No. 2.6.3 defines it as the speed that gives the same travel delay as a 0.2 s sum of glass-to-glass and control-command latency. Tether computes it as `v_adapt = v_cap · 0.2 / t_sum` when `t_sum > 0.2 s` (our reading of "relative maximum speed"; it reproduces the 2.6.4 table, 80 → 64 km/h at 0.25 s). It **enforces** `v_max = min(physics envelope, v_adapt)`, shows both side by side on the operator and mission screens, and raises the 2.6.5 alert when the sum exceeds 0.2 s.

**Geofence.** The approved-area boundary is free space like any obstacle, so the car always stops before leaving the area. If it is ever outside, Tether starts an MRM.

## Security

An external review and an independent audit found real flaws. Every claim was reproduced first, then fixed and re-validated with the same probes: see [docs/AUDIT.md](docs/AUDIT.md).

| Layer | Mechanism | Evidence |
|---|---|---|
| **Link and video** | TLS 1.3 only, with **mutual certificates** from a private CA; the car checks the station's chain and name, and the station checks the car's (StVFernLV Annex 1 §3.11.3) | rogue-CA and wrong-name stations are refused by the car; the station refuses no cert, rogue-CA, wrong-CN and TLS 1.2 clients |
| **Vehicle channel** | QNX **secpol**: only `tether_envelope_t` and `tether_mrm_t` may connect, enforced by the kernel, plus the vehicle's own uid check (fails closed) | a root shell is refused at connect time on the secure image |
| **Inputs** | every numeric field finite and in range at every boundary; a non-finite delay gives `v_max = 0`, and a non-finite command means stop | an authenticated station sending `nan` cannot move the car (it was 0 → 118 km/h before the fix) |
| **Configuration** | remote configuration may only tighten (camera range, MRM threshold) | `INJECT lat_mrm 5000` → `CONFIG_REJECTED` |
| **Latency** | the client's numbers are floored by what the car measures itself: the command loop, the video loop (vehicle timestamp carried through the camera frame) and the round trip | a client reporting 0 ms cannot go below the car-measured loop |
| **Evidence** | recorder chain keyed with HMAC-SHA256 plus an authenticated head record; only the safety identity may append; dropped events are recorded | truncated, emptied, re-hashed and edited logs are all rejected |
| **Physical car** | `V` packets HMAC-SHA256-bound to the ESP32's boot nonce, with monotonic seq; 250 ms hardware failsafe | wrong key: 0 accepted, failsafe engaged; vehicle restart: no lockout |
| **Browsers** | one token per role (operator, camera, mission, admin): a token opens only its own page and role; Origin check, unique ids; g2g accepted only from the controlling operator | wrong-role or unauthenticated sockets closed (4401), pages refused (401) |

## Faults and the minimal risk maneuver

| Fault | Detected by | Within |
|---|---|---|
| Operator link lost (no command) | envelope | 300 ms |
| Total latency above 600 ms | envelope | 100 ms persistence |
| Operator video lost (no frame timing) | envelope via `/dev/tether/latency` | 500 ms |
| Uplink latency unknown | envelope | 500 ms |
| Envelope crashed or hung | MRM executor (heartbeat pulse every 10 ms) | 50 ms (150 ms in the QEMU profile) |
| Envelope restarted by SLM while the car moves | the fresh envelope | first tick |
| Outside approved area | envelope | 10 ms |
| Operator presses Emergency MRM | envelope | 10 ms |
| No actuator command at all | vehicle (last-resort failsafe brake) | 200 ms |
| Physical car loses QNX or Wi-Fi | ESP32 firmware failsafe (motor brake) | 250 ms |

The outcome is measured as well as designed for: a contact monitor in the envelope records any `COLLISION` (the car's 1.0 m footprint touching an obstacle) or `GEOFENCE_BREACH` as evidence. The end-to-end suites assert that neither ever happens.

The MRM is deterministic: constant 3.5 m/s² deceleration, steering held on the arc the car is on (the path the envelope checked), hazard lights on, brake held at standstill. It ends only when an operator re-arms, which the envelope accepts only at standstill, with fresh latency below the threshold, a live command stream, and inside the approved area. Rejections are logged with their reason.

Defence in depth: envelope → MRM executor → vehicle failsafe. Each layer works when the one above it is gone.

## QNX technology used, and where

| QNX feature | Where | Why |
|---|---|---|
| Native message passing (`name_attach`, `MsgReceive`, `MsgReply`, `MsgSend`) | [`src/common/tipc.c`](qnx/src/common/tipc.c) | All safety IPC is synchronous send/receive/reply with **priority inheritance**: a low-priority server runs at the envelope's priority while it serves it |
| Timer pulses (`timer_create` + `SIGEV_PULSE_INIT`) | `tipc_timer()` in `tipc.c` | 100 Hz ticks for the envelope, MRM and vehicle, delivered as pulses at the thread's priority |
| Pulses (`MsgSendPulse`) | envelope → MRM heartbeat | Non-blocking 10 ms heartbeat carrying the envelope's mode and MRM request |
| Resource manager (`resmgr_attach`, `iofunc_*`, `io_read`/`io_write`/`io_devctl`) | [`src/latency/main.c`](qnx/src/latency/main.c) | `/dev/tether/latency`: `echo "g2g 180" >` to feed it, `cat` to read it, `devctl(DCMD_TETHER_LAT_GET)` for the envelope |
| `SCHED_FIFO` strict priorities | [`src/common/rt.c`](qnx/src/common/rt.c) | MRM 55 > envelope 50 > vehicle 40 > network and logging |
| CPU runmasks (`ThreadCtl(_NTO_TCTL_RUNMASK)`) | `rt_runmask()` | Envelope and MRM on CPU 1; network processes on CPU 0 |
| `SCHED_SPORADIC` budgets | `rt_sporadic()`, used by `tether-link` and `tether-video` | A packet flood or a runaway video process gets its budget, then drops to background (`kill -USR1` makes `tether-video` spin to show it) |
| SLM (System Launch and Monitor) | [`target/slm-tether.xml`](qnx/target/slm-tether.xml) | Starts the seven processes in order at boot; `<SLM:repair>restart</SLM:repair>` restarts any that die |
| **Security policy (secpol)** | [`target/secpol/tether.pol`](qnx/target/secpol/tether.pol), [`tests/secpol_generate.sh`](qnx/tests/secpol_generate.sh), [`tests/secpol_verify.sh`](qnx/tests/secpol_verify.sh) | Every Tether process runs under its own security type (`tether_envelope_t`, `tether_mrm_t`, ...), assigned by SLM. The compiled policy lets **only `tether_envelope_t` and `tether_mrm_t` connect to the vehicle channel**; the kernel refuses everyone else at connect time, root shell included. Generated with `secpolgenerate`, then reviewed by hand |
| TLS 1.3 with mutual certificates (OpenSSL 3.0 from the QNX SDP) | [`src/common/tlschan.c`](qnx/src/common/tlschan.c) | The link and video channels: TLS 1.3 only, certificate chain plus host-name verification of the station, the vehicle's client certificate; refuses to run without its identity |
| Client credentials from the kernel (`ConnectClientInfoExt`) | [`src/vehicle/main.c`](qnx/src/vehicle/main.c) | A second, independent layer: the vehicle accepts actuator commands only from uid 1101 (envelope, MRM). Anything else gets `EPERM` |
| Privilege drop after init, `mlockall` | `rt_drop_privileges()`, all processes | Each process takes its paths, priorities and runmask as root, then runs as its own uid |
| `mkqnximage` QEMU image with custom snippets | [`target/build-image.sh`](qnx/target/build-image.sh) | Bootable QNX 8.0 image with Tether under `/data/tether`, started by SLM |

QNX OS 8.0 does not include adaptive partitioning (APS), and Tether does not use it. Isolation comes from separate processes, strict priorities, runmasks and sporadic budgets.

## Build and run

### Requirements

- Windows 11 with WSL2 (Ubuntu 24.04) and `/dev/kvm` available in WSL, or a Linux host with KVM
- **QNX Software Development Platform 8.0** (free QNX Everywhere licence) installed at `~/qnx800`; toolchain `qcc` (GCC 12.2.0, target `gcc_ntox86_64`)
- `qemu-system-x86_64`, `make`, `gcc`, `python3`, Node 18+ (WSL and/or Windows)

### One command

```bash
scripts/tether.sh up       # build, image, boot QNX, station in the foreground; prints every URL
scripts/tether.sh demo     # the whole 3-minute demo, hands-free (autodrive director), SRT captions
scripts/tether.sh test     # host unit + integration, then the QNX end-to-end run
scripts/tether.sh status   # processes, priorities, /dev/tether/latency on the target
scripts/tether.sh verify   # hash chain on the target
scripts/tether.sh report   # fetch the recorder log, build a chain-verified trip report (report.html)
scripts/tether.sh down     # stop the Tether VM and station (never other VMs)
```

On Windows, `scripts\tether.ps1 up` does the same through WSL, and also opens the LAN proxy for the phone and iPad.

`tools/autodrive.js` is a demo director. It joins the station as a real operator plus a synthetic camera, drives the car with pure pursuit, swerves around parked cars and re-arms after stops, and runs the scripted scenario: envelope clamp, Wi-Fi degrading, link cut and MRM, and optionally `slay -9` of video and envelope. That makes the video reproducible, and `--scenario soak --minutes 30` turns it into a robustness test. CI (`.github/workflows/ci.yml`) runs the unit tests, the host integration test and a station + mock + autodrive smoke test on every push. The QNX stages run locally because the SDP is licensed.

### 1. Unit tests on the host (30 s)

```bash
cd qnx
make test                      # 149 checks: envelope physics, clamping, geofence, MRM, anticipation, regulation, audit attacks, HMAC, keyed chain
sh tests/integration_host.sh   # all 7 processes (POSIX emulation of message passing) + scripted station
```

### 2. Build for QNX and boot the image

```bash
source ~/qnx800/qnxsdp-env.sh
cd qnx
make qnx                       # cross-compile with qcc -Vgcc_ntox86_64 -> build/qnx-x86_64/
./target/build-image.sh        # mkqnximage: QNX 8.0 x86_64 QEMU image with Tether in /data/tether
HEADLESS=1 ./target/run-qemu.sh   # boots under KVM; SLM starts Tether; ssh -p 2240 root@localhost
./target/qnx-run.sh target/qnx-status.sh   # processes, priorities, /dev/tether/latency, logs
```

`run-qemu.sh` uses QEMU user-mode networking, so it needs no root and no bridge. The guest reaches the station at `10.0.2.2` (the WSL host); the address lives in `/data/tether/station.conf`.

### 2b. The secure image (secpol enforced)

```bash
./tests/secpol_verify.sh   # SECPOL=secure image with target/secpol/tether.pol compiled into /proc/boot/secpol.bin;
                           # proves a root shell cannot connect to the vehicle channel, then runs the e2e suite
./tests/secpol_generate.sh # regenerate: SECPOL=open image + full exercise -> build/secpol/policy.txt
```

### 3. End-to-end test against QNX

```bash
./tests/run_all_qnx.sh         # rebuild image, boot, then: unit tests on target, unauthorised actuation
                               # refused, drive, latency envelope, latency MRM, link-loss MRM, kill
                               # tether-video mid-MRM, kill tether-envelope while driving, SLM restarts,
                               # hash chain verified on target
```

### 4. Drive it

```bash
# WSL: the station, where QNX can reach it
node station/server.js --http-port 8090
# Windows (only for phones/iPad on Wi-Fi): forward the LAN to WSL
node station/lan-proxy.js
```

- Laptop: `https://localhost:8443/mission.html` (TV), `https://localhost:8443/operator.html`
- Phone: `https://<windows-lan-ip>:9443/camera.html`, iPad: `https://<windows-lan-ip>:9443/operator.html`
- Accept the self-signed certificate once per device (camera and tilt sensors require HTTPS).
- No phone? Open `camera.html?auto=synth` in a laptop tab: a synthetic camera over the same real video path.
- No QNX? `node tools/mock-vehicle.js` speaks the same protocol.

On the operator page: **ARM**, then drive with tilt and pedals (or W/A/S/D, Space to brake). The mission page has the impairment panel (real delay, jitter and loss, labelled *injected*), Emergency MRM and Reset vehicle.

Fault injection on the target:

```bash
./target/qnx-ssh.sh slay -9 tether-video        # SLM restarts it; MRM unaffected
./target/qnx-ssh.sh slay -9 tether-envelope     # MRM executor stops the car alone; SLM restarts the envelope
./target/qnx-ssh.sh /data/tether/bin/tether-ctl -U 1102 actuate 3   # REFUSED: Operation not permitted
./target/qnx-ssh.sh /data/tether/bin/tether-verify /data/tether/log/events.log
```

## Tests and results

| Suite | Where | Checks |
|---|---|---|
| `tests/test_core.c` | host (gcc) **and QNX target** | 149 checks: `v_max` satisfies `stop_dist(v_max) = d_free` across 36 (d, t) pairs; monotonic in latency and distance; 80 km/h cap; clamping (throttle clamped, braking passes); lateral-acceleration steering limit; geofence and obstacle ray geometry; closed loop at full throttle stops before the obstacle for 0.1/0.3/0.6 s latency; MRM stop distance and hold; latency window p95 and expiry; latency trend, connectivity map, anticipation only ever tightens; SHA-256 test vectors; tamper detection |
| `tests/integration_host.sh` | Linux host | all processes + a scripted TLS 1.3 station: 56 end-to-end checks, including adversarial ones (rogue-CA and rogue-name stations, non-finite and negative fields from an authenticated station, loosening INJECTs, a lying client, quoted ids) |
| `tests/integration_qnx.sh` | **QNX 8.0 in QEMU** | 57 end-to-end checks on the target: unit tests on target, unauthorised actuation refused, every TLS handshake mutually verified, the same end-to-end scenarios (envelope, latency MRM, link loss, anticipation, two-operator handover, kills with real SLM restarts), zero collisions, hash chain verified on target |
| `tests/secpol_verify.sh` | **QNX 8.0, secure image** | policy compiled into `/proc/boot/secpol.bin`; a root shell is refused at the vehicle channel by the kernel; then the full end-to-end suite on the secure system |
| `tools/impairment-matrix.js` | **QNX 8.0, secure image** | 6 network profiles in the campaign (Wi-Fi good/degraded, walking away, a synthetic bursty cellular trace, handover spikes, link cut; a 7th, the synthetic `lte_drive` trace, is defined and runs with `--profiles`) × N runs at full throttle demand; invariants: no collision, inside the geofence, speed within the envelope, every link loss ends in a controlled stop, no unexplained MRM. Results: [docs/RESULTS.md](docs/RESULTS.md) |
| `tests/full_campaign.sh` | QNX | all of the above in one command |

**Impairment matrix on the secure QNX image** ([docs/RESULTS.md](docs/RESULTS.md)): 6 network profiles × 5 runs at full throttle demand.

> **In 30 of 30 runs: no collision, never outside the approved area, every link loss ended in a controlled stop, and speed returned under the envelope within the braking allowance (I3).** There were zero unexplained MRMs. The largest transient excess over `v_max` was 7.28 m/s, when the envelope dropped abruptly; five of the six profiles show 0.00. 11 fail-safe stops happened under safe impairment, each backed by an observed command gap or latency spike (host load), and are counted separately. Run on the secpol-enforced image, over TLS 1.3 with mutual certificates, with the StVFernLV §2.6.3 adapted speed enforced.

The first matrix run did not look like this. It found two real bugs, and both are now fixed with regression tests:
- **Obstacles were checked only straight ahead.** A car steering back towards a van it had just passed grazed it. The envelope now also checks the arc the car is steering onto.
- **Actuation lag let the car run about 0.7 m/s over a falling `v_max`.** The controller now aims 0.6 m/s under the limit.

Recorded on the QNX target (excerpts from the event log):

```
OPERATOR_ARM          test1 took control | lat 231 ms | v_max 62.1 km/h
ENVELOPE_INTERVENTION operator demand limited: v=56.8 km/h v_max=62.1 km/h | lat 231 ms | free 37 m (cam 40 obs 74 fence 190)
MRM_REQUEST           latency above threshold | v=40.7 km/h v_max=35.1 km/h lat=812 ms cmd_age=11 ms
MRM_START             latency above threshold | controlled stop at 3.5 m/s^2 from 40.7 km/h, hazards on
MRM_COMPLETE          latency above threshold | stopped in 17.4 m and 3.1 s from 40.7 km/h, holding brake
MRM_START             link loss | controlled stop at 3.5 m/s^2 from 32.6 km/h, hazards on
MRM_COMPLETE          link loss | stopped in 13.0 m and 2.6 s from 32.6 km/h, holding brake
                      (slay -9 tether-envelope at 42.8 km/h; SLM restarts it in milliseconds)
ENVELOPE_START        envelope controller online (SCHED_FIFO 50, runmask 0x2)
MRM_START             envelope restarted while moving | controlled stop at 3.5 m/s^2 from 42.8 km/h, hazards on
MRM_COMPLETE          envelope restarted while moving | stopped in 21.1 m and 3.4 s from 42.8 km/h, holding brake
```

```
# tether-ctl -U 1102 actuate 3.0
uid 1102 writing accel 3.0 m/s^2 directly to the vehicle ... REFUSED: Operation not permitted
# tether-verify /data/tether/log/events.log
OK: 63 events, keyed chain intact and ends at the authenticated head (record 63)
```

Latency figures in Tether are the network's and the video pipeline's, measured by Tether's own software. They are not QNX performance figures, and this project publishes no QNX benchmarks and no comparisons with other operating systems.

## Hardware setup for the live demo

| Device | Role |
|---|---|
| Laptop | QNX 8.0 in QEMU/KVM (WSL2) running Tether; the station server |
| Phone | Vehicle camera: `camera.html`, rear camera, about 20 fps JPEG over Wi-Fi |
| iPad | Operator station: `operator.html`, live video, tilt-to-steer, pedals, ARM, handover |
| TV | Mission view: `mission.html`, map with the stopping-distance cone, `v`/`v_max`/cap, latency chart, event log |
| Wi-Fi | The real impairment: walk the iPad away from the router, or use the impairment panel |

| Second screen (optional) | `road.html`: the car's road, full screen. Point the phone at it, and the camera, the operator and the car tell one story |
| RC car (optional) | A physical car that follows Tether: `hardware/esp32-rc` firmware (see below) |

See [docs/DEMO.md](docs/DEMO.md) for the three-minute demo script.

### A physical car

`tether-vehicle -e <esp32-ip>` (or `/data/tether/esp32.conf`) mirrors the simulated vehicle's speed and steering to an ESP32 in a cheap RC car at 50 Hz. QNX stays the safety unit, and the ESP32 only executes. When Tether slows or stops the car, the real car slows or stops. If QNX, the laptop or the Wi-Fi goes away, the ESP32 brakes on its own after 250 ms.

- **Kit:** [hardware/README.md](hardware/README.md) has the BOM (about ₹1,500–3,000), wiring for TB6612/L298N and the servo, flashing, calibration and a bring-up checklist.
- **Firmware:** [hardware/esp32-rc/esp32-rc.ino](hardware/esp32-rc/esp32-rc.ino).
- **Simulator:** [`tools/esp32-sim.js`](tools/esp32-sim.js) is a 1:1 JavaScript twin of the firmware. Its self-test checks the failsafe timing. On QNX it received 1,821 packets from `tether-vehicle` during the policy-generation run, so the QNX → car path is tested end to end. The firmware itself has not run on a board yet.

## Honest limits

What was a limit and is now closed is in [docs/AUDIT.md](docs/AUDIT.md). What remains, and why:

- **No real actuation.** The vehicle Tether commands is a 2D simulation. Shadow mode runs against a real car's GPS speed, but it only records what Tether would have done: an ordinary car has no drive-by-wire interface, and connecting an unproven safety unit to real brakes and steering is not something to do on a public road. The ESP32 firmware for an RC car compiles in CI; it has not been flashed or driven.
- **QEMU on a laptop is not a real-time platform.** The guest runs under nested virtualisation (Windows → Hyper-V → WSL2 → KVM). On a busy host a vCPU can be descheduled for tens of milliseconds. Tether then fails safe (the delays look like a degraded link, and it stops the car). The MRM watchdog counts its own ticks so a whole-VM stall does not trip it, and the QEMU profile uses a 150 ms watchdog instead of the 50 ms default. Real-time figures need QNX on real hardware.
- **Perception is a cross-check, not the source of free space.** Free space comes from the world model (camera range, obstacles, approved area). The camera detector adds a bound on top: distance from a single camera is approximate (assumed field of view and object heights), it detects a fixed set of classes, and it runs on the phone, so its result crosses the same network as the video. It is used only to tighten.
- **The MRM stops in lane from the world model.** The executor follows the road centreline at the car's lateral offset when that path is free, and otherwise holds the arc the envelope checked. The road comes from the map, not from lane detection on the video.
- **Camera sensor delay** is measured where the browser exposes the frame's capture time (and added to glass-to-glass); elsewhere the 40 ms constant covers it. The constant stays in both cases as margin.
- **Certificate revocation is read at start.** A new revocation list takes effect when the station or the vehicle's link processes restart. An expired list fails closed: every certificate is refused until it is re-issued (30 days validity).
- **secpol scope.** The policy restricts channel connections, attaches and abilities for Tether's types. It was generated from the observed system and reviewed by `qnx/tests/secpol_review.py`, which enforces the vehicle-channel property and adds one path the suite cannot reliably exercise (link → MRM status while the envelope is down). Paths the suite never exercised would be refused in secure mode. Regenerate with `tests/secpol_generate.sh` after changing what the processes do. The default image (`SECPOL=no`) keeps the credential check only.
- **Approved area.** The demo map's approved area ends on the north-west straight on purpose, so the car stops at the boundary: that is the geofence demo. Use Reset vehicle to continue.
- **Handover** is tested end to end with two scripted stations (rejection without a live stream, handover at speed, the old station going silent without an MRM, the new operator braking). The live iPad → phone take is for the video.

## Repository map and proof of QNX use

```
qnx/
  include/tether.h           types, profile (80 km/h, a_brake, thresholds), message formats, devctl codes
  include/tipc.h             IPC + real-time API
  src/core/tether_core.c     envelope math, clamping, MRM command, vehicle model, geofence, latency window
  src/core/tether_chain.c    SHA-256 + hash chain
  src/common/tipc.c          QNX message passing (#ifdef __QNXNTO__) | POSIX emulation for host tests
  src/common/rt.c            SCHED_FIFO, SCHED_SPORADIC, ThreadCtl(_NTO_TCTL_RUNMASK), privilege drop
  src/common/evq.c           non-blocking event queue (the real-time loops never wait on disk)
  src/latency/main.c         resource manager /dev/tether/latency (resmgr_attach, io_read/io_write/io_devctl)
  src/envelope/main.c        envelope controller
  src/mrm/main.c             MRM executor + envelope watchdog
  src/vehicle/main.c         vehicle model + actuation authorisation (ConnectClientInfoExt)
  src/recorder/main.c        keyed (HMAC-SHA256) recorder with an authenticated head record
  src/link/main.c            TLS 1.3 link to the station (src/common/tlschan.c: mutual certificates)
  src/video/main.c           video timing -> latency observer
  src/tools/                 tether-ctl, tether-verify
  tests/                     unit tests, host and QNX integration tests, scripted station
  target/slm-tether.xml      SLM configuration (restart on failure)
  target/build-image.sh      mkqnximage build with Tether snippets
  target/run-qemu.sh         boot under QEMU/KVM (user networking)
  Makefile                   make qnx | make host | make test
station/                     operator station server + operator/camera/mission web apps (no dependencies)
tools/mock-vehicle.js        protocol-compatible mock of the QNX side
tools/autodrive.js           demo director: operator + synthetic camera, scripted scenarios, soak test
tools/trip-report.js         chain-verified trip report from the recorder log (also live at /api/report)
scripts/tether.sh|.ps1       one-command up / demo / test / status / verify / report / down
qnx/target/secpol/tether.pol QNX security policy (only envelope + MRM may reach the vehicle channel)
hardware/                    ESP32 RC-car firmware, wiring, BOM, bring-up checklist
tools/esp32-sim.js           1:1 simulator of the car firmware (failsafe self-test)
tools/impairment-matrix.js   repeatable network fault matrix -> docs/RESULTS.md
station/public/road.html     full-screen road view for the camera-on-TV setup
docs/codelab/                QNX codelab: a latency-aware safety envelope with message passing and SLM
.github/workflows/ci.yml     CI: unit + integration + station smoke test
docs/PROTOCOL.md  wire protocol   docs/DEMO.md  demo script   docs/SUBMISSION.md  submission text
docs/SPEC.md      project brief   docs/sample-trip-report.html  report generated from a real QNX run
```

**QNX version:** QNX OS 8.0.0 (`uname -a`: `QNX tether 8.0.0 ... x86pc x86_64`), SDP 8.0.
**Target:** x86_64, QEMU with KVM, image built by `mkqnximage --type=qemu --arch=x86_64 --cpu=4`.
**Toolchain:** `qcc -Vgcc_ntox86_64` (GCC 12.2.0), libraries `libsocket`, `libm`.
**QNX-specific code:** every `#ifdef __QNXNTO__` block in `tipc.c`, `rt.c`, `latclient.c` and `latency/main.c`.

## Regulatory context and sources

- Germany's remote-driving regulation, the StVFernLV, has been in force since December 2025. It is the first nationwide framework for teleoperated driving on public roads, with an 80 km/h cap, approved areas and teleoperator requirements. Sources: [Bird & Bird](https://www.twobirds.com/en/insights/2026/germany/teleoperiertes-fahren-straenverkehr-fernlenk-verordnung-(stvfernlv)-seit-dezember-2025-in-kraft), [Taylor Wessing](https://www.taylorwessing.com/en/insights-and-events/insights/2026/02/legal-frameworks-for-autonomous-driving-and-teledriving).
- In June 2026 UNECE WP.29 adopted the first global regulation for automated driving systems ([electrive](https://electrive.com/2026/07/13/unece-adopts-regulatory-framework-for-fully-autonomous-vehicles)). A 2026 proposal (ECE/TRANS/WP.29/2026/137) asks its automated-driving working group (GRVA) to define remote support: monitoring, assistance and intervention.
- Vay, which runs commercial remote-driven car delivery, welcomed the German rules as the foundation for operating at scale ([Vay](https://vay.io/vay-welcomes-germanys-remote-driving-regulation-a-breakthrough-in-remote-driving-commercialization-at-scale-2)).

Licensed under [Apache-2.0](LICENSE). QNX is a trademark of BlackBerry Limited; this project is not affiliated with BlackBerry or QNX.
