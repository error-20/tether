# TETHER physical car kit (ESP32)

QNX `tether-vehicle` mirrors the simulated car's speed, steering and hazard state to a real RC car at 50 Hz (`docs/PROTOCOL.md`, section 1b). When Tether's envelope slows the sim car or an MRM stops it, the real car slows and stops too. The ESP32 only executes; it has its own 250 ms failsafe, so the car stops even if QNX, the laptop or the Wi-Fi dies.

```
operator -> station -> QNX tether-vehicle --V packets (UDP 4210, 50 Hz)--> ESP32 --> motor driver --> wheels
                              ^                                           |  S packets (rssi, battery, 10 Hz)
phone on the car --camera frames--> station --> operator <----------------+
```

**Status: NOT TESTED ON HARDWARE.** Everything here was written without a board. What *was* verified: `tools/esp32-sim.js --selftest` (a 1:1 JS port of the firmware logic, 41 checks incl. the 250 ms failsafe, the HMAC/nonce/replay rejection, the freshness window against delayed replay after a jam, signed `S` packets and the reply-address rule) and the `road.html` page. The sketch **compiles cleanly** (no warnings, `--warnings all`) in CI (job `firmware`, section 4b), but its HMAC/PSA path, Wi-Fi and motor outputs have never run on a board; the bring-up checklist below is designed to find such problems safely.

Files: `esp32-rc/esp32-rc.ino` (sketch), `esp32-rc/config.h` (all settings), `../tools/esp32-sim.js` (twin), `../station/public/road.html` (TV road view).

## 1. Rehearse without hardware

```
node tools/esp32-sim.js --selftest                 # logic + failsafe assertions
node tools/esp32-sim.js --port 4210 --csv car.csv  # acts like the car: live duty / servo / failsafe line
```
Then run QNX `tether-vehicle -e <laptop-ip>` (QEMU: the guest reaches the host via `10.0.2.2`, so `-e 10.0.2.2` works for a simulator on the same PC). The simulator reads its constants from `config.h`, so calibration carries over.

## 2. Bill of materials (approx., India, 2025 prices)

| Part | Option A: hack an RC car | Option B: kit | Approx. Rs |
|---|---|---|---|
| ESP32 DevKit V1 (30 or 38 pin, CP2102/CH340) | yes | yes | 450-600 |
| Motor driver: TB6612FNG module (preferred) or L298N | yes | yes | 150-250 / 120-200 |
| Servo SG90 / MG90S (steering) | only if the car has none | yes | 120-250 |
| 2WD/4WD smart-car chassis (2 gear motors, caster) with a servo bracket, or a cheap 1:16 Wi-Fi/2.4 GHz toy car | donor car | chassis Rs 500-900 | 400-1200 |
| Battery: 2S 18650 holder + 2 cells (~2200 mAh) or 2S LiPo 7.4 V | yes | yes | 500-900 |
| Buck converter LM2596 / MP1584 set to 5.0 V (servo + ESP32 VIN) | yes | yes | 80-150 |
| Resistors 100k + 33k (battery sense), 2 x 330R (LEDs), 2 red/amber LEDs | optional | optional | 20 |
| 1000 uF 16 V capacitor across motor supply, jumper wires, switch, breadboard / perfboard | yes | yes | 150 |
| Phone + clamp/mount (the camera) | yes | yes | owned |
| **Total** | | | **~Rs 1800-3200** |

## 3. Build options

### A. Hack an existing RC car
Fastest if you already have a toy car (the cheap Rs 800-1500 kind with a drive motor and a steering motor or servo).
1. Open the car. Cut or unplug the **receiver board**; keep the battery, the drive motor and the steering motor/servo.
2. The drive motor goes to the driver's channel A output. Measure the motor's stall current; toy motors under 1 A work with a TB6612 (1.2 A cont.), bigger ones use L298N.
3. Steering:
   - Servo-steered car: servo signal to GPIO18, servo red to the 5 V buck, brown to GND. Use the servo as in section 5.
   - Toy car with a **DC steering motor + spring return** (most cheap cars): wire it to the driver's channel B and uncomment `#define STEER_DC` in `config.h`. The car steers full left/right while `|steer| > 0.12 rad`, centre otherwise.
4. Power: the car's battery supplies the driver (VM); a buck converter makes 5 V for the ESP32 VIN and servo. If the original battery is 3.7 V, use a boost/2S pack instead; the driver needs more than 5 V for decent torque.

### B. ESP32 car kit
A 2WD chassis with a caster wheel plus a servo for a steered front axle, or (simplest, no servo) a 2WD differential-drive chassis wired with both motors on channel A in parallel and the front steering omitted (`SERVO` not connected). Steering will then not be mirrored, but speed/brake/hazard are; fine for the failsafe demo.

## 4. Wiring (default pins from `config.h`)

Power rule: **never power the servo or motors from the ESP32 3V3 pin.** Motors from the battery through the driver, servo and ESP32 from the 5 V buck. All grounds common.

```
 2S battery 7.4 V ----[switch]----+------------------------> driver VM (motor supply)
                                  +--[1000uF]--GND
                                  +--> BUCK (set 5.0 V) ----+--> ESP32 VIN (5 V pin)
                                                            +--> servo RED
 GND (battery, buck, driver, ESP32, servo) all tied together
```

### TB6612FNG (preferred)
```
 ESP32            TB6612FNG
 GPIO25  -------> PWMA
 GPIO26  -------> AIN1
 GPIO27  -------> AIN2
 GPIO14  -------> STBY        (or tie STBY to 3V3 and set PIN_MOT_STBY -1)
 3V3     -------> VCC         (logic)
 GND     -------> GND
                  VM  <---- battery +
                  AO1/AO2 --> drive motor
 (steer DC motor, STEER_DC only)
 GPIO13 -> PWMB, GPIO32 -> BIN1, GPIO33 -> BIN2;  BO1/BO2 -> steering motor
```
### L298N (same logical wiring)
```
 GPIO25 -> ENA (remove the ENA jumper)   GPIO26 -> IN1   GPIO27 -> IN2
 OUT1/OUT2 -> drive motor     +12V terminal <- battery +     GND <- common
 (steer DC) GPIO13 -> ENB, GPIO32 -> IN3, GPIO33 -> IN4, OUT3/OUT4 -> steering motor
```
L298N drops about 2 V, so a 2S pack gives the motor only about 5.4 V; fine for toy motors. Its 5 V jumper may feed the ESP32 only if VM is 7-12 V; the buck is safer.

### Servo, LEDs, battery sense
```
 GPIO18 -> servo signal (orange)       servo red -> 5 V buck       servo brown -> GND
 GPIO15 --330R--LED--GND   (left hazard)      GPIO4 --330R--LED--GND   (right hazard)
 onboard LED GPIO2: solid = linked, blinking = hazard or failsafe

 battery +  --[100k]--+--[33k]-- GND         tap -> GPIO34   (8.4 V -> 2.08 V). BATT_DIV_RATIO = 4.03
```
GPIO34 is input-only ADC1 and is safe with Wi-Fi on. Set `PIN_BATT -1` to skip it.
GPIO12/GPIO0/GPIO2 are boot-strapping pins: keep the driver inputs off them (the defaults do; the onboard LED on GPIO2 is fine).

## 4b. Build (command line, compiled in CI)

Compiled with `arduino-cli` 1.6.0 and the Espressif **esp32 core 4.0.0** (mbedTLS 4: the HMAC uses the PSA API; the sketch also keeps the `mbedtls_md_hmac` path for core 2.x/3.x, which was **not** compiled here). Only core libraries are used (`WiFi`, `WiFiUdp`, mbedTLS), so no `arduino-cli lib install` is needed.

```
arduino-cli config init
arduino-cli config add board_manager.additional_urls https://espressif.github.io/arduino-esp32/package_esp32_index.json
arduino-cli core update-index
arduino-cli core install esp32:esp32@4.0.0        # large download (several GB of toolchains)
arduino-cli compile --fqbn esp32:esp32:esp32 --warnings all hardware/esp32-rc
```
Result: 990079 bytes of flash (75 % of 1310720), 50724 bytes of RAM (15 %), 0 warnings. The `STEER_DC` variant (uncommented in `config.h`) also compiles with 0 warnings.

Flash (after putting your Wi-Fi settings and key in `config.h`, section 5b):
```
arduino-cli board list
arduino-cli upload -p <port> --fqbn esp32:esp32:esp32 hardware/esp32-rc     # e.g. COM5 or /dev/ttyUSB0
```
CI (`.github/workflows/ci.yml`, job `firmware`) only **compiles** the sketch with the placeholder key. Flashing a physical car and running the bring-up checklist (section 9) is your step; nothing here has run on real hardware.

## 5. Flashing (Arduino IDE)

1. Install Arduino IDE 2.x. File > Preferences > Additional boards manager URLs:
   `https://espressif.github.io/arduino-esp32/package_esp32_index.json`
2. Tools > Board > Boards Manager > install **esp32 by Espressif** (compiled against 4.0.0; the sketch has code paths for 2.x and 3.x too, untested).
3. Open `hardware/esp32-rc/esp32-rc.ino` (keep `config.h` beside it). Tools > Board: **ESP32 Dev Module**. Edit `WIFI_SSID` / `WIFI_PASS` (2.4 GHz only; phone hotspot works and is a good isolated test network).
4. Wheels off the ground (section 8). Select the COM port, Upload. If upload stalls, hold BOOT while "Connecting...".
5. Open the Serial Monitor at 115200. You should see `Wi-Fi OK, car IP = 192.168.x.y`. Note that IP. If the Wi-Fi is not found within 12 s the car starts its own AP **TETHER-CAR** (password `tether-car`, IP 192.168.4.1; join it from the laptop).
6. Every 500 ms a status line prints, e.g. `rx=812 50Hz drop=0 bad=0 gapmax=24ms | v=6.0 st=+0.30 | duty= 27% drive servo=106 hz=0 | linked | rssi=-48 batt=7900mV`. Before the first packet it says `FAILSAFE`.

Give the car a fixed IP (DHCP reservation on the router) so you do not edit the QNX config each time.

## 5b. Key provisioning (protocol v5 and v6, docs/PROTOCOL.md 5.2 and 6.3)

The car accepts `V` packets only if they carry a valid HMAC for the car's current boot nonce, so nobody on the Wi-Fi can drive it.

1. `sh scripts/gen-pki.sh` creates `pki/esp32.key` (64 hex characters; it never overwrites an existing key) and prints the line to paste:
   `#define TETHER_ESP32_KEY "<64 hex>"`
2. Put that line in `hardware/esp32-rc/config.h` (replacing the placeholder) and flash. With the placeholder or any invalid key the car rejects every `V` packet and stays in failsafe (Serial: `key=MISSING`).
3. The QNX image gets the same file as `/data/tether/keys/esp32.key` (`build-image.sh` copies `pki/`); `tether-vehicle` is started with `-E /data/tether/keys/esp32.key`.
4. Boot nonce: the ESP32 draws 8 hex characters **after Wi-Fi is up**, mixing `esp_random()` and `micros()` (never `00000000`), and sends them in every `S` status packet. The vehicle signs each `V <seq> <v> <steer> <hazard> <src>` with that nonce (`|E <nonce> <mac>`). After a reboot the nonce changes, so captured packets are useless. Until the vehicle has heard the nonce it sends `00000000`, which the car never executes while still answering `S`.
5. **Signed status (6.3):** every `S <seq_echo> <rssi> <mv> <nonce>` carries `|E <mac>`, the first 16 bytes (hex) of HMAC-SHA256 over `"S\n"` + the payload, with the same key. The vehicle takes the nonce only from a verified `S`, so a spoofed `S` cannot make the vehicle sign for the wrong nonce.
6. **Reply address (6.3):** `S` goes to the address of the last packet whose MAC verified (current nonce, or the bootstrap nonce) and whose `seq` was new. Unauthenticated packets, bad MACs, replays and wrong nonces never move it.
7. **Sequence and freshness (6.3):** `seq` is 64-bit decimal, the vehicle's wall clock in 20 ms units (never wraps in practice, and survives vehicle restarts: no reset window). The car accepts a `V` only if `seq > last_seq` **and** `seq >= last_seq + (now_ms - last_ms)/20 - 15`, i.e. the stream must keep pace with the car's own clock to within about 300 ms. A packet held back by a jam (or an attacker) and delivered after the 250 ms failsafe has fired is therefore dropped; the failsafe itself is unconditional and unchanged. The real vehicle resumes after a gap with a `seq` that has advanced with real time, so it passes.
8. `config.h` holds the key: do not commit it with a real key. `tools/esp32-sim.js` reads the same define, or `--key <file|64hex>`, so `node tools/esp32-sim.js --key pki/esp32.key` is a drop-in car for `tether-vehicle -E pki/esp32.key -e <host>`.

## 6. Calibration (all in `config.h`, mirror in the simulator automatically)

Do these with the wheels off the ground and the simulator or QNX sending `V` packets. Without QNX, rehearse with `tools/esp32-sim.js`; a hand-typed `nc` packet no longer works because every `V` needs the MAC and the current nonce (that is the point).

1. **Servo centre**: send steer 0. Adjust `SERVO_CENTER_DEG` (usually 85-95) until the wheels point straight.
2. **Servo direction**: send steer +0.3 (positive = left). If the wheels go right, set `SERVO_INVERT 1`.
3. **Servo gain / limit**: the sim's maximum wheel angle is 0.55 rad. `SERVO_GAIN_DEG_PER_RAD 54.5` maps that to 30 deg. If the linkage binds at less, reduce `SERVO_MAX_DEG` first (protects the servo), then the gain.
4. **Motor direction**: positive speed must drive forward. If not, `MOTOR_INVERT 1` (or swap the motor wires).
5. **Dead-band**: if the motor hums but does not move at low speed, raise `DUTY_START` (try 0.15).
6. **V_FULL_MPS**: simulated speed that equals 100 % duty (default 22.2 = 80 km/h). Lower it to make the car look livelier at the sim's typical 20-40 km/h; the *cap* is `MAX_DUTY`, not this.
7. **MAX_DUTY**: default **0.35**, deliberately below the protocol's 0.60. Raise it in steps of 0.05 only after outdoor tests. Indoors keep it low, because a stopped car must also stop in the distance the room has.
8. Re-flash after each change; run `node tools/esp32-sim.js --selftest` to confirm the sim still agrees.

## 7. Running it

1. Laptop, car, and (if separate) QNX host on the same 2.4 GHz LAN (or the laptop joined to the car's `TETHER-CAR` AP).
2. Station + a camera feed: see `station/README.md` and `docs/DEMO.md`.
3. On QNX: `tether-vehicle -e <esp32-ip>[:4210]`. Equivalent: put the same string in `/data/tether/esp32.conf` or the `-e` argument in `slm-tether.xml` (the QNX implementer accepts `-e host[:port]`, or a path starting with `/` which is read for that string).
4. QEMU user-mode networking: the guest sends through the host's NAT (`10.0.2.2`), so an ESP32 at a LAN address like 192.168.1.50 is reachable directly from the guest as long as the host (Windows, or WSL2 whose outbound NAT reaches the LAN) can route to it. Outbound UDP works; the ESP32's `S` replies return to the same NAT flow. If it fails from the guest, first test `node tools/esp32-sim.js` on the same host with `-e 10.0.2.2`.

### Phone on the car, and the road screen
Strap the phone on the car, camera facing forward, and open `https://<laptop-ip>:8443/camera.html` on it. The camera needs real **camera to network latency** to be honest, so the driving surface has to be something it can see. Two ways:

- **Real room / track:** the operator then drives the real car's view. The simulated road and the physical car are different worlds; Tether shows the speed/steer mirroring only.
- **Road screen (recommended for the demo):** put a TV or monitor in front of the car and open `https://<laptop-ip>:8443/road.html` on it full screen (click, or press F). It renders the simulated road from live telemetry at 60 fps. The phone camera films that screen, the operator watches the phone's image, and the little car physically brakes when Tether does: one story from three angles, with real camera-to-network latency in the loop. Use `road.html?clean=1` for no HUD (nothing but the road); in HUD mode press H to hide the overlay.
  (There is no link to it on the index page; open the URL directly.)

## 8. Safety

- **First test with the wheels off the ground** (car on a box). Never test with the car near people, pets or stairs.
- Keep `MAX_DUTY` low (default 0.35). Keep a battery switch within reach; you cannot rely on the failsafe if the sketch itself crashed.
- The firmware starts with the motor driver in brake, and without a packet the car stays in failsafe.
- If Wi-Fi drops, the car brakes within 250 ms. Active (short) brake stops a toy car quickly but not instantly; leave room.
- Never power servo or motors from the ESP32 3V3 pin; a stalled servo can brown out the ESP32 and the car then relies on the brake pins' state (the driver's STBY/IN pins can float after a reset).
- A LiPo needs a protected pack or a low-voltage cut-off. The `S` message reports `battery_mv`; below about 6.4 V (2S) stop.

## 9. Bring-up checklist (verifies the hardware failsafe)

1. `node tools/esp32-sim.js --selftest` passes on the laptop.
2. Wire per section 4 with the **motor wires disconnected** (or wheels off the ground). Check polarity and a common ground; power the 5 V rail first.
3. Flash; Serial shows the car IP. The onboard LED blinks (no packets yet = failsafe, hazard LEDs blinking).
4. Send a `V` stream (QNX `tether-vehicle -E <esp32.key> -e <car-ip>`): Serial goes `linked`, hazard stops blinking, `gapmax` is small (< 50 ms) and `rx` rate is about 50 Hz.
5. Calibrate servo (centre, direction, gain) and motor direction (section 6). Reconnect the motors, wheels still off the ground.
6. Start the station, QNX vehicle, a driver (`tools/autodrive.js` or the operator page). Confirm the wheels spin proportional to the simulated speed, and steering follows.
7. Provoke an MRM or the envelope (the demo script): the real wheels slow with the sim car and stop (active brake) when the sim car stops; hazard LEDs blink when the sim hazard lights do.
8. **Failsafe test:** while the wheels spin, **turn the laptop's Wi-Fi off** (or unplug QNX / stop `tether-vehicle`). The wheels must stop within about a quarter second, the steering centres, and Serial shows `FAILSAFE`. Check `gapmax` in the last pre-cut lines.
9. Turn Wi-Fi back on; the car resumes at the next valid, fresh packet (same nonce, `seq` advanced with real time), with a smooth ramp. If the ESP32 itself rebooted, the vehicle re-learns the nonce from the `S` packets within about 100 ms.
10. Floor test at `MAX_DUTY` 0.35 on a clear surface with someone holding the battery switch, then the phone-on-car + `road.html` demo. Keep the Serial log as evidence (the simulator's `--csv` file from a rehearsal run is the expected curve to compare against).

## 10. Troubleshooting

| Symptom | Likely cause |
|---|---|
| `rx` stays 0 | Wrong IP in `-e`, laptop on a different Wi-Fi/VLAN, client isolation on the router (phone hotspot avoids it), Windows firewall for the QEMU/WSL host. |
| Gaps of 100-300 ms in `gapmax` | Wi-Fi power save on the router, crowded 2.4 GHz band, weak RSSI (below -75 dBm). Use a hotspot on 2.4 GHz channel 1/6/11. |
| Servo jitters | Servo powered from a weak rail; add a 470 uF cap near the servo, check GND. |
| ESP32 reboots when the motor starts | Motor supply sags; add the 1000 uF capacitor; use separate cells or a bigger buck. |
| Motor only brakes / never moves | `PIN_MOT_STBY` not high, ENA jumper left on (L298N), `V_FULL_MPS` too large for the speeds you test (duty is tiny); raise `DUTY_START`. |
| Compile error `ledcAttach not declared` | Core 2.x: the sketch falls back to `ledcSetup/ledcAttachPin` automatically via `ESP_ARDUINO_VERSION_MAJOR`; update the board package if the macro is missing. |
