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

## 4. Protocol v4: authenticated link, car-side latency, regulatory fields (audit fixes, docs/AUDIT.md)

### 4.1 HMAC on every UDP datagram (both directions, link and video)

- **Key:** 32 random bytes, stored as 64 hex characters (first token of the file).
  - Station: `--link-key <file>`, default `<repo>/link.key`.
  - QNX: `/data/tether/link.key`, mode 0640, group 1102 (link and video).
  - `scripts/gen-link-key.sh` creates it; `link.key` is gitignored.
  - With no key, both sides refuse to run the link: no commands are accepted.
- **Wire:** `<payload> |H <seq> <mac>`. The trailer is the last ` |H ` in the datagram.
- **MAC:** `mac = lowercase hex of the first 16 bytes of HMAC-SHA256(key, chan + "\n" + seq + "\n" + payload)`.
- **Channels (`chan`):** `S>V:link`, `V>S:link`, `S>V:video`, `V>S:video`. A packet authenticated for one direction or channel is rejected on any other (no reflection, no cross-channel replay).
- **seq:** decimal uint64, strictly increasing per sender and channel. The sender starts at `wall_ms * 1000` at start-up and increments by 1 per datagram. The receiver accepts a datagram only if its MAC is valid **and** `seq > last_accepted_seq` for that channel, then stores it.
- **Failures:** a datagram with a missing or bad trailer is dropped without being parsed and counted (TEL `auth_rej`). The station updates its link/video return address **only** from an authenticated datagram.

### 4.2 Car-side latency (no longer trusting the client alone)

- TEL gains `"tv"`: the vehicle's monotonic time in ms.
- **Echo:** the operator page sends `echo` in every `cmd` (the `tv` of the newest TEL it has displayed; 0 if none). The station forwards it as an optional 7th field: `CMD <seq> <thr> <brk> <steer> <op_delay_ms> <station_id> <echo_tv>`.
- **Loop measurement:** `tether-link` computes `loop = now_tv - echo_tv` (accepted only if 0 ≤ loop ≤ 10 000 ms). This is the full vehicle → station → operator → station → vehicle loop, measured on the car's clock, and it goes to the latency observer.
- **Floor:** the envelope uses `total = max(g2g_p95 + up_p95, loop_p95, rtt)` (+ camera and actuation constants), so a client reporting 0 ms cannot go below what the car measures itself.
- **Uplink:** `op_delay` must be finite and ≥ 0, otherwise the command is dropped.
- TEL `lat` gains `loop` (p95 ms) and `floor` (`"loop"`, `"rtt"` or `""` when the client values were higher).
- **g2g source:** the station accepts g2g only from the controlling operator (`tel.op`), or from any authenticated operator while nobody is in control.

### 4.3 StVFernLV Annex 1 fields

- `lat_sum`: measured glass-to-glass plus command latency in ms (§2.1.2, §2.2.2).
- `lat_alert`: `lat_sum > 200` (§2.6.5: the driver must be alerted).
- `v_adapt`: the §2.6.3 adapted speed in m/s, i.e. the speed that gives the same travel delay as a 0.2 s sum. Tether's reading: relative to the permitted maximum (`v_cap`), so `v_adapt = v_cap × 0.2 / (lat_sum / 1000)` when `lat_sum > 200`, else `v_cap`. The envelope enforces `v_max = min(physics envelope, v_adapt)`, and both are displayed. This is our interpretation of "zulässige relative Höchstgeschwindigkeit"; the regulation gives the method in words and a table (§2.6.4), not a formula.

### 4.4 Browser access

- **Token:** the station generates a session token (or takes `--token`) and writes it to `station/.token` (gitignored). Pages take it from `?k=<token>` and remember it. `hello` must carry `token`; otherwise the station closes the socket (code 4401).
- **Origin:** if the WebSocket `Origin` header does not match the `Host` the page was served from, the handshake is refused.
- **Ids:** unique per role. A `hello` with an id already connected for that role is refused (`{type:"error", error:"id in use"}`).

### 4.5 Vehicle-side configuration: only in the safe direction

`INJECT cam_range` accepts only values ≤ the profile default (40 m), and `INJECT lat_mrm` only ≤ the default (600 ms). They can tighten the envelope but never loosen it. `mrm`, `reset` and `disarm` are unchanged (`reset`/`disarm` only at standstill).

### 4.6 Recorder

- **Keyed chain:** each line's hash is `HMAC-SHA256(recorder_key, body)`. The key is `/data/tether/keys/recorder.key` (directory mode 0700, owned by the recorder). It is provisioned per image by `build-image.sh`, because in the secure image the recorder may not open `/dev/urandom`.
- **Head file:** `<log>.head` (for example `events.log.head`) holds `seq hash hmac(key, "head|" + seq + "|" + hash)` and is rewritten after every event.
- **Verification:** `tether-verify -k <key> -H <head> <log>` checks the chain from seq 1 with consecutive seq, the keyed hashes, and that the last line matches the authenticated head, which detects truncation, empty logs and rehashing.
- **Write access:** only uid 1101 (envelope, MRM) may append events. Dedupe uses the kernel-supplied sender pid, never a client field.

## 5. Protocol v5: TLS 1.3 with mutual certificates, ESP32 nonce, video echo

Section 5 supersedes the HMAC framing of 4.1 for the link and video channels.

### 5.1 Link and video channels

- **Transport:** TLS 1.3 only (minimum and maximum version 1.3) over TCP. The station is the TLS server on TCP 47000 (link) and 47001 (video). `tether-link` and `tether-video` are TLS clients, outbound only, so they work through the QEMU NAT. This meets StVFernLV Annex 1 §3.11.3: an open, state-of-the-art standard, TLS 1.3, with certificates for mutual authentication.
- **PKI:** a private CA ("Tether Operations CA", EC P-256). `scripts/gen-pki.sh` writes `<repo>/pki/` (gitignored):

  | File | Contents |
  |---|---|
  | `ca.crt`, `ca.key` | the CA (keep the CA key offline in a real deployment) |
  | `station.crt`, `station.key` | CN and SAN DNS `tether-station` |
  | `vehicle.crt`, `vehicle.key` | CN `tether-vehicle` |
  | `esp32.key` | 64 hex characters |

- **Station side:** requires a client certificate that chains to the CA **and** has CN `tether-vehicle`. A handshake without one fails, and nothing is parsed. CLI: `--pki <dir>`, default `<repo>/pki`.
- **Vehicle side:** verifies that the station's certificate chains to the CA and matches the host name `tether-station` (`SSL_set1_host`). The vehicle's files are `/data/tether/keys/ca.crt`, `vehicle.crt` and `vehicle.key` (the key is mode 0640, group 1102), and `build-image.sh` copies them from `<repo>/pki`.
  - C CLI for `tether-link` and `tether-video`: `-A ca.crt -C vehicle.crt -K vehicle.key -N tether-station`. These are the defaults.
  - With no certificates, the process refuses to run.
- **Framing:** one message per line (`\n`-terminated, at most 8 KiB), with the same vocabulary as before (`HELLO`, `PING`/`PONG`, `TEL`, `MAP`, `EVT`, `COV`, `CMD`, `ARM`, `HANDOVER`, `INJECT`, `G2G`) and no HMAC trailer. TLS provides confidentiality, integrity and replay protection; each reconnect is a fresh handshake with fresh keys, which closes the restart replay window.
- **Connections:** one per channel. A new authenticated connection replaces the old one (the vehicle restarted). The vehicle reconnects every second while disconnected.

### 5.2 Physical car (ESP32): HMAC with an ESP32 nonce

- **ESP32 → vehicle:** `S <seq_echo> <rssi_dbm> <battery_mv> <nonce>`, sent to any sender (harmless status). `nonce` is 8 hex characters, drawn at ESP32 boot with `esp_random()`.
- **Vehicle → ESP32:** `V <seq> <v_mps> <steer_rad> <hazard> <src> |E <nonce> <mac>`, where `mac` = the first 16 bytes, hex, of `HMAC-SHA256(esp32_key, "V\n" + nonce + "\n" + "V <seq> <v_mps> <steer_rad> <hazard> <src>")`.
- **ESP32 acceptance:** a `V` packet is accepted only if the nonce is the ESP32's current nonce, the MAC is valid and `seq` > the last accepted seq. Otherwise it is dropped, so the 250 ms failsafe keeps running.
- **Bootstrap:** until the vehicle has learned the nonce from an `S` packet, it sends with nonce `00000000`; the ESP32 rejects those but answers with `S`. After an ESP32 reboot the nonce changes, so captured packets are useless.
- **Keys:** vehicle `-E /data/tether/keys/esp32.key`; firmware `TETHER_ESP32_KEY` in `config.h`, which must be the same 64 hex characters.

### 5.3 Video timestamp echo (car-measured video loop)

- The camera page puts the newest `tel.tv` it has seen into every frame header (`"tv"`).
- The operator page reports it with each displayed frame (`g2g` message field `tv`).
- The station forwards `G2G <frame> <g2g_ms> <cam> <tv_cap>`.
- `tether-video` computes `now_tv - tv_cap`, accepted only if it is between 0 and 10 000 ms. This is the loop car → camera → operator display → car measured on the car's own clock, and it goes into the latency observer's car-measured loop window.
- A client cannot report a fresher `tv` than it has received, so this cannot be understated below the real network path. It overestimates glass-to-glass by the car → camera leg, which is conservative.

### 5.4 Event queue

`evq` counts every event it has to drop when full. As soon as space frees up, it records `EVENTS_DROPPED <n>`, so a gap in the evidence is itself recorded, never silent.

## 6. Protocol v6: round-2 audit fixes

### 6.1 One id grammar

Station ids are `[A-Za-z0-9_-]{1,15}` everywhere. The station refuses other ids in `hello` (it does not clip them). The vehicle rejects them (it does not truncate them).

### 6.2 Car-measured latency is mandatory

- **Validity:** latency is valid only if **all** of these are fresh (younger than `lat_stale_ms` = 500 ms):
  - g2g and uplink samples;
  - the **command loop** (CMD echo, path `loop`);
  - the **video loop** (G2G `tv_cap`, path `vloop`);
  - the **round trip** (PONG, path `rtt`).
- **Consequence:** a client that omits the echoes has no valid latency, so it cannot arm, and while armed it triggers the latency-stale MRM.
- **Total:** `total = max(g2g_p95 + up_p95, loop_p95, vloop_p95, rtt)`.
- **Controller only:** only the controlling station's commands (or any station's while nobody is in control) feed the uplink and loop windows.

### 6.3 ESP32 (supersedes parts of 5.2)

- **seq:** 64-bit decimal, the vehicle's wall-clock time in 20 ms units, so it never wraps in practice.
- **Freshness:** the ESP32 expects `seq` to advance with its own clock (50 per second). It accepts a packet only if `seq > last_seq` **and** `seq >= last_seq + (now_ms - last_ms)/20 - 15`. That rejects anything more than about 300 ms behind real time, including packets delayed past a failsafe.
- **Signed status:** `S <seq_echo> <rssi> <mv> <nonce> |E <mac>` with `mac` = the first 16 bytes, hex, of `HMAC-SHA256(key, "S\n" + "S <seq_echo> <rssi> <mv> <nonce>")`. The vehicle accepts a nonce only from an authenticated `S`.
- **Reply address:** the ESP32 sets it only from packets whose MAC verifies with its current nonce or the bootstrap nonce `00000000`.
- **Nonce:** drawn after Wi-Fi is up, mixing `esp_random()` and `micros()`.

### 6.4 Transport robustness

- **Vehicle TLS:**
  - the handshake has a hard deadline of 3 s overall, not per byte;
  - TCP keepalive (idle 5 s, interval 2 s, 3 probes);
  - the link drops and reconnects if nothing is received for 3 s (PONGs arrive every 100 ms);
  - a partial write drops the connection, so frames are never garbled;
  - buffered complete lines are consumed before more data is read;
  - a line longer than 8 KiB drops the connection.
- **Station:**
  - TLS `handshakeTimeout` 5 s, `maxConnections` 16 per server, at most 4 pending per IP;
  - WebSocket frames before `hello` are capped at 4 KiB;
  - unauthenticated sockets are closed after 5 s;
  - `cmd` from one client is capped at 100 Hz;
  - the plain-HTTP server binds to 127.0.0.1 only (LAN clients use HTTPS).
