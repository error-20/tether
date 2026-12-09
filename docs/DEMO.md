# Tether: three-minute demo script and runbook

## Before recording (10 minutes)

```bash
# WSL
source ~/qnx800/qnxsdp-env.sh
cd TETHER/qnx && ./target/build-image.sh && HEADLESS=1 ./target/run-qemu.sh
./target/qnx-run.sh target/qnx-status.sh          # 7 processes, priorities, /dev/tether/latency
cd .. && node station/server.js --http-port 8090  # keep this terminal visible
```

```powershell
# Windows, for the phone and iPad on Wi-Fi
node station/lan-proxy.js        # prints https://<windows-ip>:9443/
```

| Device | Open | Notes |
|---|---|---|
| TV / second screen | `https://localhost:8443/mission.html` | full screen, 16:9 |
| Phone (mounted on a toy car or the dashboard of a real one) | `https://<windows-ip>:9443/camera.html?id=phone1` | rear camera, accept the certificate, keep the screen on |
| iPad, landscape | `https://<windows-ip>:9443/operator.html?id=ipad1` | tap **Enable tilt**, hold it level, tap **Center wheel** |
| Laptop terminal | `./target/qnx-ssh.sh` | for `slay` and `tether-verify` on camera |

Check before rolling: the mission page shows **vehicle link** and **vehicle video** green, latency around 150–300 ms, mode DISARMED, and an empty impairment panel.

## The script

| Time | Show | Say |
|---|---|---|
| 0:00 | Title, then the StVFernLV badge on the mission view | Since December 2025, remote driving is legal on German public roads. The driver is 50 km away and sees the road late. At 50 km/h, 300 ms of delay is 4 metres driven blind. Who keeps the car safe when the network doesn't? |
| 0:20 | iPad: **ARM**, tilt to steer, throttle. TV: the car moves, and the cone ahead is the stopping distance | This is Tether, the safety unit on the car, on QNX 8.0. The phone is the car's eye, the iPad is the remote driver, and the TV shows what the car knows: the speed, the envelope it allows, and why. |
| 0:40 | Drive towards the parked van; the cone touches it and `v_max` drops | Every 10 ms Tether computes the fastest speed at which the car can still stop within what the driver can see, after driving blind for the measured delay. Floor it and the envelope clamps you. Braking always gets through. |
| 0:55 | Walk the iPad away from the router (or press **Walking away**): the latency chart climbs, `v_max` falls, LIMITED, the car slows | The delay is measured on every frame and every command. As the Wi-Fi gets worse the envelope tightens, and the car slows down smoothly *before* it becomes dangerous. |
| 1:30 | **Link cut** (or switch the iPad's Wi-Fi off): MRM in red, hazards on, controlled stop; the event log fills | Lose the link and the car doesn't wait for a human: a minimal risk maneuver, a controlled stop, hazard lights, logged. |
| 1:45 | Terminal: `tether-verify /data/tether/log/events.log`, `OK ... chain intact` | Every intervention goes into a SHA-256 hash chain: the evidence regulators and insurers will ask for. |
| 2:00 | Re-arm and drive. Terminal: `slay -9 tether-video` mid-MRM, then `slay -9 tether-envelope` while driving. TV: MRM, stop, ENVELOPE_START | Seven isolated QNX processes. Kill the video process: the MRM keeps running, and SLM restarts it. Kill the envelope controller itself: the MRM executor, higher priority on its own CPU, stops the car alone. |
| 2:20 | Terminal: `tether-ctl -U 1102 actuate 3`, `REFUSED` | Only the safety processes may command the vehicle. The kernel tells the vehicle who is asking; everything else is refused. |
| 2:30 | README table: 80 km/h cap, geofence, Vay, UNECE | The regulatory profile is built in: the 80 km/h cap, the approved area, operator arming and handover, the legally relevant log. Vay already drives commercially, and UNECE is now defining remote support. Tether is the unit on the car that makes it safe. |

## If something goes wrong on camera

- **ARM is rejected:** read the reason in the event log. The usual causes are latency above 600 ms (a camera tab in the background, or weak Wi-Fi), or no live command stream (the operator page is not in the foreground).
- **The car is stuck in front of an obstacle:** steer away and use the throttle (creep mode allows walking pace), or press **Reset vehicle** at standstill.
- **No video on the iPad:** open `camera.html?auto=synth` in a laptop tab, which streams a synthetic camera over the same path.
- **Never present the latency numbers as QNX performance.** They are the network's and the video pipeline's.

## Hands-free recording

`tools/autodrive.js` is a demo director: it joins the station as a real operator (plus a synthetic camera and a mission console), drives the map with pure pursuit, and plays the whole script above on a timer, with console captions and optional SRT subtitles. The synthetic camera frames go through the real relay path (camera, station, operator, g2g, `tether-video`), so the envelope has real timing to work with. Nothing is mocked on the vehicle side.

```bash
# WSL: build if needed, boot the VM, start the station, run the demo (also slays tether-video and tether-envelope)
scripts/tether.sh demo              # writes demo.srt next to the repo root
# or from Windows PowerShell
.\scripts\tether.ps1 demo

# against an already running station
node tools/autodrive.js --url ws://localhost:8090/ws --scenario demo --captions demo.srt --ssh-kill
node tools/autodrive.js --scenario drive --seconds 60     # just drive laps
node tools/autodrive.js --scenario soak  --minutes 10     # robustness: re-arm after every MRM, report MRM count and reasons
```

Open `mission.html` full screen and start the screen recorder first; the director follows the order in the table (arm, drive, floor it at the van, "walking away" ramp, link cut, MRM, restore and re-arm, kills). Use `--pace 1.5` to slow it down for narration over the top, `--no-camera` when a real phone is the camera. The exit code is non-zero if an expectation fails (no MRM_START after the link cut, no envelope intervention, no re-arm), so it doubles as a smoke test. After the take, `scripts/tether.sh verify` and `scripts/tether.sh report` give the hash-chain check and the trip report for the closing shots.

## Stronger beats (v3)

| Beat | How | Say |
|---|---|---|
| One story on camera | Open `road.html?clean=1` on a second screen and point the phone camera at it, so the operator's live video is the road the car drives, with real camera → Wi-Fi → iPad latency | The operator sees exactly what the car sees, late. |
| The kernel says no | Boot the secure image (`SECPOL=secure ./qnx/target/build-image.sh`, or `qnx/tests/secpol_verify.sh`), then from a root shell run `tether-ctl actuate 3` and get `REFUSED by the security policy` | Only the envelope and the emergency-stop executor may even open the vehicle channel. The QNX kernel enforces it; root can't get around it. |
| Two operators | iPad drives, then **Handover** to `phone1` (open `operator.html?id=phone1` on the phone first) | Control passes between stations only if the new one has a live command stream and the latency is known. |
| A real car | Flash `hardware/esp32-rc`, put its IP in `/data/tether/esp32.conf`, restart `tether-vehicle` (SLM does it: `slay tether-vehicle`), phone strapped on as camera | Walk away from the router: the real car slows, then stops. Switch the laptop's Wi-Fi off: the car brakes on its own within 250 ms. |
| The numbers | Show `docs/RESULTS.md` | 30 of 30 runs under scripted impairment: no collision, never outside the approved area, every link loss ended in a controlled stop, and speed back under the envelope within the braking allowance. |
