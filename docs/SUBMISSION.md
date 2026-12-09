# Tether: submission text

Ready to paste into the hackathon form. Category: **Automotive & Mobility**.

## Tagline

The on-board safety unit that keeps a remote-driven car safe when the network doesn't, on QNX OS 8.0.

## Inspiration

In December 2025 Germany became the first country to allow remote driving on public roads nationwide (StVFernLV: 80 km/h cap, approved areas, qualified teleoperators). Companies like Vay already deliver cars driven from a control room. The weak link is physics: the remote driver sees the world late and their commands arrive late. At 50 km/h, 300 ms of delay is 4 metres driven blind, and Wi-Fi or cellular links degrade without warning. Someone on the car has to know, every few milliseconds, whether the human far away can still drive it safely, and act on their own when they can't. We found no open project doing this for road vehicles, so we built it.

## What it does

- **Measures** glass-to-glass video latency on every frame and command latency on every command, and exposes them as a QNX resource manager (`/dev/tether/latency`).
- **Limits** the car every 10 ms to the speed at which it can still stop within what the remote driver can see after driving blind for the measured delay: `v·t + v²/2a ≤ d_free`. It also enforces the 80 km/h cap and the approved-area geofence, and clamps the driver's commands. Braking always passes through.
- **Anticipates** latency: it learns a connectivity map as it drives, so the car slows *before* re-entering a known dead zone or before a rising latency trend peaks.
- **Stops** on its own when the link, the video or the latency fails, or when a safety process crashes: a deterministic minimal risk maneuver with hazard lights, which never depends on the network.
- **Records** every intervention in a SHA-256 hash chain and turns it into a chain-verified trip report for regulators and insurers.
- **Survives** faults: kill the video process mid-maneuver or the envelope controller while driving, and the car still stops safely while QNX's SLM restarts the process.

The demo loop is real: a phone is the car's camera, an iPad is the remote driver's station (live video, tilt-to-steer, pedals), and a TV shows the mission view. Walk the iPad away from the router and you see latency climb, the envelope shrink and the car slow before it gets dangerous.

## How we built it

- **Vehicle side, on QNX OS 8.0** (x86_64 under QEMU/KVM in WSL2): seven isolated C processes.
  - Envelope controller at `SCHED_FIFO` 50, and an MRM executor above it at 55; both pinned to their own CPU with `ThreadCtl(_NTO_TCTL_RUNMASK)`.
  - Network and video processes under `SCHED_SPORADIC` budgets.
  - Native message passing with priority inheritance (visible live in `pidin`), timer pulses, a heartbeat pulse watchdog, and a resource manager for the latency observer.
  - SLM restarts any process that dies. A compiled QNX **security policy** (secpol) gives every process its own type, and only the envelope and the MRM executor may connect to the vehicle channel: the kernel refuses everyone else, root included. A second, independent check authorises actuation from kernel-supplied client credentials.
  - The image is built with `mkqnximage` and cross-compiled with `qcc`.
- **Operator station:** a zero-dependency Node server (its own WebSocket implementation), plus three web apps for the phone, iPad and TV.
- **Automation:** a one-command launcher, an autodrive "demo director" that runs the whole scenario hands-free, unit tests (122 checks, run on the host and on the QNX target), and end-to-end tests against the real QNX VM that inject faults with `slay -9`.

## Challenges

- **Real-time in a virtual machine.** The guest runs under four layers of virtualisation. The first version of our MRM watchdog (50 ms heartbeat) false-tripped when the host descheduled the vCPU. We now count the watchdog's own ticks, so a stall of the whole VM cannot trip it, while a dead envelope still does.
- **Our tests found real bugs.** The real-time loop briefly blocked on disk because event logging went to an SLM-redirected file; we moved all logging off the hard real-time path. A process restarted by SLM came back so fast that the watchdog never fired, so a freshly started envelope that finds the car moving now hands over to the MRM itself.
- **The fault matrix found a real bug.** In the first 35-run matrix on QNX, two runs grazed a parked van. The envelope only looked for obstacles straight ahead, so a car steering back towards a van it had just swerved around saw it too late. The envelope now also checks the arc the car is steering onto, with the car's real footprint, and a regression test reproduces the case. A second finding, about 0.7 m/s of actuation lag above a falling speed limit, led the controller to aim 0.6 m/s under the limit. In the final 30-run matrix on the secpol-enforced image (TLS 1.3, adapted speed enforced): no collision, never outside the approved area, every link loss ended in a controlled stop, and speed returned under the envelope within the braking allowance, 30 of 30. The largest transient excess was 7.28 m/s.
- **Honest latency.** Clock sync across phone, iPad and laptop with lowest-RTT filtering, and measuring at display time (next animation frame), not at receive time.

## Accomplishments

- The full loop runs on real QNX 8.0, and our end-to-end suite passes on the target, including killing safety processes mid-drive.
- From the recorder on QNX: `MRM_START envelope restarted while moving | controlled stop at 3.5 m/s² from 42.8 km/h` followed by `MRM_COMPLETE ... stopped in 21.1 m and 3.4 s`.
- A root shell trying to drive the car on the secure image: `connecting to the vehicle channel REFUSED by the security policy`.
- An external review and an independent audit found real flaws, including a NaN that switched the limiter off. Every claim was reproduced first, then fixed and re-validated, all in `docs/AUDIT.md`. The link is now TLS 1.3 with mutual certificates (StVFernLV Annex 1 §3.11.3), the recorder is a keyed chain with an authenticated head, and the §2.6.3 adapted speed is enforced.
- A two-operator handover at speed, a vehicle-side collision monitor that records zero contacts, and an ESP32 RC-car kit that receives Tether's commands from QNX (1,821 packets in a test run).

## What we learned

QNX's message passing makes safety architecture explicit: who may talk to whom, at whose priority, and what happens when a server disappears. Priority inheritance is something you can actually see in `pidin`. And the regulation is not abstract: the 80 km/h cap and the approved-area geofence fall straight out of the same stopping-distance equation.

## What's next

- A fleet-shared connectivity atlas of the approved operating area.
- Perception-based free space from the camera.
- Teleoperator handover between control-room stations with formal hand-shake timing.
- Running on automotive hardware with a CAN gateway.

## Built with

QNX OS 8.0 · QNX SDP 8.0 (`qcc`, `mkqnximage`, SLM) · C · QEMU/KVM · WSL2 · Node.js · WebSocket · HTML5 Canvas · DeviceOrientation API · getUserMedia · Python (test harness)

## Note on numbers

All latency figures are the network's and the video pipeline's, measured by Tether's own software. They are not QNX performance figures; the project publishes no QNX benchmarks and no OS comparisons.
