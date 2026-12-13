# Security and safety audit (2026-12-10)

This file records an external review of Tether and the audit of every claim in it, before anything was fixed.

## Method

- Two independent audits verified each claim in the external review:
  - our own probes: C programs against `qnx/src/core`, live UDP packets to the host build of all seven processes, and the real `tether-verify`;
  - a separate auditor that was given the code and the claims, but not our conclusions.
- Both then hunted for new flaws of the same classes.
- The regulation citations were checked against the official StVFernLV text at gesetze-im-internet.de (`/stvfernlv/anlage_1.html`; BGBl. 2025 I Nr. 176).
- Fixes and their re-validation are listed at the end. Every fix has a test that fails without it.

## Verdicts on the review's claims

| # | Claim | Verdict | Evidence |
|---|---|---|---|
| 1 | Non-numeric input turns the limiter off: one `CMD 1 1 0 0 nan id` gives `v_max = NaN` and full throttle passes | **TRUE as a defect, and worse than stated. The exploit wording is overstated.** | `%lf` accepts `nan`/`inf`; the latency window filter `ms < 0 \|\| ms > 60000` lets NaN through; NaN comparisons are false, so the clamp passes the operator command. Live probes on the host build: 4 s of NaN commands took `v_max = nan`, mode NORMAL and 0 → 10.9 m/s with `src=OPERATOR`; a sustained stream reached **118 km/h**, beyond the 80 km/h cap, left the geofence, and produced **no latency MRM**, because `latency > 600 ms` is false for NaN. Also: `G2G nan` on the video path does the same; `throttle = nan` makes the vehicle state NaN permanently (MRM cannot recover); TEL then contains `nan`, which is invalid JSON, so the operator UI goes blind. **Overstated:** a *single* packet poisons `v_max` only intermittently (0–4 of ~23 frames; qsort with NaN is order-dependent), and `tether-link` uses a connected UDP socket, so packets from another source port are dropped by the kernel (verified). The attacker must spoof the station's address and port or control the station. The browser → station path filters non-finite values. |
| 2 | Link unauthenticated; browser clients choose their role; a mission client can raise the stop threshold to 5 s | **TRUE** | Plain UDP; `hello` takes any role; no Origin check. `INJECT lat_mrm 5000` and `INJECT cam_range 200` were accepted (`CONFIG: MRM latency threshold 5000 ms`, `camera range 200 m`), the second lifting `v_max` on open road from 62 to 80 km/h. |
| 3 | The car trusts client-reported latency; floor at RTT/2 | **PARTLY TRUE** | The uplink already adds a vehicle-measured RTT/2, but `op_delay` is additive, so a negative value (raw UDP) cancels it: probe `op_delay = -1e9` lowered the total 230 → 210 ms. Glass-to-glass is entirely browser-reported: probe `g2g = 0` lowered the total to 90 ms and raised `v_max`. |
| 4 | Hash chain accepts truncation and is not keyed | **TRUE** | `tether-verify` reported "chain intact" for a log truncated to 5 lines, for an **empty** log, and for a log with event 3 rewritten to "FORGED: nothing happened here" and every hash recomputed (plain SHA-256). |
| 5 | Stale counts (88 unit, 27 e2e; real 96 and 39); RESULTS overstates "never left the envelope" | **TRUE** | `make test`: 96 passed. Host e2e: 39 PASS. README and SUBMISSION still said 88/27. The RESULTS headline said "never left the envelope" above a table with 8.23 and 13.65 m/s max excess, which is allowed by the I3 tolerance but is not "never". |
| 6 | StVFernLV Annex 1 §2.6.1 requires an adapted speed at high latency | **TRUE** | §2.6.1: at high latency an adapted speed must be calculated and displayed. §2.6.3 defines it as the speed giving the same travel delay as a 0.2 s sum of glass-to-glass and control-command latency (the §2.6.4 table matches `v × 0.2 / t_sum`). §2.6.5: alert the driver when the sum exceeds 0.2 s. §3.3.2: the vehicle must reach a minimal-risk condition on its own. §3.11.3: secure and encrypt with open state-of-the-art standards ("for example TLS 1.3"), with certificates for mutual authentication. |

## New flaws found by the audit

| Sev. | Flaw | Reproduced |
|---|---|---|
| High | NaN/inf accepted on every numeric input (command, G2G, latency resource manager, INJECT); NaN vehicle state is unrecoverable; TEL emits invalid JSON | yes |
| High | Cross-station latency spoofing: g2g samples accepted from any operator client; spamming `g2g: 0` keeps the window fresh, so a dead camera no longer causes the video-loss MRM | code |
| High | Control hijack: operator ids chosen by the client; a second client using the controller's id gets its `cmd`/`arm`/`handover` relayed | yes |
| Medium | Geofence distance uses a straight ray only; turning into the boundary at full throttle breached it at 5.1 m/s | yes |
| Medium | Recorder dedupe uses client-supplied `src_pid`/`lseq`; a forged record with the envelope's pid suppressed later envelope events | yes |
| Medium | `ARM_REJECTED` per datagram with no rate limit fills the log (855 KB/10 s) and the event queue drops events silently | yes |
| Medium | No WebSocket authentication or Origin check: any web page the operator opens can act as mission | yes |
| Medium | Any datagram to the station's UDP ports redirects its link/video return address (commands go to the attacker; forged TEL/EVT/MAP reach the browsers) | yes |
| Low | JSON injection into TEL through the unescaped station id (needs spoofed UDP; the station sanitizes ids) | yes |
| Low | `/dev/tether/latency` created mode 0666; vehicle authorisation fails open when the kernel credential lookup fails | code |
| Low | IPC message length not checked; a new station id can evict the controller's slot (spurious link-loss MRM); `g_rtt` never expires | code |

Checked and clean: path traversal in the station's static file server; XSS in the mission, operator and trip-report pages (they use `textContent` or escaping); the ESP32 firmware rejects non-finite input.

## Fixes and re-validation

Every fix was re-validated with the same probes that confirmed the flaw. The probe holds the link key, the strongest attacker position (a compromised station). Unit tests that encode each attack are in `qnx/tests/test_core.c`; each was checked to fail on the unfixed code.

| Flaw | Fix | Re-validation (same probe, fixed build) |
|---|---|---|
| NaN/inf/negative input (claim 1 and the new NaN findings) | `isfinite` and range checks at every boundary (`tether-link` fields, `tether-video` G2G, latency observer, INJECT, envelope IPC). In the core, non-finite or negative delay gives `v_max = 0`, a non-finite operator command means stop, the vehicle model brakes instead of integrating NaN, and telemetry never prints a non-finite number | signed `CMD … nan`, `throttle = nan`, `G2G nan`, `op_delay = -1e9`: the command or sample is dropped, the car never moves, the stream goes stale and an MRM follows; no NaN in telemetry. Unit tests: 11 checks (`test_audit_nonfinite`) |
| Unauthenticated link (claim 2), return-address hijack, JSON injection | **TLS 1.3 only, with mutual certificates** from a private CA (`docs/PROTOCOL.md` 5.1): the vehicle presents CN `tether-vehicle`, and it accepts the station only if its certificate chains to the CA **and** names `tether-station`. This gives encryption, authentication and replay protection; every reconnect is a fresh handshake. Without its identity the process refuses to run. (An interim HMAC-SHA256 framing, section 4.1, was replaced by this.) Station ids are restricted to `[A-Za-z0-9_-]{1,15}` and JSON-escaped | correct station: TLSv1.3, TLS_AES_256_GCM_SHA384, both sides verified. Rogue-CA station: refused by the car ("unable to get local issuer certificate"). Right CA, wrong name: refused ("hostname mismatch"). The station refuses no cert, a rogue-CA cert, a wrong-CN cert and TLS 1.2. Missing key: `FATAL … refusing to run an unauthenticated link`. Quoted id rejected, TEL stays valid |
| Configuration loosening (claim 2) | `INJECT cam_range` and `lat_mrm` accepted only in the tightening direction (≤ defaults) | `CONFIG_REJECTED … (may tighten, never loosen)`, `v_max` unchanged |
| Client-reported latency (claim 3) | Car-measured floors: the command loop (the operator echoes the vehicle's timestamp), the **video loop** (the vehicle's timestamp travels in every camera frame and comes back with the operator's display report, 5.3), and the round trip. A negative `op_delay` is rejected. RTT expires after 2 s | a client reporting 0 ms lowers the total only to the car's own measurement (230 → 142 ms on localhost, where the real loop is 52 ms; `floor = "loop"`). **The floor is exactly as strong as what the car can measure; display latency at the operator cannot be measured by the car** |
| Hash chain truncation, unkeyed (claim 4), NUL junk, deletion | HMAC-SHA256 chain with a per-device key, an authenticated head record after every event, consecutive-seq check, NUL rejection. A recorder that finds a failed or deleted log preserves it and starts a new chain with a record of the failure | unit tests: truncated, emptied, re-hashed (plain SHA-256 and a different key), edited, NUL-junk and head-missing logs are all rejected (`test_hash_chain`) |
| Recorder event forgery/suppression | Only uid 1101 may append (QNX); dedupe uses the kernel's sender pid | code + secure-image run |
| ARM flood | `ARM_REJECTED` at most once per second with a suppressed count | code |
| Controller slot eviction, IPC length | The controlling station is never evicted; every IPC message is length-checked | code |
| Geofence curvature | Fence distance also along the current arc and along the tightest arc allowed at this speed, both directions | closed-loop unit test: parallel to the edge at 15 m/s, full left and full throttle, the car never leaves the area; **without the fix the same test leaves at 4.6 m/s**, matching the auditor's 5.1 m/s |
| `/dev/tether/latency` 0666, fail-open authorisation | Mode 0664, owner 1103, group 1102 (writers); on QNX the vehicle refuses actuation if the kernel cannot identify the sender | code + secure-image run |
| Stale counts and overstated claims (claim 5) | README/SUBMISSION counts regenerated from real runs; matrix wording changed to what I3 actually checks | this document and the regenerated README/RESULTS |
| Regulation (claim 6) | The StVFernLV Annex 1 §2.6.3 adapted speed is computed, **enforced** (`v_max = min(physics envelope, v_adapt)`) and displayed next to Tether's own limit; §2.6.5 alert when the sum exceeds 0.2 s | unit tests reproduce the official §2.6.4 table (80 → 64 km/h and 50 → 40 km/h at 0.25 s) |

### The open items, closed (second round)

| Item | Fix | Evidence |
|---|---|---|
| No encryption, no certificates (§3.11.3) | TLS 1.3 with mutual certificates on the link and video channels (above) | the probes above, plus the full suite on QNX over TLS (every handshake verified, 0 refused) |
| Replay window after a receiver restart | Gone: TLS records carry their own sequence numbers and every reconnect negotiates fresh keys | by construction (TLS 1.3); the HMAC replay probe no longer applies |
| ESP32 link unauthenticated | `V` packets carry HMAC-SHA256 bound to the ESP32's boot nonce, with strictly increasing seq derived from the wall clock, so they survive vehicle restarts (5.2). The firmware and simulator accept nothing else and stay in the 250 ms failsafe | real `tether-vehicle` → simulator: 146 packets accepted; after a vehicle restart, 294 with 0 dropped; wrong key: 0 accepted, failsafe engaged. On QNX: 2,282 authenticated packets. Simulator self-test 27/27 (bad MAC, old nonce after reboot, replayed seq) |
| Camera lying about its capture time | The car-measured video loop (5.3) floors glass-to-glass. A client cannot report a fresher vehicle timestamp than it has received | adversarial check (e): `g2g = 0` cannot go below the car-measured loop |
| Event queue dropped silently | Drops are counted and recorded as `EVENTS_DROPPED <n>` once space frees up | code |
| Not verified on QNX | Policy regenerated with `secpolgenerate` for the TLS code (link and video now need `random_t` for OpenSSL entropy and `io_sock_t` after dropping privileges), reviewed by `qnx/tests/secpol_review.py`, which enforces the vehicle-channel property mechanically, then enforced | see the QNX results in README "Tests and results" |

### Remaining limits (stated, not claimed)

- **Display latency** at the operator is bounded by the car-measured loops, not measured by the car directly. The video loop includes an extra car → camera leg, which is conservative.
- **The ESP32 firmware has not been compiled or run on a board** here. Its logic is verified by the 1:1 simulator and cross-checked against the OpenSSL CLI.
- **QEMU on a busy laptop is not a real-time platform**; delays under host load cause fail-safe stops (documented in README).

## Round 2 (2026-12-10): audit of the code added after round 1

A fresh independent auditor, given the code but not our conclusions, reviewed the TLS channel, the ESP32 authentication, the camera timestamp echo, the event-drop counter and the related tooling. Every finding was reproduced **on the real repository build** with our own harness before it was fixed, then re-validated with the same probe.

| Sev. | Finding | Reproduced (before) | Fix | Re-validated (after) |
|---|---|---|---|---|
| High | **H1** `EVENTS_DROPPED` made the recorder treat queued events as retry duplicates | 255 events queued during a recorder outage → **1** written, "45 dropped" | the recorder de-duplicates only an exact retry (same `lseq`) | 255 of 255 written plus an accurate drop record |
| High | **H2** car-measured floors were optional: a client omitting the echoes got no floor; G2G lines without frames kept the video-loss MRM from firing | echo omitted: total 546 → 95 ms, `v_max` 8.1 → 17.8 m/s | the command loop, the video loop (`vloop`, now its own window) and the RTT are **mandatory** for valid latency; missing ones mean no arming, or an MRM | echo omitted → MRM "latency unknown"; G2G without frames → MRM "operator video lost" |
| High | **H3** the station allowed 24-character ids and the vehicle truncated them to 15 | a *different* station id acted as controller (speed 1.4 → 2.9 m/s) | one grammar `[A-Za-z0-9_-]{1,15}` on both sides; reject, never truncate | the 17-character and dotted ids are rejected; no other id gains control |
| Medium | **M1** a non-controlling station's commands diluted the uplink window | controller 500 ms: total 597 → 96 ms, `v_max` 7.4 → 17.8 | only the controller's commands (or anyone's while unarmed) feed the latency windows; the station caps `cmd` at 100 Hz per client | the flood cannot lower the envelope (it ended in a fail-safe stop) |
| Medium | **M2** the ESP32 accepted delayed replays (`seq > last` only) | simulator: held-back valid packets, delivered after a 2 s jam, cleared the failsafe | freshness window against the ESP32's own clock; 64-bit seq | see the simulator self-test |
| Medium | **M3** station pre-authentication DoS (8 MB per socket before `hello`, unlimited TLS connections, plain HTTP on the LAN) | auditor: 60 sockets → 1.19 GB RSS; 10,201 idle TLS connections | 4 KiB before `hello`; TLS handshake timeout 5 s, 16 connections, 4 pending per IP; plain HTTP on 127.0.0.1 only | see the station checks |
| Medium | **M4** blocking handshake (per-byte timeout), no half-open detection, garbled partial writes | trickling peer stalled `tether-link` 32 s | non-blocking handshake with a 3 s overall deadline; TCP keepalive; 3 s receive timeout on the link; a partial write drops the connection; line > 8 KiB drops it | trickling peer cut off at ~3 s; the link keeps reconnecting |
| Low | L1 32-bit ESP32 seq wrapped in 81 days | computed | 64-bit seq | code |
| Low | L2 unauthenticated packets set the ESP32 reply address; a spoofed `S` could set the vehicle's nonce | auditor | the reply address is set only by MAC-valid packets; `S` packets are signed and the vehicle accepts a nonce only from a valid `S` | simulator self-test; code |
| Low | L3 nonce drawn before Wi-Fi | auditor (speculative) | drawn after Wi-Fi is up, mixed with `micros()` | code |
| Low | L4 a buffer full of complete lines counted as oversize | code | complete lines are consumed first | code |
| Low | L5 10-year certificates, no revocation | code | leaf 825 days, CA 5 years (revocation remains a stated limit) | code |
| Low | L6 `vehicle.key` group-readable | code | 0600 root (link and video load it before dropping privileges) | image build |
| Low | L7 `gen-pki.sh` chmod on any directory | code | only on a directory it created | code |
| Low | L8 `stop-qemu.sh` could signal a non-QEMU pid | auditor | signals a pid only after checking that it is a qemu-system process with Tether's forwarding rule | code |
| Low | L9 the policy review parsed one rule shape | auditor (speculative) | any vehicle-channel rule outside the understood forms now fails the review; the runtime check on the secure image remains the gate | `secpol_review.py` |

## Round 3 (2026-12-13): closing the listed limits

Limits that were listed honestly in the README and have since been closed in code. Each was tested on the host and in the QNX campaign.

| Was a limit | Now | Evidence |
|---|---|---|
| ESP32 firmware never compiled | compiles for `esp32:esp32:esp32` with `--warnings all`, 0 warnings; one real error fixed (HMAC API removed in mbedTLS 4); compiled in CI | `firmware` CI job; not flashed |
| Browser roles self-declared with one shared token; HTML pages not gated at all | one token per role; pages, APIs and the WebSocket `hello` accept only the right role's token; launcher on loopback or with the admin token | `tools/station-hardening-check.js` (role × token matrix) |
| MRM eased steering to straight | stop in lane: follows the road centreline at the car's lateral offset while that path is free, otherwise holds the arc the envelope checked | `test_core.c` (corner, straight, blocked lane, off-road) |
| Camera sensor delay only a constant | measured from the frame's capture time where the browser exposes it and added to glass-to-glass; constant kept as margin | hardening check; not yet seen on a real phone camera |
| No certificate revocation | CRL: `gen-pki.sh revoke|reissue|crl`; vehicle and station refuse a revoked peer; an expired CRL fails closed | `integration_host.sh` rogue stations 3 and 4; `station-tls-check.js` |
| Free space from the world model only | optional camera perception bounds the free distance (tighten only, ignored after 700 ms) | `test_core.c`; integration check (j) |
| Simulated vehicle only | shadow mode against a real car's GPS speed: would-limit / would-stop verdicts recorded in the hash chain, no actuation | `test_core.c`; integration check (k); no real drive yet |
