# TETHER

**The safety unit that rides in a remote-driven car. It measures the delay, limits the speed to what that delay allows, and stops the car by itself when the link fails. Built on QNX OS 8.0.**

[![ci](https://github.com/error-20/tether/actions/workflows/ci.yml/badge.svg)](https://github.com/error-20/tether/actions/workflows/ci.yml) [![license](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE) ![QNX](https://img.shields.io/badge/QNX%20OS-8.0-red) ![tests](https://img.shields.io/badge/tests-149%20unit%20%2B%20end--to--end-success)

**[▶ Watch the demo video (2:25)](https://youtu.be/tV8rlhCgbvo)**: Tether in shadow mode on a real road, then the seven processes on QNX and the fault tests.

## The problem

Remote driving is legal on German public roads since December 2025 (StVFernLV). The driver sits kilometres away, sees the road late (camera, encode, network, display), and their commands arrive late. At 50 km/h, 300 ms of delay is 4.2 m driven blind. When the network degrades, the car cannot wait for a human to notice.

## The solution

Tether runs **on the car**. Every 10 ms it computes the fastest speed from which the car can still stop inside the free space the driver can see, given the delay measured right now. It clamps the driver's commands to that envelope, and it brings the car to a controlled stop on its own when the link, the video or the latency fails. Every intervention goes into a tamper-evident log.

```
v · t_lat  +  v² / (2 · a_brake)  ≤  d_free        →        v_max, recomputed every 10 ms
```

The full loop is live: a phone camera streams to the operator's iPad, the iPad steers by tilt with on-screen pedals, commands go to QNX, and a TV shows the mission view. Walk the iPad away from the router and you watch the latency climb, `v_max` fall, and the car slow down before it becomes dangerous.

## What it does

| | |
|---|---|
| **Measures** | Glass-to-glass video latency on every frame and command latency on every command, cross-checked by loops the car measures itself. Exposed by a QNX resource manager at `/dev/tether/latency`. |
| **Limits** | A continuous speed envelope from measured delay, braking physics and free space. Enforces the StVFernLV 80 km/h cap, the Annex 1 adapted speed and the approved-area geofence. |
| **Stops** | Link loss, latency above threshold, video loss, a crashed safety process, or leaving the approved area: a deterministic stop in lane at 3.5 m/s² with hazard lights. The stop executor has no network code. |
| **Anticipates** | Learns a connectivity map as it drives and tightens the envelope before a known dead zone or a rising latency trend arrives. |
| **Sees** | Camera perception on the car: an object detector on the phone's frames estimates the distance to the nearest person or vehicle in the path and tightens the free distance. |
| **Shadows** | Shadow mode for a real car: a phone in a car driven by a human sends video, GPS position and speed. Tether measures the live latency and records every moment it would limit or stop the car. |
| **Records** | Arming, handovers, interventions, stops and restarts in an HMAC-keyed SHA-256 hash chain. `tether-verify` finds the first altered line; `tools/trip-report.js` produces a printable, chain-verified report. |
| **Survives** | Kill any process mid-drive and SLM restarts it. Kill the envelope controller and the stop executor's heartbeat watchdog takes over and stops the car alone: 150 ms on the QEMU image, 50 ms by default on vehicle hardware. |

## Tested on a real road

Tether ran in shadow mode on a real vehicle in evening city traffic. A phone on the vehicle sent camera video and GPS over mobile data. At the remote station, Tether measured the delay live, found cars, a bus, motorcycles and people with their distances, and compared the vehicle's real speed with the speed it would permit. In shadow mode Tether only watches; it does not control the vehicle.

| On the ride | Result |
|---|---|
| Real speed from GPS | up to 53 km/h |
| "Would limit" decisions | 66 |
| "Would stop" decisions | 33 |
| From the event record | `real car at 42 km/h, Tether permits 10 km/h` |

![The phone on the vehicle and Tether at the remote station, at the same moment](docs/img/real-road-shadow-mode.jpg)

The [demo video](https://youtu.be/tV8rlhCgbvo) shows the ride from 0:23. To run it yourself: `scripts/tether.sh tunnel`, then open the printed camera link with `&shadow=1&perc=1` on a phone.

## Why it stands out

| Typical teleoperation safe-stop | Tether |
|---|---|
| Stops when the command link goes stale | A **continuous speed envelope**, so the car slows down *before* it has to stop |
| Generic robot | A **road vehicle under StVFernLV**: 80 km/h cap, approved area, arming and handover, legally relevant event log |
| Command path only | The **full remote-driving loop**: live phone video, tilt-to-steer, latency measured on both paths |
| One process | **Seven isolated QNX processes**; the stop executor is independent of the envelope, the network and the video |

## Architecture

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
    VEH[tether-vehicle<br/>FIFO 40, 100 Hz vehicle model]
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

Seven processes, started and supervised by SLM. Safety IPC is QNX synchronous message passing with priority inheritance; the envelope and the stop executor run `SCHED_FIFO` on their own CPU; the network processes run on `SCHED_SPORADIC` budgets, so a packet flood cannot starve the safety loop. Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Built with QNX

| QNX feature | Used for |
|---|---|
| Message passing (`MsgSend` / `MsgReceive` / `MsgReply`), pulses | all safety IPC, with priority inheritance; 10 ms heartbeat from envelope to stop executor |
| Resource manager (`resmgr_attach`, `io_read` / `io_write` / `io_devctl`) | `/dev/tether/latency`, the latency observer |
| `SCHED_FIFO`, `SCHED_SPORADIC`, CPU runmasks | hard priorities for the safety loop, budgets for network code |
| SLM (System Launch and Monitor) | ordered start, automatic restart of any process that dies |
| Security policy (secpol) | the kernel lets only the envelope and the stop executor reach the vehicle channel, even root is refused |
| OpenSSL 3 from the SDP | TLS 1.3 with mutual certificates and revocation on the link and video channels |
| `mkqnximage` | bootable QNX 8.0 x86_64 image with Tether under `/data/tether` |

**Evidence of QNX use.** QNX-specific source: every `#ifdef __QNXNTO__` block in [`qnx/src/common/tipc.c`](qnx/src/common/tipc.c) (message passing, pulses, timers), [`qnx/src/common/rt.c`](qnx/src/common/rt.c) (scheduling, runmasks), [`qnx/src/common/latclient.c`](qnx/src/common/latclient.c) and [`qnx/src/latency/main.c`](qnx/src/latency/main.c) (the resource manager); `ConnectClientInfoExt` in [`qnx/src/vehicle/main.c`](qnx/src/vehicle/main.c). QNX system configuration: the SLM file [`qnx/target/slm-tether.xml`](qnx/target/slm-tether.xml), the security policy [`qnx/target/secpol/tether.pol`](qnx/target/secpol/tether.pol) and the image build [`qnx/target/build-image.sh`](qnx/target/build-image.sh) (`mkqnximage`). The end-to-end suite and the demo run on the QNX target.

## Security

- **TLS 1.3 only, mutual certificates** from a private CA, with certificate revocation, between car and station.
- **Kernel-enforced isolation:** QNX secpol plus a credential check on the vehicle channel.
- **The car trusts its own measurements:** client-reported latency is floored by loops the car measures itself; remote configuration can only tighten.
- **One token per browser role** (operator, camera, mission); a token opens only its own page and role.
- **Keyed, tamper-evident recorder** with an authenticated head record.

Every layer has an automated adversarial test: rogue and revoked certificates, non-finite inputs, replayed packets, a flooding second station, forged logs. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#security).

## Results

On the secure QNX image (security policy enforced), [docs/RESULTS.md](docs/RESULTS.md):

- **30 of 30** network-impairment runs (good and degraded Wi-Fi, walking away, bursty cellular, handover spikes, link cut) with **no collision, never outside the approved area, and every link loss ending in a controlled stop**.
- **149** unit checks, passing on the host and on the QNX target.
- End-to-end suites on QNX: drive, latency envelope, latency stop, link-loss stop, process kills with SLM restart, handover between two stations, hash chain verified on target.
- CI on every push: unit and integration tests, station security checks, firmware build.

## Build and run

| | |
|---|---|
| **QNX version** | QNX OS 8.0.0, Software Development Platform 8.0 (free QNX Everywhere licence), installed at `~/qnx800` |
| **Target** | x86_64 in QEMU with KVM, image built by `mkqnximage --type=qemu --arch=x86_64` |
| **Toolchain** | `qcc -Vgcc_ntox86_64` (GCC 12.2.0), libraries `libsocket`, `libm`, OpenSSL 3 from the SDP |
| **Host** | Windows 11 with WSL2 (Ubuntu 24.04) or Linux with KVM; `qemu-system-x86_64`, `make`, `gcc`, `python3`, Node 18+ |

One command does everything:

```bash
scripts/tether.sh up          # build, create the image, boot QNX, start the station; prints every URL
scripts/tether.sh demo        # the full scenario hands-free, with SRT captions
scripts/tether.sh test        # host unit + integration tests, then the end-to-end run on QNX
scripts/tether.sh preflight   # one-command readiness check: VM, station, certificates, devices
scripts/tether.sh report      # chain-verified trip report from the recorder log
scripts/tether.sh down        # stop the Tether VM and the station
```

Open the URLs that `up` prints: the **operator** page on an iPad or laptop (ARM, then tilt and pedals, or W/A/S/D), the **camera** page on a phone, the **mission** view on a TV. For a phone on mobile data, `scripts/tether.sh tunnel` opens a temporary public address. On Windows, `scripts\tether.ps1 up` does the same through WSL.

Or step by step:

```bash
source ~/qnx800/qnxsdp-env.sh
cd qnx
make qnx                            # cross-compile with qcc -> build/qnx-x86_64/
./target/build-image.sh             # mkqnximage: QNX 8.0 image with Tether in /data/tether, started by SLM
HEADLESS=1 ./target/run-qemu.sh     # boot under KVM; ssh -p 2240 root@localhost
./target/qnx-run.sh target/qnx-status.sh    # processes, priorities, /dev/tether/latency on the target
cd .. && node station/server.js --http-port 8090    # the operator station
```

Run the tests alone:

```bash
cd qnx && make test                 # 149 checks
sh tests/integration_host.sh        # all seven processes + a scripted station
./tests/full_campaign.sh            # secure image, end-to-end on QNX, impairment matrix
```

## Roadmap

- Hardware in the loop: the ESP32 RC-car kit in [hardware/](hardware/README.md) follows Tether over an authenticated link with its own 250 ms failsafe.
- QNX on an automotive-grade board for certified real-time figures.
- Lane and free-space perception fused with the map, building on the camera perception cross-check.
- Shadow-mode fleet trials: Tether's verdicts against real drives on public mobile networks.

## Repository

```
qnx/            the seven QNX processes, core maths, tests, image and SLM configuration
station/        operator station server and the operator / camera / mission web apps (no dependencies)
tools/          hands-free driver, impairment matrix, trip report, vehicle emulator, security checks
scripts/        one-command launcher, preflight, PKI, tunnel
hardware/       ESP32 RC-car firmware, wiring and bring-up
docs/           ARCHITECTURE.md, PROTOCOL.md, RESULTS.md, the QNX codelab, a sample trip report
```

Learn the core idea step by step in the [QNX codelab](docs/codelab/tether-latency-envelope.md).

## Regulatory context

- Germany's remote-driving regulation, the StVFernLV, has been in force since December 2025. It is the first nationwide framework for teleoperated driving on public roads, with an 80 km/h cap, approved areas and teleoperator requirements. Sources: [Bird & Bird](https://www.twobirds.com/en/insights/2026/germany/teleoperiertes-fahren-straenverkehr-fernlenk-verordnung-(stvfernlv)-seit-dezember-2025-in-kraft), [Taylor Wessing](https://www.taylorwessing.com/en/insights-and-events/insights/2026/02/legal-frameworks-for-autonomous-driving-and-teledriving).
- In June 2026 UNECE WP.29 adopted the first global regulation for automated driving systems ([electrive](https://electrive.com/2026/07/13/unece-adopts-regulatory-framework-for-fully-autonomous-vehicles)). A 2026 proposal (ECE/TRANS/WP.29/2026/137) asks its automated-driving working group (GRVA) to define remote support: monitoring, assistance and intervention.
- Vay, which runs commercial remote-driven car delivery, welcomed the German rules as the foundation for operating at scale ([Vay](https://vay.io/vay-welcomes-germanys-remote-driving-regulation-a-breakthrough-in-remote-driving-commercialization-at-scale-2)).

## License

[Apache-2.0](LICENSE). QNX is a trademark of BlackBerry Limited; this project is not affiliated with BlackBerry or QNX.
