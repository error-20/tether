#!/usr/bin/env python3
"""
Scripted operator station for integration tests (no browsers needed).
Speaks docs/PROTOCOL.md over UDP to tether-link (47000) and tether-video (47001)
and asserts that the vehicle side reacts correctly.

  python3 fake_station.py [--scenario all|drive|latency|linkloss|video]

SPDX-License-Identifier: Apache-2.0
"""
import argparse, json, socket, sys, time, select

ap = argparse.ArgumentParser()
ap.add_argument("--bind", default="0.0.0.0")
ap.add_argument("--scenario", default="all")
ap.add_argument("--kill-cmd", default="", help="shell command that kills tether-video (video scenario)")
ap.add_argument("--kill-env-cmd", default="", help="shell command that kills tether-envelope")
ap.add_argument("--link-port", type=int, default=47000)
ap.add_argument("--video-port", type=int, default=47001)
ap.add_argument("--slm", action="store_true", help="target restarts killed processes (QNX SLM)")
args = ap.parse_args()

link = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); link.bind((args.bind, args.link_port)); link.setblocking(False)
video = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); video.bind((args.bind, args.video_port)); video.setblocking(False)
link_addr = video_addr = None
tel = {}; events = []; seen_seq = {}; t0 = time.time()
state = dict(throttle=0.0, brake=0.0, steer=0.0, g2g=120.0, send_cmd=True, send_video=True, op_delay=20.0)
seq = 0; frame = 0; failures = 0

def log(*a): print(f"[{time.time()-t0:6.2f}] ", *a, flush=True)

def pump(duration):
    global link_addr, video_addr, seq, frame, tel
    end = time.time() + duration; next_cmd = next_vid = 0
    while time.time() < end:
        r, _, _ = select.select([link, video], [], [], 0.005)
        for s in r:
            while True:
                try: data, addr = s.recvfrom(8192)
                except BlockingIOError: break
                msg = data.decode(errors="replace")
                if s is link:
                    link_addr = addr
                    if msg.startswith("PING "):
                        link.sendto(("PONG " + msg[5:]).encode(), addr)
                    elif msg.startswith("TEL "):
                        tel = json.loads(msg[4:])
                    elif msg.startswith("EVT "):
                        e = json.loads(msg[4:])
                        if e["seq"] in seen_seq and seen_seq[e["seq"]] == e["hash"]: continue
                        seen_seq[e["seq"]] = e["hash"]; events.append(e); log("EVT", e["type"], "-", e["detail"])
                else:
                    video_addr = addr
        now = time.time()
        if link_addr and state["send_cmd"] and now >= next_cmd:
            next_cmd = now + 0.02; seq += 1
            if state.get("primary", True):
                link.sendto(f"CMD {seq} {state['throttle']:.3f} {state['brake']:.3f} {state['steer']:.3f} {state['op_delay']:.1f} test1".encode(), link_addr)
            st2 = state.get("second")
            if st2:
                link.sendto(f"CMD {seq} {st2['throttle']:.3f} {st2['brake']:.3f} 0.000 {state['op_delay']:.1f} test2".encode(), link_addr)
        if video_addr and state["send_video"] and now >= next_vid:
            next_vid = now + 0.05; frame += 1
            g = state['g2g']
            z = state.get('zone')
            if z and z[0] <= tel.get("x", -1e9) <= z[1] and abs(tel.get("y", 0) - z[2]) < 6: g = z[3]
            video.sendto(f"G2G {frame} {g:.1f} cam1".encode(), video_addr)

def check(cond, what):
    global failures
    if cond: log("PASS", what)
    else: failures += 1; log("FAIL", what, "| tel:", json.dumps({k: tel.get(k) for k in ("mode","src","v","v_max","lat","mrm_reason","armed")}))

def has_event(t, since=0):
    return any(e["type"] == t for e in events[since:])

def arm():
    for _ in range(20):
        link.sendto(b"ARM test1", link_addr); pump(0.3)
        if tel.get("armed"): return True
    return False

log("waiting for tether-link and tether-video ...")
pump(3.0)
check(link_addr is not None, "tether-link connected")
check(video_addr is not None, "tether-video connected")
if not link_addr: sys.exit(1)
pump(1.5)
check(tel.get("lat", {}).get("stale") is False, "latency observer has fresh samples")

# ---- drive -------------------------------------------------------------
check(arm(), "operator armed")
state.update(throttle=1.0)
pump(6.0)
v, vmax = tel["v"], tel["v_max"]
log(f"after 6 s full throttle: v={v*3.6:.1f} km/h v_max={vmax*3.6:.1f} km/h mode={tel['mode']} src={tel['src']}")
check(v > 5, "vehicle accelerates under operator control")
check(v <= vmax + 0.6, "speed stays within the envelope")
check(tel["mode"] in ("NORMAL", "LIMITED"), "mode NORMAL/LIMITED")

# ---- latency: envelope tightens ----------------------------------------
if args.scenario in ("all", "latency"):
    vmax_low = tel["v_max"]
    state.update(g2g=380.0)
    pump(3.0)
    log(f"g2g 380 ms: v_max={tel['v_max']*3.6:.1f} km/h (was {vmax_low*3.6:.1f}) lat.total={tel['lat']['total']}")
    check(tel["v_max"] < vmax_low - 0.3 or tel["d_free"] < 10, "v_max falls as latency grows")
    check(tel["v"] <= tel["v_max"] + 0.6, "car slowed to the tighter envelope")
    check(tel["mode"] != "MRM", "no MRM below the latency threshold")
    n = len(events)
    state.update(g2g=700.0)
    pump(3.0)
    check(has_event("MRM_START", n), "MRM when latency exceeds threshold")
    pump(4.0)
    check(tel["v"] < 0.05 and tel["mode"] == "SAFE_STOP", "MRM: controlled stop, SAFE_STOP")
    check(has_event("MRM_COMPLETE", n), "MRM_COMPLETE logged")
    state.update(g2g=120.0, throttle=0.0); pump(1.5)
    link.sendto(b"INJECT reset 1", link_addr); pump(0.5)
    check(has_event("VEHICLE_RESET", n), "vehicle reset to start after safe stop")
    check(arm(), "re-armed after latency recovered")
    state.update(throttle=1.0); pump(3.0)
    check(tel["v"] > 2, "driving again after re-arm")

# ---- link loss ------------------------------------------------------------
if args.scenario in ("all", "linkloss"):
    n = len(events)
    v_before = tel["v"]
    state.update(send_cmd=False)          # operator link cut
    t_cut = time.time()
    ok = False
    while time.time() - t_cut < 1.0:
        pump(0.02)
        if has_event("MRM_START", n) or tel.get("mode") == "MRM": ok = True; break
    check(ok, f"link loss -> MRM seen at the station {1000*(time.time()-t_cut):.0f} ms after the cut (vehicle threshold 300 ms + telemetry), from {v_before*3.6:.0f} km/h")
    pump(5.0)
    check(tel["v"] < 0.05, "stopped after link loss")
    check(tel["hazard"] is True, "hazard lights on")
    state.update(send_cmd=True, throttle=0.0); pump(1.0)
    check(arm(), "re-armed after link restored")

def fresh_start():
    """Stop, reset the vehicle to the start position, and re-arm."""
    state.update(throttle=0.0, brake=1.0, send_cmd=True, g2g=120.0)
    for _ in range(40):
        pump(0.25)
        if tel.get("v", 1) < 0.05 and tel.get("mode") != "MRM": break
    link.sendto(b"INJECT reset 1", link_addr); pump(0.5)
    state.update(brake=0.0); pump(0.3)
    return arm()

def wait_for(pred, timeout):
    end = time.time() + timeout
    while time.time() < end:
        pump(0.05)
        if pred(): return True
    return False

# ---- anticipation: the car remembers a dead zone and pre-tightens next time --
if args.scenario in ("all", "coverage"):
    n_cov = len(events)
    check(fresh_start(), "fresh start (coverage scenario)")
    state.update(zone=(0.0, 25.0, -80.0, 430.0), throttle=0.5)    # bad Wi-Fi on x 0..25 of the south straight
    wait_for(lambda: tel.get("x", -99) > 32 or tel.get("mode") == "MRM", 20.0)
    check(tel.get("cov_n", 0) > 3, f"connectivity map learned ({tel.get('cov_n')} cells)")
    state.update(throttle=0.0, brake=1.0)
    n = len(events)
    check(fresh_start(), "back to start, re-armed")
    state.update(throttle=0.5)
    seen = {"ant": None, "x": None, "used": 0, "total": 0}
    def ant_before_zone():
        L = tel.get("lat", {})
        if L.get("ant") == "coverage" and tel.get("x", 99) < 0:
            seen.update(ant="coverage", x=tel["x"], used=L.get("used"), total=L.get("total"))
            return True
        return tel.get("x", -99) > 0
    wait_for(ant_before_zone, 20.0)
    check(seen["ant"] == "coverage",
          f"envelope pre-tightened {(-seen['x']) if seen['x'] is not None else 0:.0f} m BEFORE the dead zone (plans with {seen['used']} ms, measured {seen['total']} ms)")
    check(wait_for(lambda: has_event("ANTICIPATION", n_cov), 3.0), "ANTICIPATION event recorded")
    state.update(zone=None, throttle=0.0, brake=1.0); pump(2.0)

# ---- two-operator handover (control room -> second station) ---------------
if args.scenario in ("all", "handover"):
    check(fresh_start(), "fresh start (handover scenario)")
    state.update(throttle=0.6); pump(3.0)
    n = len(events)
    link.sendto(b"HANDOVER test1 test3", link_addr); pump(0.5)
    check(has_event("HANDOVER_REJECTED", n) and tel.get("op") == "test1", "handover to a station without a live stream is rejected")
    state["second"] = {"throttle": 0.6, "brake": 0.0}; pump(0.5)
    v_at = tel.get("v", 0)
    link.sendto(b"HANDOVER test1 test2", link_addr)
    check(wait_for(lambda: tel.get("op") == "test2", 2.0), f"handover test1 -> test2 at {v_at*3.6:.0f} km/h")
    check(wait_for(lambda: has_event("HANDOVER", n), 2.0), "HANDOVER recorded")
    n2 = len(events)
    state["primary"] = False; pump(1.5)          # the first station goes silent: not in control any more
    check(tel.get("mode") in ("NORMAL", "LIMITED") and not has_event("MRM_START", n2),
          "first station silent after handover: no MRM (it is no longer in control)")
    state["second"] = {"throttle": 0.0, "brake": 1.0}
    check(wait_for(lambda: tel.get("v", 1) < 0.05, 8.0), "new operator brakes the car to a stop")
    state["second"] = None; state["primary"] = True; pump(0.5)

# ---- kill the video process during an MRM: the MRM completes regardless ----
if args.scenario in ("all", "video") and args.kill_cmd:
    import subprocess
    check(fresh_start(), "fresh start (video scenario)")
    state.update(throttle=1.0); pump(3.5)
    v0 = tel["v"]; n = len(events)
    state.update(send_cmd=False)                       # link cut -> MRM
    check(wait_for(lambda: has_event("MRM_START", n), 1.0), f"link cut at {v0*3.6:.0f} km/h -> MRM")
    log("killing tether-video mid-MRM:", args.kill_cmd)
    subprocess.Popen(args.kill_cmd, shell=True)
    check(wait_for(lambda: has_event("MRM_COMPLETE", n), 10.0), "MRM completed although the video process was killed")
    check(tel["v"] < 0.05 and tel["hazard"] is True, "stopped, hazards on")
    state.update(send_cmd=True)
    if args.slm:
        check(wait_for(lambda: tel.get("lat", {}).get("stale") is False, 5.0), "video timing back (SLM restarted tether-video)")

# ---- kill the envelope while driving: the MRM executor stops the car alone ---
if args.scenario in ("all", "envelope") and args.kill_env_cmd:
    import subprocess
    # Host load can cause a (fail-safe) link-loss stop before the kill; retry
    # until the car is really moving when the envelope dies.
    for attempt in range(3):
        check(fresh_start(), f"fresh start (envelope scenario, attempt {attempt + 1})")
        state.update(throttle=1.0); pump(3.5)
        if tel.get("v", 0) > 3.0 and tel.get("mode") in ("NORMAL", "LIMITED"): break
        log("car not moving under operator control (host stall?), retrying")
    v0 = tel["v"]; n = len(events)
    log(f"killing tether-envelope at {v0*3.6:.0f} km/h:", args.kill_env_cmd)
    subprocess.Popen(args.kill_env_cmd, shell=True)
    check(wait_for(lambda: any(e["type"] in ("MRM_START", "MRM_ESCALATED") and "envelope" in e["detail"] for e in events[n:]), 4.0),
          "envelope killed -> MRM executor starts a stop on its own")
    check(wait_for(lambda: tel.get("v", 1) < 0.05, 10.0), "stopped without the envelope")
    if args.slm:
        check(wait_for(lambda: has_event("ENVELOPE_START", n), 10.0), "envelope restarted (SLM)")
        state.update(throttle=0.0); pump(1.0)
        check(arm(), "operator re-armed on the restarted envelope")

check(not any(e["type"] in ("COLLISION", "GEOFENCE_BREACH") for e in events),
      "no collision and no geofence breach in the whole run (vehicle-side contact monitor)")
log(f"{len(events)} events received; {failures} failure(s)")
sys.exit(1 if failures else 0)
