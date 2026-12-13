# Tether architecture

How the seven QNX processes, the envelope maths, the fault handling and the security layers fit together. Wire formats are in [PROTOCOL.md](PROTOCOL.md); measured results are in [RESULTS.md](RESULTS.md).

## Processes on QNX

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
| `tether-vehicle` | Vehicle model: kinematic bicycle, actuator lag, 100 Hz | `SCHED_FIFO 40` | uid 1103 |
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

The MRM is deterministic: constant 3.5 m/s² deceleration, a stop in lane (the executor follows the road at the car's lateral offset while that path is free, and otherwise holds the arc the envelope checked), hazard lights on, brake held at standstill. It ends only when an operator re-arms, which the envelope accepts only at standstill, with fresh latency below the threshold, a live command stream, and inside the approved area. Rejections are logged with their reason.

Defence in depth: envelope → MRM executor → vehicle failsafe. Each layer works when the one above it is gone.


## Security

Every layer below is exercised by an automated adversarial test.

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


## QNX technology used, and where

| QNX feature | Where | Why |
|---|---|---|
| Native message passing (`name_attach`, `MsgReceive`, `MsgReply`, `MsgSend`) | [`src/common/tipc.c`](../qnx/src/common/tipc.c) | All safety IPC is synchronous send/receive/reply with **priority inheritance**: a low-priority server runs at the envelope's priority while it serves it |
| Timer pulses (`timer_create` + `SIGEV_PULSE_INIT`) | `tipc_timer()` in `tipc.c` | 100 Hz ticks for the envelope, MRM and vehicle, delivered as pulses at the thread's priority |
| Pulses (`MsgSendPulse`) | envelope → MRM heartbeat | Non-blocking 10 ms heartbeat carrying the envelope's mode and MRM request |
| Resource manager (`resmgr_attach`, `iofunc_*`, `io_read`/`io_write`/`io_devctl`) | [`src/latency/main.c`](../qnx/src/latency/main.c) | `/dev/tether/latency`: `echo "g2g 180" >` to feed it, `cat` to read it, `devctl(DCMD_TETHER_LAT_GET)` for the envelope |
| `SCHED_FIFO` strict priorities | [`src/common/rt.c`](../qnx/src/common/rt.c) | MRM 55 > envelope 50 > vehicle 40 > network and logging |
| CPU runmasks (`ThreadCtl(_NTO_TCTL_RUNMASK)`) | `rt_runmask()` | Envelope and MRM on CPU 1; network processes on CPU 0 |
| `SCHED_SPORADIC` budgets | `rt_sporadic()`, used by `tether-link` and `tether-video` | A packet flood or a runaway video process gets its budget, then drops to background (`kill -USR1` makes `tether-video` spin to show it) |
| SLM (System Launch and Monitor) | [`target/slm-tether.xml`](../qnx/target/slm-tether.xml) | Starts the seven processes in order at boot; `<SLM:repair>restart</SLM:repair>` restarts any that die |
| **Security policy (secpol)** | [`target/secpol/tether.pol`](../qnx/target/secpol/tether.pol), [`tests/secpol_generate.sh`](../qnx/tests/secpol_generate.sh), [`tests/secpol_verify.sh`](../qnx/tests/secpol_verify.sh) | Every Tether process runs under its own security type (`tether_envelope_t`, `tether_mrm_t`, ...), assigned by SLM. The compiled policy lets **only `tether_envelope_t` and `tether_mrm_t` connect to the vehicle channel**; the kernel refuses everyone else at connect time, root shell included. Generated with `secpolgenerate`, then reviewed by hand |
| TLS 1.3 with mutual certificates (OpenSSL 3.0 from the QNX SDP) | [`src/common/tlschan.c`](../qnx/src/common/tlschan.c) | The link and video channels: TLS 1.3 only, certificate chain plus host-name verification of the station, the vehicle's client certificate; refuses to run without its identity |
| Client credentials from the kernel (`ConnectClientInfoExt`) | [`src/vehicle/main.c`](../qnx/src/vehicle/main.c) | A second, independent layer: the vehicle accepts actuator commands only from uid 1101 (envelope, MRM). Anything else gets `EPERM` |
| Privilege drop after init, `mlockall` | `rt_drop_privileges()`, all processes | Each process takes its paths, priorities and runmask as root, then runs as its own uid |
| `mkqnximage` QEMU image with custom snippets | [`target/build-image.sh`](../qnx/target/build-image.sh) | Bootable QNX 8.0 image with Tether under `/data/tether`, started by SLM |

QNX OS 8.0 does not include adaptive partitioning (APS), and Tether does not use it. Isolation comes from separate processes, strict priorities, runmasks and sporadic budgets.
