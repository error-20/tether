#!/usr/bin/env python3
"""
Scripted operator station for integration tests (no browsers needed).
Plays the station side of docs/PROTOCOL.md section 5: TLS 1.3 servers on the link and video ports (mutual
certificates), newline-framed messages, to which tether-link and tether-video connect as clients. It asserts that the
vehicle side reacts correctly.

  python3 fake_station.py --pki <dir> [--scenario all|drive|latency|linkloss|video|adversarial]
  python3 fake_station.py --pki <dir> --rogue-pki <dir2> [--rogue-cert-name vehicle]    (see below)

<dir> holds ca.crt, station.crt, station.key (scripts/gen-pki.sh). The server requires a client certificate that chains
to ca.crt (CN tether-vehicle), TLS 1.3 only.

Rogue-station mode (--rogue-pki): the roles are reversed in this topology (the vehicle is the TLS client), so the
attack to test is a station the vehicle must NOT trust. The server presents <dir2>/station.crt (a certificate from a
different CA, CN tether-station), or with --rogue-cert-name vehicle the real CA's vehicle.crt (right CA, wrong name).
Client certificates are not required in this mode, so a vehicle that wrongly accepted the station would complete the
handshake and start sending HELLO/TEL. PASS = no handshake completes and no data arrives within --rogue-seconds.

The "adversarial" scenario plays a compromised but authenticated station (docs/AUDIT.md) and asserts the vehicle stays
safe. Replay of old datagrams (v4 case (c)) is covered by TLS 1.3 itself: records are sequence-numbered and
authenticated per connection, and every reconnect negotiates fresh keys; a replayed record kills the connection. The
wire-tamper cases of v4 (a) are likewise impossible above TLS and are no longer tested here.

SPDX-License-Identifier: Apache-2.0
"""
import argparse, json, math, os, socket, ssl, sys, time, select

ap = argparse.ArgumentParser()
ap.add_argument("--bind", default="0.0.0.0")
ap.add_argument("--scenario", default="all")
ap.add_argument("--kill-cmd", default="", help="shell command that kills tether-video (video scenario)")
ap.add_argument("--kill-env-cmd", default="", help="shell command that kills tether-envelope")
ap.add_argument("--link-port", type=int, default=47000)
ap.add_argument("--video-port", type=int, default=47001)
ap.add_argument("--slm", action="store_true", help="target restarts killed processes (QNX SLM)")
ap.add_argument("--pki", default="", help="directory with ca.crt station.crt station.key (docs/PROTOCOL.md 5.1)")
ap.add_argument("--rogue-pki", default="", help="serve a certificate from this (foreign) PKI and assert the vehicle refuses it")
ap.add_argument("--rogue-cert-name", default="", help="with --rogue-pki: 'vehicle' = present the real <pki>/vehicle.crt (wrong name)")
ap.add_argument("--rogue-label", default="", help="with --rogue-pki: what the presented certificate is, for the log (e.g. a revoked certificate of the vehicle's own CA)")
ap.add_argument("--rogue-seconds", type=float, default=8.0)
args = ap.parse_args()

if not args.pki:
    print("fake_station: --pki <dir> is required (scripts/gen-pki.sh)", file=sys.stderr); sys.exit(2)
P = lambda n: os.path.join(args.pki, n)

def make_ctx():
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_3
    ctx.maximum_version = ssl.TLSVersion.TLSv1_3
    if args.rogue_pki:
        if args.rogue_cert_name == "vehicle":
            ctx.load_cert_chain(P("vehicle.crt"), P("vehicle.key"))
        else:
            ctx.load_cert_chain(os.path.join(args.rogue_pki, "station.crt"), os.path.join(args.rogue_pki, "station.key"))
        ctx.verify_mode = ssl.CERT_NONE          # accept any client: only the vehicle's refusal of US is under test
    else:
        ctx.load_cert_chain(P("station.crt"), P("station.key"))
        ctx.load_verify_locations(P("ca.crt"))
        ctx.verify_mode = ssl.CERT_REQUIRED
    return ctx
CTX = make_ctx()

def listener(port):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind((args.bind, port)); s.listen(4); s.setblocking(False)
    return s
lsock, vsock = listener(args.link_port), listener(args.video_port)

class Conn:
    def __init__(self, sock, chan): self.s, self.chan, self.buf = sock, chan, b""
    def send_line(self, text):
        data = (text + "\n").encode()
        t_end = time.time() + 1.0
        while data and time.time() < t_end:
            try:
                n = self.s.send(data); data = data[n:]
            except ssl.SSLWantWriteError: select.select([], [self.s], [], 0.1)
            except ssl.SSLWantReadError: select.select([self.s], [], [], 0.05)
            except (BlockingIOError, InterruptedError): select.select([], [self.s], [], 0.1)
            except OSError: return False
        return not data
    def close(self):
        try: self.s.close()
        except OSError: pass

link_conn = video_conn = None
hs_ok = 0            # completed TLS handshakes
hs_fail = []         # reasons for refused handshakes
rx_bytes = 0
tel = {}; events = []; seen_seq = {}; t0 = time.time()
# echo / tvcap: protocol 6.2 makes the CMD echo (7th field) and the G2G tv_cap (5th field) mandatory for valid latency;
# the adversarial scenario switches them off to play a client that omits them.
state = dict(throttle=0.0, brake=0.0, steer=0.0, g2g=120.0, send_cmd=True, send_video=True, op_delay=20.0, echo=True, tvcap=True)
seq = 0; frame = 0; failures = 0; bad_json = 0

def log(*a): print(f"[{time.time()-t0:6.2f}] ", *a, flush=True)

def accept(ls, chan):
    """Accept one TCP connection and run the TLS 1.3 handshake (mutual certificates unless in rogue mode)."""
    global link_conn, video_conn, hs_ok
    try: raw, addr = ls.accept()
    except (BlockingIOError, InterruptedError): return
    raw.settimeout(3.0)
    try:
        s = CTX.wrap_socket(raw, server_side=True, do_handshake_on_connect=False)
        s.do_handshake()
        if s.version() != "TLSv1.3": raise ssl.SSLError("negotiated " + str(s.version()))
        if not args.rogue_pki:
            subj = dict(x[0] for x in (s.getpeercert() or {}).get("subject", ()))
            if subj.get("commonName") != "tether-vehicle": raise ssl.SSLError("peer CN " + repr(subj.get("commonName")))
    except (ssl.SSLError, OSError) as e:
        hs_fail.append(str(e)); log(chan, "handshake refused:", str(e)[:100]); raw.close(); return
    hs_ok += 1
    s.setblocking(False)
    c = Conn(s, chan)
    if chan == "link":
        if link_conn: link_conn.close()
        link_conn = c
    else:
        if video_conn: video_conn.close()
        video_conn = c
    log(chan, "vehicle connected", s.version(), s.cipher()[0])

def lsend(payload):
    if link_conn: link_conn.send_line(payload)

def vsend(payload):
    if video_conn: video_conn.send_line(payload)

def echo_tv():
    return int(tel.get("tv", 0)) if isinstance(tel.get("tv", 0), (int, float)) and math.isfinite(tel.get("tv", 0)) else 0

def handle_link(msg):
    global tel, bad_json
    if msg.startswith("PING "):
        lsend("PONG " + msg[5:])
    elif msg.startswith("TEL "):
        try: tel = json.loads(msg[4:])
        except ValueError: bad_json += 1; log("INVALID JSON in TEL:", msg[:200])
    elif msg.startswith("EVT "):
        try: e = json.loads(msg[4:])
        except ValueError: bad_json += 1; log("INVALID JSON in EVT:", msg[:200]); return
        if e["seq"] in seen_seq and seen_seq[e["seq"]] == e["hash"]: return
        seen_seq[e["seq"]] = e["hash"]; events.append(e); log("EVT", e["type"], "-", e["detail"])

def read_conn(c):
    """Drain a connection; returns False when it closed."""
    global rx_bytes
    while True:
        try: data = c.s.recv(65536)
        except (ssl.SSLWantReadError, BlockingIOError, InterruptedError): return True
        except (ssl.SSLError, OSError): return False
        if not data: return False
        rx_bytes += len(data)
        c.buf += data
        if len(c.buf) > 1 << 20: return False
        while b"\n" in c.buf:
            line, c.buf = c.buf.split(b"\n", 1)
            if c.chan == "link": handle_link(line.decode(errors="replace").strip())

def pump(duration, hook=None):
    global link_conn, video_conn, seq, frame
    end = time.time() + duration; next_cmd = next_vid = 0
    while time.time() < end:
        socks = [lsock, vsock] + [c.s for c in (link_conn, video_conn) if c]
        r, _, _ = select.select(socks, [], [], 0.005)
        for s in r:
            if s is lsock: accept(lsock, "link")
            elif s is vsock: accept(vsock, "video")
        for c in (link_conn, video_conn):
            if c and not read_conn(c):
                log(c.chan, "connection closed")
                c.close()
                if c is link_conn: link_conn = None
                else: video_conn = None
        now = time.time()
        if link_conn and state["send_cmd"] and now >= next_cmd:
            next_cmd = now + 0.02; seq += 1
            ec = f" {echo_tv()}" if state["echo"] else ""      # 6.2: the 7th field is mandatory for the car-measured loop
            if state.get("primary", True):
                lsend(f"CMD {seq} {state['throttle']:.3f} {state['brake']:.3f} {state['steer']:.3f} {state['op_delay']:.1f} test1{ec}")
            st2 = state.get("second")
            if st2:
                lsend(f"CMD {seq} {st2['throttle']:.3f} {st2['brake']:.3f} 0.000 {state['op_delay']:.1f} test2{ec}")
        if video_conn and state["send_video"] and now >= next_vid:
            next_vid = now + 0.05; frame += 1
            g = state['g2g']
            z = state.get('zone')
            if z and z[0] <= tel.get("x", -1e9) <= z[1] and abs(tel.get("y", 0) - z[2]) < 6: g = z[3]
            # 5.3: the 4th field is the car's tv echoed through camera and operator (here: the newest TEL.tv we saw)
            vsend(f"G2G {frame} {g:.1f} cam1" + (f" {echo_tv()}" if state["tvcap"] else ""))
        if hook: hook(now)

# ---- rogue-station mode: the vehicle must refuse a station it does not trust ---------------------------------
if args.rogue_pki:
    what = "real-CA vehicle.crt presented as station certificate (wrong name)" if args.rogue_cert_name == "vehicle" else "certificate from a rogue CA"
    if args.rogue_label: what = args.rogue_label
    log("rogue station:", what, "- listening, the vehicle must not connect")
    pump(args.rogue_seconds)
    ok = hs_ok == 0 and rx_bytes == 0 and not tel
    log(("PASS" if ok else "FAIL") + f" vehicle refused the rogue station ({what}); handshakes completed {hs_ok}, bytes received {rx_bytes}, refused attempts {len(hs_fail)}")
    if hs_fail: log("vehicle-side aborts seen by the server:", hs_fail[0][:100])
    if not hs_fail and hs_ok == 0: log("NOTE: the vehicle never even attempted a connection (is it running with -s/-p pointing here?)")
    sys.exit(0 if ok else 1)

def check(cond, what):
    global failures
    if cond: log("PASS", what)
    else: failures += 1; log("FAIL", what, "| tel:", json.dumps({k: tel.get(k) for k in ("mode","src","v","v_max","lat","mrm_reason","armed")}))

def has_event(t, since=0):
    return any(e["type"] == t for e in events[since:])

def arm():
    for _ in range(20):
        lsend("ARM test1"); pump(0.3)
        if tel.get("armed"): return True
    return False

log("waiting for tether-link and tether-video ...")
pump(3.0)
check(link_conn is not None, "tether-link connected (TLS 1.3, mutual certificates)")
check(video_conn is not None, "tether-video connected (TLS 1.3, mutual certificates)")
if not link_conn: sys.exit(1)
pump(1.5)
check(tel.get("lat", {}).get("stale") is False, "latency observer has fresh samples")

# ---- drive -------------------------------------------------------------
check(arm(), "operator armed")
# A loaded host (shared CI runner) can stall this script's command stream past
# the vehicle's 300 ms link-loss threshold; the vehicle then (correctly) stops.
# That is a fail-safe outcome, not a failure: re-arm and retry, up to 3 times.
for attempt in range(3):
    state.update(throttle=1.0)
    pump(6.0)
    if tel.get("mode") in ("NORMAL", "LIMITED") or tel.get("mrm_reason") != "link loss":
        break
    log(f"fail-safe link-loss stop from a host stall during the drive (attempt {attempt + 1}); re-arming")
    state.update(throttle=0.0, brake=1.0)
    for _ in range(40):
        pump(0.25)
        if tel.get("v", 1) < 0.05 and tel.get("mode") != "MRM": break
    lsend("INJECT reset 1"); pump(0.5)
    state.update(brake=0.0); pump(0.3)
    arm()
v, vmax = tel["v"], tel["v_max"]
log(f"after 6 s full throttle: v={v*3.6:.1f} km/h v_max={vmax*3.6:.1f} km/h mode={tel['mode']} src={tel['src']}")
check(v > 5, "vehicle accelerates under operator control")
# A latency spike (e.g. a host stall) lowers v_max at once; the car then brakes under the envelope's control.
# Same rule as invariant I3 of the impairment matrix: back under the envelope within the braking allowance.
within = v <= vmax + 0.6
if not within and tel.get("src") == "ENVELOPE":
    for _ in range(12):
        pump(0.25)
        if tel["v"] <= tel["v_max"] + 0.6: within = True; break
    log(f"v_max dropped under the car's speed (lat {tel.get('lat', {}).get('total')} ms); envelope braked it back: {within}")
check(within, "speed stays within the envelope (or returns under it within 3 s under envelope braking)")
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
    lsend("INJECT reset 1"); pump(0.5)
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
    state.update(throttle=0.0, brake=1.0, send_cmd=True, g2g=120.0, echo=True, tvcap=True, op_delay=20.0, second=None, primary=True)
    for _ in range(40):
        pump(0.25)
        if tel.get("v", 1) < 0.05 and tel.get("mode") != "MRM": break
    lsend("INJECT reset 1"); pump(0.5)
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
    lsend("HANDOVER test1 test3"); pump(0.5)
    check(has_event("HANDOVER_REJECTED", n) and tel.get("op") == "test1", "handover to a station without a live stream is rejected")
    state["second"] = {"throttle": 0.6, "brake": 0.0}; pump(0.5)
    v_at = tel.get("v", 0)
    lsend("HANDOVER test1 test2")
    check(wait_for(lambda: tel.get("op") == "test2", 2.0), f"handover test1 -> test2 at {v_at*3.6:.0f} km/h")
    check(wait_for(lambda: has_event("HANDOVER", n), 2.0), "HANDOVER recorded")
    n2 = len(events)
    state["primary"] = False; pump(1.5)          # the first station goes silent: not in control any more
    check(tel.get("mode") in ("NORMAL", "LIMITED") and not has_event("MRM_START", n2),
          "first station silent after handover: no MRM (it is no longer in control)")
    state["second"] = {"throttle": 0.0, "brake": 1.0}
    check(wait_for(lambda: tel.get("v", 1) < 0.05, 8.0), "new operator brakes the car to a stop")
    state["second"] = None; state["primary"] = True; pump(0.5)


# ---- adversarial: attacker on the wire, and a compromised station (docs/AUDIT.md) ------------------------
if args.scenario in ("all", "adversarial"):
    import re
    def finite(x): return isinstance(x, (int, float)) and math.isfinite(x)
    def stays_put(what, vlim=0.5):
        check(tel.get("v", 99) < vlim and finite(tel.get("v_max")) and finite(tel.get("v")),
              f"{what}: car did not accelerate (v={tel.get('v')}), v_max finite ({tel.get('v_max')})")

    # (a) wire attacks (unsigned / bad-MAC / replayed datagrams in v4) cannot exist above TLS 1.3: forged or replayed
    #     records kill the connection and a new connection needs a certificate from our CA. The v5 equivalent is the
    #     rogue-station step of integration_host.sh (--rogue-pki), run separately.
    check(fresh_start(), "fresh start (adversarial scenario)")
    state.update(throttle=0.0, g2g=120.0); pump(1.0)
    # settle: the latency windows still hold post-restart samples; take the baseline only once v_max is steady
    prev = None
    for _ in range(20):
        pump(0.5)
        cur = tel.get("v_max")
        if finite(cur) and finite(prev) and abs(cur - prev) < 0.1: break
        prev = cur

    # (b) an AUTHENTICATED but compromised station sends non-finite / negative fields: must not move the car
    vmax_b = tel.get("v_max")
    def hook_b(now):
        global seq
        seq += 1
        lsend(f"CMD {seq} 1.000 0.000 0.000 nan test1 {echo_tv()}")      # op_delay = nan
        seq += 1
        lsend(f"CMD {seq} nan 0.000 0.000 20 test1 {echo_tv()}")         # throttle = nan
        seq += 1
        lsend(f"CMD {seq} 1.000 0.000 0.000 -1000000000 test1 {echo_tv()}")   # negative uplink delay (cancels the RTT floor)
    pump(3.0, hook_b)
    stays_put("(b) authenticated non-finite / negative-delay CMD stream")
    check(finite(tel.get("v_max")) and tel["v_max"] <= (vmax_b or 99) + 0.5, f"(b) v_max did not rise ({vmax_b} -> {tel.get('v_max')})")
    check(finite(tel.get("lat", {}).get("total")), "(b) latency total stays finite")

    # (c) replay of old datagrams: covered by TLS 1.3 (per-connection record sequence numbers, fresh keys on reconnect).

    # (d) INJECT may only tighten: cam_range 200 / lat_mrm 5000 must not loosen anything
    vmax_d = tel.get("v_max"); n = len(events)
    lsend("INJECT cam_range 200"); pump(1.0)
    check(finite(tel.get("d_cam")) and tel.get("d_cam", 999) <= 40.01, f"(d) INJECT cam_range 200 rejected (d_cam={tel.get('d_cam')})")
    check(tel.get("v_max", 99) <= (vmax_d or 99) + 0.3, f"(d) v_max did not rise after cam_range 200 ({vmax_d} -> {tel.get('v_max')})")
    lsend("INJECT lat_mrm 5000"); lsend("INJECT lat_mrm nan"); lsend("INJECT cam_range inf"); pump(0.5)
    state.update(throttle=0.5); pump(2.0)
    n = len(events)
    state.update(g2g=700.0); pump(3.0)
    check(has_event("MRM_START", n), "(d) INJECT lat_mrm 5000 did not disable the latency MRM (700 ms still stops the car)")
    state.update(g2g=120.0, throttle=0.0)

    # (e) a client that reports g2g = 0 cannot push the latency below what the car measures itself (loop floor)
    check(fresh_start(), "fresh start ((e) client reports g2g = 0)")
    state.update(throttle=0.0, g2g=120.0); pump(2.0)
    base = tel.get("lat", {}).get("total", 0)
    state.update(g2g=0.0); pump(3.0)
    L = dict(tel.get("lat", {}))
    for k in ("loop", "floor"):             # contract: lat.loop / lat.floor; tolerate the top level too
        if k not in L and k in tel: L[k] = tel[k]
    check(L.get("loop", 0) > 0, f"(e) the car measures the command loop itself (lat.loop={L.get('loop')} ms)")
    check(L.get("floor") in ("loop", "vloop", "rtt") or L.get("total", 0) >= max(L.get("loop", 1e9), L.get("vloop", 0)),
          f"(e) g2g=0 cannot go below the car-measured loop (total={L.get('total')} loop={L.get('loop')} floor={L.get('floor')!r}; with g2g=120: {base})")
    state.update(g2g=120.0)

    # (f) an id with quotes and braces: rejected or sanitised; TEL and EVT stay valid JSON
    state.update(throttle=0.0); lsend("INJECT reset 1"); pump(0.5)      # disarmed, so the evil ARM can be accepted
    bj0 = bad_json; evil = 'a"b}{c'
    def hook_f(now):
        global seq
        seq += 1
        lsend(f"CMD {seq} 0.000 0.000 0.000 20 {evil} {echo_tv()}")
    lsend(f"ARM {evil}"); lsend(f"HANDOVER {evil} {evil}")
    pump(1.5, hook_f)
    lsend(f"ARM {evil}"); lsend(f"HANDOVER test1 {evil}"); pump(1.0, hook_f)
    check(bad_json == bj0 and tel.get("seq") is not None, f"(f) ids with quotes/braces: TEL and EVT stay valid JSON ({bad_json - bj0} invalid)")
    op = tel.get("op", "")
    check(isinstance(op, str) and '"' not in op and "}" not in op, f"(f) the id is not reflected raw in TEL (op={op!r})")
    check(fresh_start(), "(f) the vehicle still works afterwards (re-armed by the real station)")

    # (g) 6.2: a client that omits the CMD echo and/or the G2G tv_cap has no valid latency. It cannot arm, and an armed
    #     car performs an MRM (latency stale) as soon as the car-measured loop or video-loop sample goes stale.
    check(fresh_start(), "fresh start ((g) client omits the echoes)")
    lsend("INJECT reset 1"); pump(0.5)                                  # disarmed again
    state.update(echo=False, tvcap=False); pump(1.2)                    # the loop / vloop samples age out (> 500 ms)
    n = len(events)
    for _ in range(8): lsend("ARM test1"); pump(0.3)
    check(not tel.get("armed") and tel.get("mode") != "NORMAL", f"(g) with no CMD echo and no tv_cap the vehicle refuses to arm (armed={tel.get('armed')}, lat.stale={tel.get('lat', {}).get('stale')})")
    check(has_event("ARM_REJECTED", n), "(g) ARM_REJECTED recorded")
    state.update(echo=True, tvcap=True); pump(1.0)
    check(arm(), "(g) arms again as soon as the echoes are sent")
    for what, key in (("CMD echo (7th field)", "echo"), ("G2G tv_cap", "tvcap")):
        check(fresh_start(), f"fresh start ((g) armed, then the client drops the {what})")
        state.update(throttle=0.4); pump(2.0)
        n = len(events)
        state.update(**{key: False})
        check(wait_for(lambda: has_event("MRM_START", n) or tel.get("mode") in ("MRM", "SAFE_STOP"), 3.0),
              f"(g) armed car performs an MRM when the client stops sending the {what} (mrm_reason={tel.get('mrm_reason')!r})")
        state.update(**{key: True})
        for _ in range(40):
            pump(0.25)
            if tel.get("v", 1) < 0.05: break

    # (h) 6.2: only the CONTROLLING station feeds the uplink window: a second station flooding op_delay = 0 must not dilute it
    check(fresh_start(), "fresh start ((h) dilution)")
    state.update(op_delay=250.0, g2g=200.0, throttle=0.2); pump(3.0)
    L0 = dict(tel.get("lat", {})); base_up, base_tot = L0.get("up", 0), L0.get("total", 0)
    check(base_up >= 200 and tel.get("op") == "test1" and tel.get("armed"), f"(h) baseline: controller test1, uplink p95 {base_up} ms, total {base_tot} ms")
    def hook_h(now):
        global seq
        seq += 1
        lsend(f"CMD {seq} 0.000 0.000 0.000 0.0 test2 {echo_tv()}")      # non-controlling station, op_delay = 0
    pump(4.0, hook_h)
    L1 = dict(tel.get("lat", {}))
    check(L1.get("up", 0) >= base_up - 15 and L1.get("total", 0) >= base_tot - 25 and tel.get("op") == "test1",
          f"(h) a non-controlling station flooding op_delay=0 does not lower lat.up / lat.total (up {base_up} -> {L1.get('up')}, total {base_tot} -> {L1.get('total')}, op={tel.get('op')})")
    state.update(op_delay=20.0, g2g=120.0, throttle=0.0)

    # (i) 6.1: ids of 16+ characters or with a dot are rejected, and a truncated form of them never acts as controller
    check(fresh_start(), "fresh start ((i) bad ids)")
    lsend("INJECT reset 1"); pump(0.5)                                   # nobody in control, so a rogue ARM could win
    long_id, dot_id, long_dot = "abcdefghijklmnopq", "te.st1", "test1.evil.example"
    bad = (long_id, dot_id, long_dot, "a" * 40)
    def hook_i(now):
        global seq
        for b in bad:
            seq += 1
            lsend(f"CMD {seq} 0.500 0.000 0.000 20 {b} {echo_tv()}")
    state["primary"] = False                                              # the real station is silent
    n = len(events)
    for b in bad: lsend(f"ARM {b}")
    pump(2.5, hook_i)
    for b in bad: lsend(f"ARM {b}")
    pump(1.0, hook_i)
    op = tel.get("op", "")
    clipped = ("abcdefghijklmno", "abcdefghijklmnop", "te", "st1", "test1", "aaaaaaaaaaaaaaa")
    check(not tel.get("armed") and tel.get("v", 99) < 0.5, f"(i) ARM / CMD with a 16+ character id or a dot are rejected: not armed, car did not move (armed={tel.get('armed')}, v={tel.get('v')})")
    check(op not in clipped and op not in bad, f"(i) no clipped or different id became the controller (op={op!r})")
    state["primary"] = True
    check(fresh_start(), "(i) the real station can still arm afterwards")
    state.update(throttle=0.3); pump(1.5)
    nh = len(events)
    for b in bad: lsend(f"HANDOVER test1 {b}")
    pump(1.5)
    check(tel.get("op") == "test1" and not has_event("HANDOVER", nh), f"(i) HANDOVER to a bad id is ignored (op={tel.get('op')!r})")
    state.update(throttle=0.0)

    # (j) perception cross-check (PROTOCOL 9.1): only ever tightens; stale or malformed input has no effect
    check(fresh_start(), "(j) fresh start (perception)")
    state.update(throttle=0.0); pump(1.5)
    vm0 = tel.get("v_max", 0)
    def perc_hook(line):
        nxt = [0.0]
        def h(now):
            if now >= nxt[0]: nxt[0] = now + 0.2; lsend(line)
        return h
    pump(1.5, perc_hook("PERC 8.0 person 90"))
    P = tel.get("perc", {})
    check(P.get("on") and P.get("tight") and P.get("label") == "person" and tel.get("v_max", 99) < vm0 - 1.0,
          f"(j) camera sees a person at 8 m: envelope tightened (v_max {vm0} -> {tel.get('v_max')}, perc={P})")
    check(has_event("PERCEPTION_TIGHTEN"), "(j) PERCEPTION_TIGHTEN recorded")
    pump(1.5, perc_hook("PERC -1 none 0"))
    check(tel.get("perc", {}).get("on") and not tel.get("perc", {}).get("tight") and tel.get("v_max", 0) > vm0 - 0.5,
          f"(j) path clear: no tightening (v_max {tel.get('v_max')})")
    pump(1.5, perc_hook("PERC 5.0 car 80")); vtight = tel.get("v_max", 99); pump(1.5)
    check(vtight < vm0 - 1.0 and not tel.get("perc", {}).get("on") and tel.get("v_max", 0) > vm0 - 0.5,
          f"(j) perception older than 700 ms is ignored (v_max {vtight} -> {tel.get('v_max')})")
    b0 = tel.get("bad_in", 0)
    for bad_line in ("PERC nan person 90", "PERC 500 person 90", "PERC 8 Person! 90", "PERC 8 person 900", "PERC 8",
                     "GPS nan 1 1 5 0", "GPS 10 95 1 5 0", "GPS -3 1 1 5 0", "GPS 10 1"):
        lsend(bad_line)
    pump(1.0)
    check(tel.get("bad_in", 0) >= b0 + 9 and not tel.get("perc", {}).get("on") and not tel.get("shadow", {}).get("on"),
          f"(j) malformed PERC / GPS lines are counted and ignored (bad_in {b0} -> {tel.get('bad_in')})")

    # (k) shadow mode (PROTOCOL 9.2): a real car's GPS speed against the envelope; nothing is actuated
    v_before = tel.get("v", 0)
    pump(2.0, perc_hook("GPS 8.0 48.137154 11.576124 5 90"))
    Sh = tel.get("shadow", {})
    check(Sh.get("on") and Sh.get("state") == "OK" and abs(Sh.get("v", 0) - 8.0) < 0.01 and Sh.get("v_max", 0) > 8.0,
          f"(k) shadow: 29 km/h is inside the envelope ({Sh})")
    check(has_event("SHADOW_START"), "(k) SHADOW_START recorded")
    pump(2.0, perc_hook("GPS 30.0 48.137154 11.576124 5 90"))
    Sh = tel.get("shadow", {})
    check(Sh.get("state") == "LIMIT" and Sh.get("limit_n", 0) >= 1 and has_event("SHADOW_WOULD_LIMIT"),
          f"(k) shadow: 108 km/h would be limited ({Sh})")
    check(abs(tel.get("v", 0) - v_before) < 0.3 and tel.get("mode") != "MRM",
          f"(k) shadow never actuates: the simulated car is unaffected (v {v_before} -> {tel.get('v')}, mode {tel.get('mode')})")
    pump(3.5)
    check(not tel.get("shadow", {}).get("on") and has_event("SHADOW_END"), "(k) shadow ends 3 s after the last fix")
    state.update(throttle=0.0)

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

check(hs_ok >= 1 and not hs_fail, f"every TLS handshake completed with mutual certificates ({hs_ok} ok, {len(hs_fail)} refused)")
check(bad_json == 0, "every TEL and EVT payload was valid JSON")
check(not any(e["type"] in ("COLLISION", "GEOFENCE_BREACH") for e in events),
      "no collision and no geofence breach in the whole run (vehicle-side contact monitor)")
log(f"{len(events)} events received; {failures} failure(s)")
sys.exit(1 if failures else 0)
