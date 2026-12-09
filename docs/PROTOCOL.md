# Tether wire protocol

Three parties:

- **Vehicle (QNX 8.0 in QEMU)**: processes `tether-link` (commands, telemetry) and `tether-video` (video timing). Both are **UDP clients**: they send first, and the station replies to the source address of the last packet it received. This works through QEMU user-mode NAT.
- **Station server** (`station/server.js`, Node, no npm dependencies): HTTPS + WebSocket server for the browsers, and a UDP server for the vehicle.
- **Browsers**: `operator.html` (iPad), `camera.html` (phone), `mission.html` (TV).

All times are milliseconds. "Station clock" = `Date.now()`-style milliseconds on the station server, which every browser syncs to.

## 1. UDP: vehicle ↔ station

ASCII, one message per datagram, tokens separated by single spaces. JSON payloads are compact (no newlines).

### tether-link → station UDP port 47000

| Message | Rate | Meaning |
|---|---|---|
| `HELLO link 1` | 1 Hz | Registers the link. |
| `PING <seq> <t_vehicle_ms>` | 10 Hz | The station replies at once with `PONG <seq> <t_vehicle_ms>`. The vehicle measures the station↔vehicle RTT. |
| `TEL <json>` | 20 Hz | Telemetry (see below). |
| `MAP <json>` | 0.2 Hz and right after HELLO | Static world: road, geofence, obstacles. |
| `EVT <json>` | on event | One recorder event: `{"seq":12,"t":123456,"type":"MRM_START","detail":"latency 812 ms > 600 ms","hash":"ab12…"}` |

### station → tether-link (to the source address of its last packet)

| Message | Meaning |
|---|---|
| `PONG <seq> <t_vehicle_ms>` | Echo of PING. |
| `CMD <seq> <throttle> <brake> <steer> <op_delay_ms> <station_id>` | Operator command. throttle and brake in 0..1, steer in -1..1 (negative = left). `op_delay_ms` = (station receive time − operator send time, both in station clock) + any injected delay. `station_id` is a short token without spaces, e.g. `ipad1`. |
| `ARM <station_id>` | The operator asks to take control or re-arm after an MRM. The vehicle accepts only when stopped and the link is healthy. |
| `HANDOVER <from_id> <to_id>` | Hand control to another operator station (M6). |
| `INJECT <key> <value>` | Test hooks, e.g. `INJECT cam_range 40`. Optional. |

### tether-video → station UDP port 47001

| Message | Rate | Meaning |
|---|---|---|
| `HELLO video 1` | 2 Hz | Registers the video process. |

### station → tether-video

| Message | Meaning |
|---|---|
| `G2G <frame_id> <g2g_ms> <camera_id>` | One displayed frame: glass-to-glass latency as measured by the operator page, plus any injected delay. Send one per frame displayed. |

If the station hears no `HELLO video` for 2 s it reports `video_up=false`, and the same for link.

### Telemetry JSON (`TEL`)

```json
{
  "t": 123456789,          "x": 12.3, "y": -4.5, "hdg": 1.57,
  "v": 8.2, "a": -1.0, "steer": 0.1,
  "v_max": 11.4, "v_cap": 22.22,
  "mode": "NORMAL",         "src": "OPERATOR", "hazard": false,
  "lat": {"g2g": 180, "up": 40, "total": 270, "p95": 310, "age": 30, "stale": false},
  "d_free": 55.0, "d_cam": 60.0, "d_obs": 80.0, "d_fence": 140.0,
  "clamp": true, "in_fence": true, "op": "ipad1",
  "cmd_age": 20, "armed": true, "mrm_reason": "", "seq": 9123
}
```

- `mode`: `DISARMED` (no operator), `NORMAL`, `LIMITED` (envelope below the cap), `MRM` (minimal risk maneuver running), `SAFE_STOP` (MRM finished, waiting for ARM).
- `src`: who is writing actuator commands right now: `OPERATOR` (the operator command passes through the envelope unchanged), `ENVELOPE` (the envelope clamped it), `MRM`.
- `v`, `v_max`, `v_cap` in m/s. `hdg` in radians, 0 = +x, counter-clockwise. `x`, `y` in metres.
- `lat.total` is the measured p95-based total delay (see README).
- **Anticipation (v2).** `lat` also carries:
  - `trend`: slope of the measured total over the last second, in ms per second
  - `pred`: the total predicted 0.5 s ahead from the trend (never below `total`)
  - `ahead`: latency remembered in the vehicle's connectivity map at the point the car reaches in about 2 s (0 if that cell is unknown)
  - `used`: the delay the envelope actually used, i.e. max(total, pred, ahead), capped at total + 400 ms
  - `ant`: the reason for anticipation, one of `""` (none), `"trend"` or `"coverage"`
- `cov_n` (top level): number of connectivity-map cells learned so far.

### Connectivity map (`COV`, v2)

`tether-link` → station every 2 s: `COV <json>`

```json
{"cell":10,"x0":-200,"y0":-120,"w":40,"h":24,"v":[0,0,183,...]}
```

`v` is row-major (`v[iy*w+ix]`, cell centre `x0+(ix+0.5)*cell`, `y0+(iy+0.5)*cell`). Each value is the learned latency in ms (EWMA of the measured total delay while the car was in that cell); 0 means unknown. The station relays it to browsers as `{type:"cov", ...}` and caches the last one for late joiners. The vehicle uses this map to anticipate dead zones ahead (`lat.ahead`).

### Map JSON (`MAP`)

```json
{
  "road": [[x,y],[x,y],...],         "road_width": 7.0,  "closed": true,
  "fence": [[x,y],...],
  "obstacles": [{"x":..,"y":..,"r":1.5,"label":"parked car"}],
  "start": {"x":0,"y":0,"hdg":0}
}
```

### Collisions (v3)

TEL carries `collisions` (count since boot). The envelope checks every 10 ms whether the car's footprint (a 1.0 m radius disc) touches an obstacle, or whether the car is outside the approved area. Each new contact is recorded as `EVT {"type":"COLLISION", ...}` or `GEOFENCE_BREACH`. A correct system never produces either.

## 1b. UDP: QNX vehicle → physical RC car (ESP32), optional

`tether-vehicle -e <esp32-ip>[:4210]` mirrors the simulated vehicle to a physical car at 50 Hz. QNX stays the safety unit; the ESP32 only executes.

| Message | Meaning |
|---|---|
| `V <seq> <v_mps> <steer_rad> <hazard 0/1> <src>` | Target speed in m/s of the simulated car (0 to 22.2), front wheel angle in rad (positive = left, ±0.55), hazard lights, and who is in control (`OPERATOR`, `ENVELOPE`, `MRM`, `NONE`). |

ESP32 → QNX (to the source address, optional, 10 Hz): `S <seq_echo> <rssi_dbm> <battery_mv>`.

The ESP32 maps `v_mps` to motor duty with a configurable scale (default: 22.2 m/s sim speed = 100 % duty, capped at 60 %), maps `steer_rad` to the servo angle, and blinks its LEDs when `hazard` is 1. **Its own failsafe:** if no `V` packet arrives for 250 ms, motor off and brake. So the car stops even if QNX, the laptop or the Wi-Fi dies.

## 2. WebSocket: browsers ↔ station (`wss://<host>:8443/ws`)

Text frames are JSON. Every message has `type`.

### browser → station

| type | fields | from |
|---|---|---|
| `hello` | `role` (`operator` \| `camera` \| `mission`), `id` | all |
| `sync` | `c` (client `performance.now()`) | all; reply `{type:"sync", c, s}` with `s` = station clock. Clients estimate offset = s − (c_send + c_recv)/2 and keep the sample with the lowest RTT out of the last 20. |
| `cmd` | `seq, throttle, brake, steer, t` (`t` = send time in station clock) | operator, 50 Hz |
| `arm` | | operator |
| `handover` | `to` | operator |
| `g2g` | `frame, g2g, cam` | operator, one per displayed frame |
| `impair` | `delay_ms, jitter_ms, loss_pct` | mission (test panel) |

Binary frames from a **camera**: `[uint32 big-endian header length][header JSON UTF-8][JPEG bytes]`, header `{"frame":123,"t_cap":<station clock ms>,"cam":"phone1","w":640,"h":360}`. The station relays the same binary to every operator (after any injected delay).

### station → browser

| type | meaning |
|---|---|
| `sync` | Clock-sync reply. |
| `tel` | The vehicle `TEL` JSON with `type:"tel"` added. |
| `map` | The vehicle `MAP` JSON. |
| `evt` | One recorder event. |
| `status` | `{link_up, video_up, rtt_ms, cameras:[...], operators:[...], impair:{...}}` at 2 Hz. |

## 3. Glass-to-glass measurement

1. The camera page grabs a frame from its `<video>` element and stamps `t_cap` in station clock.
2. The station relays it to the operator.
3. The operator page decodes it, draws it, and in the next `requestAnimationFrame` computes `g2g = now_station − t_cap`.
4. The operator sends `g2g` to the station, which adds any injected delay and forwards `G2G` to `tether-video` on QNX.
5. `tether-video` writes the sample to the QNX resource manager `/dev/tether/latency`.

The camera sensor and capture pipeline delay before `t_cap` is not measured; it adds a constant (typically tens of ms) that the vehicle config covers with `t_camera_ms`.

Command uplink: `tether-link` writes `op_delay_ms + RTT/2` as an uplink sample to `/dev/tether/latency`.
