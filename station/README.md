# TETHER operator station

Node 18+, **no npm dependencies**. Carries video, commands and telemetry between the people (iPad, phone, TV) and the vehicle (QNX, or `tools/mock-vehicle.js`). Wire format: `docs/PROTOCOL.md` (section 5 for the vehicle link).

## Run

```
sh scripts/gen-pki.sh                   # once: creates <repo>/pki (CA, station and vehicle certificates, esp32.key; gitignored, never overwritten)
node station/server.js                  # HTTPS :8443, HTTP 127.0.0.1:8080 (loopback only), TLS 1.3 link :47000, TLS 1.3 video :47001
node tools/mock-vehicle.js              # optional: fake vehicle (TLS client, same PKI), no QNX needed
```

Flags: `--https-port 8443 --http-port 8080 --link-port 47000 --video-port 47001 --bind 0.0.0.0 --http-bind 127.0.0.1 --pki <dir> --token <hex>` (`--udp-link` / `--udp-video` are accepted as old names of `--link-port` / `--video-port`; the vehicle channels are TCP/TLS now).

## Security (docs/PROTOCOL.md section 4, docs/AUDIT.md)

* **Link authentication (protocol v5).** The vehicle channels are TLS 1.3 only, with mutual certificates from the private CA in `--pki` (`ca.crt`, `station.crt`, `station.key`). The station requires a client certificate that chains to the CA and has CN `tether-vehicle`; anything else is refused before a byte is parsed (counted in `auth_rej`). Messages are newline-framed (lines over 64 KiB drop the connection), one connection per channel, and a new authenticated connection replaces the old one. The `status` message carries `tls` (protocol, cipher, peer CN). Without a usable PKI the vehicle link stays disabled and the log says so. `node tools/station-tls-check.js --pki <dir> --rogue-pki <dir2> --link <port>` proves the refusals (no certificate, rogue CA, wrong CN, TLS 1.2).
* **Browser access.** The station creates a random session token at start-up (or takes `--token`) and writes it to `station/.token` (mode 600, gitignored). Open the URLs it prints: they end in `?k=<token>`. The pages remember the token and keep it in links between pages; the `hello` message must carry it, otherwise the socket is closed with code 4401. `/api/events` and `/api/report` need the token as well (`?k=`). A WebSocket whose `Origin` is not the page's own host is refused, and a connected id cannot be reused by another client (`id in use`).
* **Latency.** The camera page puts the newest TEL `tv` in every frame header and the operator page returns it with each displayed frame (`g2g` message field `tv`); the station forwards `G2G <frame> <g2g> <cam> <tv_cap>`, so the car also times the video loop itself (PROTOCOL 5.3). The operator page echoes the newest TEL `tv` in every command so the car can time the whole loop itself; the station accepts `g2g` only from the operator in control. `tools/autodrive.js` and `tools/impairment-matrix.js` read the token from `station/.token` (or `--token`).
* **Regulatory view.** The operator and mission pages show `v_adapt` (StVFernLV Annex 1 section 2.6.3) next to `v_max`, the latency sum, and the section 2.6.5 alert when it exceeds 200 ms.
* **Plain HTTP is loopback-only (protocol 6.4).** The HTTP server binds to `127.0.0.1` by default (`--http-bind <addr>` overrides it, e.g. `--http-bind 0.0.0.0`, which exposes an unencrypted token-bearing page to the LAN; do not). **LAN devices (iPad, phones, TV) must use HTTPS on 8443, or `lan-proxy.js` on 9443.** The laptop itself can use `http://localhost:8080`.
* **Id grammar (6.1).** Station ids are `[A-Za-z0-9_-]{1,15}` everywhere (`hello` id, `handover` target, `g2g` camera id). The station refuses anything else with `{type:"error", error:"bad id"}` (a bad `hello` id also closes the socket, code 4400); it never clips or rewrites an id. The pages sanitise their own ids (`?id=`) to this grammar.
* **Resource limits (6.4).** Vehicle TLS servers: handshake timeout 5 s, at most 16 connections, at most 4 not-yet-authenticated connections per source IP. HTTPS: handshake timeout 5 s. WebSocket: a socket may send at most 4 KiB before its authenticated `hello` (more closes it, code 1009, so a 7 MB frame never gets buffered), an unauthenticated socket is closed after 5 s, and `cmd` is capped at 100 per second per client (excess dropped, counted in `counters.cmd_rate`; a normal 50 Hz stream is untouched). `node tools/station-hardening-check.js --http-port <p> --link-port <p> [--pid <pid>]` probes all of these.
If `8080` is taken (WSL's `wslrelay` often owns `127.0.0.1:8080`), pass `--http-port 8090`.

On start it prints the LAN URLs (with the session token). The first run generates a self-signed certificate in `station/certs/` with `openssl` (Git for Windows ships one) for every LAN IP; it regenerates if your IPs change.
**Every device must accept the certificate once**: open the `https://` URL, "Advanced", "Proceed". Phone camera and iPad tilt sensors only work over HTTPS (or `localhost`).

| Page | Device | URL |
|---|---|---|
| `operator.html` | iPad, landscape | `https://<laptop-ip>:8443/operator.html` (`?id=ipad1`) |
| `camera.html` | phone (rear camera) | `https://<laptop-ip>:8443/camera.html` (`?id=phone1&fps=20&q=0.6`) |
| `mission.html` | TV / laptop | `https://<laptop-ip>:8443/mission.html` |
| `index.html` | any | landing page |

## With QNX in QEMU on WSL2 (the Tether setup)

QNX in QEMU reaches the station at `10.0.2.2`, which is the WSL host, so **run the station inside WSL**. The laptop's own browser reaches it at `https://localhost:8443` (WSL forwards localhost). Phones and the iPad on Wi-Fi can only reach the Windows LAN address, so also run, **on Windows**:

```
node station/lan-proxy.js          # Windows LAN :9443  ->  WSL :8443, no admin needed
```

Then use `https://<windows-lan-ip>:9443/...?k=<token>` on the phone and iPad (the token is in the station output and in `station/.token`). Allow Node on *Private* networks when Windows asks. Running in WSL, the station adds the Windows LAN addresses to its certificate automatically (or pass `--san ip1,ip2`).

## Driving

* **ARM / TAKE CONTROL** after the vehicle is stopped and the link is healthy.
* Tilt: tap *Enable tilt* (iOS asks for motion permission), hold the iPad like a wheel, tap *Center wheel*. If steering is mirrored, add `?inv=1`.
* Pedals: multi-touch, higher touch = more pedal. Keyboard: W/S or arrows, A/D, Space = brake, Enter = ARM, C = center wheel. Gamepad: left stick, RT/LT (or A/B), Start = ARM.
* No camera? The operator shows a **SYNTHETIC VIEW** rendered from telemetry and the map. To keep the real latency path with no phone, open `camera.html?auto=synth` in a laptop tab: it streams a synthetic camera over the same WebSocket path. Keep that tab visible (browsers throttle hidden tabs).

## Impairment (mission page)

Delay, jitter and loss are **really applied** by the station to camera frames going to operators and to operator ARM/CMD/HANDOVER messages going to the vehicle. Because the delay is real, the measured glass-to-glass time and `op_delay_ms` already contain it (no double counting); the UI shows it separately as **INJECTED**. Presets: Wi-Fi good, Degraded, Walking away (16 s ramp), Link cut (100 % loss). The camera range slider sends `INJECT cam_range <m>` to the vehicle.

## Files

`server.js` (HTTP/S + RFC 6455 WebSocket + TLS 1.3 vehicle bridge), `public/common.js` (WS, clock sync, synthetic view, map renderer), `public/{operator,camera,mission,index}.html`, `../tools/mock-vehicle.js`.

## Anticipation, connectivity map and trip report (v2)

* The vehicle sends `COV` (learned connectivity grid, every 2 s). The station relays it as `{type:"cov"}` and caches the last one for late joiners. `mission.html` draws it as a translucent green-to-red heatmap on the map ("learned connectivity map (vehicle memory)").
* `lat.used` (the delay the envelope actually used) is the dashed amber line in the mission latency chart, and "used" in the operator latency panel. When `lat.ant` is `trend` or `coverage` the chart shades the span and both pages show an **ANTICIPATING** badge (coverage: dead zone ahead, +ms; trend: latency rising).
* `GET /api/events?k=<token>` returns the cached events (last 1000) as JSON; `GET /api/report?k=<token>` returns a printable trip report generated live from them (`tools/trip-report.js`). The mission page has a **Trip report** button. Station-cached events cannot prove the hash chain, so the live report says so; for a verified report run `node tools/trip-report.js events.log --key recorder.key --head events.head -o report.html` on the recorder log (keyed HMAC chain, consecutive seq, authenticated head: detects truncation, an empty log and rehashing). Without `--key` it prints "unkeyed structural check only - authenticity NOT verified".
* `tools/mock-vehicle.js` emits the v2 fields and `COV`, with a synthetic dead zone on the right-hand straight (learned on the first lap, anticipated on the second).
