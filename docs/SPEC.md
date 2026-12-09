# TETHER: the vehicle-side safety unit for remote-driven cars, on QNX 8.0

Category: Automotive & Mobility. Solo build with AI coding tools.
Deadline: Dec 15, 2:00 pm ET (Dec 16, 00:30 IST). Submit by the evening of Dec 15.

## One line
Remote driving is now legal on German public roads. Every remote-driven car needs an on-board unit that knows, every millisecond, whether the human 50 km away can still safely drive it, and that slows or stops the car on its own when they can't. Tether is that unit, on QNX.

## The problem (2025–2026, real and regulated)
- Germany's remote-driving regulation (StVFernLV) has been in force since December 2025. It is the first nationwide framework for teleoperated driving on public roads: capped at 80 km/h, limited to approved areas, with defined teleoperator requirements.
- UNECE WP.29 adopted the first global regulation for automated driving systems in June 2026. A 2026 proposal (ECE/TRANS/WP.29/2026/137) asks its automated-driving working group (GRVA) to define remote support (monitoring, assistance, intervention).
- Vay runs commercial remote-driven car delivery and welcomed the German rules as the foundation for operating at scale.
- The core safety problem: the remote driver sees the world late (camera → encode → network → display) and their commands arrive late. At 50 km/h, 300 ms of total delay is about 4 m driven blind. When the network degrades, the car must restrict speed or perform a minimal risk maneuver (MRM) without waiting for the human.

## Duplicate check (2026-12-09)
2,051 GitHub repos and 758 Devpost projects searched: 0 remote-driving (road vehicle) safety units.
The nearest entries are robot teleoperation: QNX SafeStop Teleop (phone joystick robot with a latency-bounded safe stop), a surgical teleop supervisor, and a MoQ video port. Make the difference explicit in the README and video:

| Robot teleop entries | Tether |
|---|---|
| Stop when the command link goes stale | Continuous speed envelope computed from measured glass-to-glass latency + braking physics + visible free space |
| Generic robot | Road vehicle under StVFernLV: 80 km/h cap, approved-area geofence, teleoperator handover, legally-required logging |
| Joystick | Full remote-driving loop: real video from phone cameras → operator station → commands back |

## What Tether is
On QNX 8.0 (QEMU), as separate processes:
1. **Latency observer.** Measures glass-to-glass latency continuously: every video frame and every command carries a timestamp, and the operator station echoes them back. Exposed as `/dev/tether/latency` (resource manager).
2. **Envelope controller (hard real-time).** Computes `v_max` so that the distance driven during the total delay plus braking fits within the free space the operator can see: `v·t_lat + v²/(2·a_brake) ≤ d_visible`. It also enforces the 80 km/h cap and the approved-area geofence, and clamps the operator's commands to the envelope.
3. **MRM executor.** On link loss or latency above the threshold, a deterministic minimal risk maneuver: controlled deceleration to a stop, hazard lights, notification. It never depends on the network.
4. **Event recorder.** A tamper-evident log of handovers, envelope interventions and MRMs: the evidence regulators and insurers will ask for.
5. **Vehicle model.** A simulated car (kinematics, braking, simple road) driven at a fixed rate.

**QNX technology.** QNX OS 8.0 does not have adaptive partitioning (APS); don't claim it, because QNX's own docs say so. Use strict SCHED_FIFO priorities plus CPU runmasks (`ThreadCtl(_NTO_TCTL_RUNMASK)`) for the envelope and MRM, and SCHED_SPORADIC budgets to cap video and UI; message passing with priority inheritance, timer pulses, resource managers, SLM restart (kill the video process mid-drive and the MRM still works), secpol (only the envelope process may write vehicle commands).

## Built with the team's hardware (no Raspberry Pi needed)
| Device | Role |
|---|---|
| Laptop | QNX 8.0 in QEMU/KVM (WSL2) running Tether + vehicle model |
| Phones | Vehicle cameras: stream real video over Wi-Fi with real network delay |
| iPad | Remote operator station: video view, tilt-to-steer, on-screen pedals |
| TV / display | Mission view: the car on the map, the current envelope, latency graph, intervention log |
| Wi-Fi | Real network impairment: walk the iPad away from the router, or throttle the link, to trigger the envelope and MRM live |

## Milestones (each one is submittable)
| # | Milestone |
|---|---|
| M1 | Vehicle model + envelope controller on QNX; command clamping works (tests) |
| M2 | Phone camera → operator iPad video path with frame timestamps; glass-to-glass latency measured |
| M3 | Full loop: drive the simulated car from the iPad; the envelope tightens as latency grows |
| M4 | Link loss → MRM to a safe stop; recorder log; SLM/kill test |
| M5 | Geofence + 80 km/h regulatory profile; TV mission view |
| M6 (stretch) | Handover protocol between two operator stations (iPad ↔ phone) |

## Three-minute video
1. 0:00 Remote driving became legal in Germany in Dec 2025. Who keeps the car safe when the network doesn't?
2. 0:20 Drive from the iPad; a phone camera is the car's eye; the TV shows the envelope.
3. 0:55 Walk away from the router: latency climbs, `v_max` falls, and the car slows smoothly before it's dangerous.
4. 1:30 Pull the network: MRM, controlled stop, event logged.
5. 2:00 Kill the video process: the MRM still runs (sporadic budgets + process isolation + SLM).
6. 2:30 The regulatory profile (80 km/h, geofence) and the market (Vay, UNECE work on remote support).

## Rules
- No QNX benchmarks and no QNX-vs-Linux comparisons (license section 4.6(i)). Latency here is the network's and your pipeline's, measured by your software, which is allowed. Never present it as QNX's performance.
- README: QNX version, target (QEMU x86_64), toolchain, exact build/run steps, and the files that prove QNX use.

## Setup (day 1)
1. Free QNX Everywhere license → SDP 8.0 → boot the x86_64 QEMU image in WSL2 with `/dev/kvm`.
2. Get one phone streaming video to a browser page on the iPad over local Wi-Fi (WebRTC or MJPEG). Get timestamps in first.
3. Public GitHub repo, MIT or Apache-2.0, with a visible license.

## Risks
- Video latency over Wi-Fi varies. That's the point: it's what the envelope reacts to. Show it honestly.
- Keep the vehicle simulation simple (2D kinematics + braking); depth goes into the safety logic and QNX architecture.

## Sources
- Germany StVFernLV in force (Bird & Bird): https://cms.twobirds.com/en/insights/2026/germany/teleoperiertes-fahren-straenverkehr-fernlenk-verordnung-(stvfernlv)-seit-dezember-2025-in-kraft
- Legal frameworks for autonomous driving and teledriving (Taylor Wessing, Feb 2026): https://www.taylorwessing.com/en/insights-and-events/insights/2026/02/legal-frameworks-for-autonomous-driving-and-teledriving
- UNECE adopts the first global ADS regulation: https://electrive.com/2026/07/13/unece-adopts-regulatory-framework-for-fully-autonomous-vehicles
- Vay on the German regulation: https://vay.io/vay-welcomes-germanys-remote-driving-regulation-a-breakthrough-in-remote-driving-commercialization-at-scale-2
