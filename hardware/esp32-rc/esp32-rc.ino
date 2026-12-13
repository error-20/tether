/*
 * TETHER ESP32 RC car: executes the "V" stream from the QNX tether-vehicle safety unit.
 * Contract: docs/PROTOCOL.md sections 1b, 5.2 and 6.3.
 *
 *   QNX -> car   V <seq> <v_mps> <steer_rad> <hazard 0/1> <src> |E <nonce> <mac>   (UDP, port 4210, ~50 Hz)
 *   car -> QNX   S <seq_echo> <rssi_dbm> <battery_mv> <nonce> |E <mac>             (UDP to the sender, 10 Hz)
 *
 *   seq   = 64-bit decimal, the vehicle's wall clock in 20 ms units.
 *   nonce = 8 hex characters, drawn AFTER Wi-Fi is up from esp_random() mixed with micros().
 *   V mac = first 16 bytes (32 hex) of HMAC-SHA256(TETHER_ESP32_KEY, "V\n" + nonce + "\n" + "V <seq> ... <src>").
 *   S mac = same, over "S\n" + "S <seq_echo> <rssi> <mv> <nonce>" (the vehicle takes the nonce only from a signed S).
 *
 * The car only EXECUTES. Safety rules local to this sketch:
 *   - no valid V packet for FAILSAFE_MS (250 ms): motor off + active brake, steering centred, hazards on. Unconditional.
 *   - a V packet counts only with the CURRENT nonce, a valid MAC, seq > last accepted seq AND fresh: it must keep pace
 *     with the car's own clock (seq >= last_seq + (now - last_ms)/20 - 15), so a packet held back by a jam and delivered
 *     later (6.3 / audit M2) is dropped and the failsafe keeps running.
 *   - the reply address (where S goes) is updated only by packets whose MAC verifies (current nonce, or the bootstrap
 *     nonce 00000000) and whose seq is new; an unauthenticated sender cannot redirect the status stream.
 *   - the vehicle's seq must be monotonic across restarts of the vehicle (wall clock: no sequence reset window).
 *   - duty is capped (MAX_DUTY) and slew-limited.
 * Logic is mirrored 1:1 by tools/esp32-sim.js (keep both in sync).
 *
 * Arduino-ESP32 core 2.x, 3.x and 4.x (compiled against 4.0.0; mbedTLS 4 needs PSA for the HMAC). Board: "ESP32 Dev Module". Edit config.h first.
 * NOT TESTED ON HARDWARE (written without a board to hand); see hardware/README.md.
 */
#include <WiFi.h>
#include <WiFiUdp.h>
#include <esp_system.h>
#include "mbedtls/version.h"
#if MBEDTLS_VERSION_MAJOR >= 4
#include "psa/crypto.h"             // Arduino-ESP32 core 4.x (mbedTLS 4): legacy mbedtls_md_hmac() is gone, use PSA
#else
#include "mbedtls/md.h"             // core 2.x / 3.x (mbedTLS 2.28 / 3.x)
#endif
#include <math.h>
#include <string.h>
#include <stdlib.h>
#include "config.h"

// ---------------------------------------------------------------- PWM abstraction (core 2.x vs 3.x)
#define CH_MOT   0
#define CH_STEER 2     // core 2.x: channel/2 selects the timer, so servo (50 Hz) must not share with the motor timers
#define CH_SERVO 4
#define MOT_FREQ 20000
#define MOT_BITS 10
#define SRV_FREQ 50
#define SRV_BITS 14

static void pwmAttach(int pin, int ch, int freq, int bits) {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcAttach(pin, freq, bits);
  (void)ch;
#else
  ledcSetup(ch, freq, bits);
  ledcAttachPin(pin, ch);
#endif
}
static void pwmWrite(int pin, int ch, uint32_t duty) {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWrite(pin, duty);
  (void)ch;
#else
  ledcWrite(ch, duty);
  (void)pin;
#endif
}

// ---------------------------------------------------------------- state
WiFiUDP udp;
static bool     apMode = false;
// last command (as parsed)
static float    cmdV = 0, cmdSteer = 0;
static bool     cmdHazard = false;
static bool     cmdMrm = false;
static uint64_t lastSeq = 0;        // 64-bit (6.3)
static uint64_t lastBootSeq = 0;    // newest seq seen on a bootstrap-nonce packet (reply address only)
static bool     addrOk = false;     // set by parseV(): this packet may update the reply address
static bool     haveSeq = false;
static uint32_t lastRxMs = 0;       // millis() of last accepted packet
static bool     everRx = false;
static bool     failsafe = true;    // start safe until the first packet arrives
// actuator state
static float    duty = 0;           // 0..MAX_DUTY currently applied
static bool     brakeOn = true;
static float    servoDeg = SERVO_CENTER_DEG;
#ifdef STEER_DC
static int      steerDc = 0;        // -1 right, 0 centre, +1 left (STEER_DC only)
#endif
static bool     hazardLed = false;
// bookkeeping
static IPAddress senderIp; static uint16_t senderPort = 0; static bool haveSender = false;
static uint32_t pktCount = 0, dropCount = 0, badCount = 0, lastStatusMs = 0, lastDbgMs = 0, lastLoopUs = 0;
static uint32_t pktWin = 0, winStartMs = 0; static float pktRate = 0;
static uint32_t maxGapMs = 0;
// authentication (5.2)
static uint8_t  authKey[32];
static bool     keyOk = false;
static char     nonce[9];                // 8 hex chars + NUL, new at every boot
static uint32_t authRej = 0, staleCount = 0;
#define BOOT_NONCE "00000000"
#define FRESH_SLACK_UNITS 15      // 15 x 20 ms = 300 ms behind real time at most

static inline float clampf(float v, float a, float b) { return v < a ? a : (v > b ? b : v); }

// ---------------------------------------------------------------- outputs
static void motorWrite(bool brake, float d) {
  const uint32_t full = (1u << MOT_BITS) - 1;
  if (brake) {                       // both inputs HIGH with PWM/EN high = short brake (TB6612 and L298N)
    digitalWrite(PIN_MOT_IN1, HIGH); digitalWrite(PIN_MOT_IN2, HIGH);
    pwmWrite(PIN_MOT_PWM, CH_MOT, full);
    return;
  }
  bool fwd = !MOTOR_INVERT;
  digitalWrite(PIN_MOT_IN1, fwd ? HIGH : LOW);
  digitalWrite(PIN_MOT_IN2, fwd ? LOW : HIGH);
  pwmWrite(PIN_MOT_PWM, CH_MOT, (uint32_t)(clampf(d, 0, 1) * full + 0.5f));
}

#ifndef STEER_DC
static void servoWrite(float deg) {
  float us = SERVO_US_MIN + (SERVO_US_MAX - SERVO_US_MIN) * (deg / 180.0f);
  uint32_t full = (1u << SRV_BITS) - 1;
  pwmWrite(PIN_SERVO, CH_SERVO, (uint32_t)(us / 20000.0f * full + 0.5f));
}
#endif

#ifdef STEER_DC
static void steerDcWrite(int dir) {
  const uint32_t full = (1u << MOT_BITS) - 1;
  int d = STEER_DC_INVERT ? -dir : dir;
  digitalWrite(PIN_STEER_IN1, d > 0 ? HIGH : LOW);
  digitalWrite(PIN_STEER_IN2, d < 0 ? HIGH : LOW);
  pwmWrite(PIN_STEER_PWM, CH_STEER, d == 0 ? 0 : (uint32_t)(STEER_DC_DUTY * full));
}
#endif

// ---------------------------------------------------------------- authentication (docs/PROTOCOL.md 5.2)
static int hexNib(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  return -1;
}
#if MBEDTLS_VERSION_MAJOR >= 4
static psa_key_id_t psaKey = 0;
#endif
static bool loadKey() {
  const char* k = TETHER_ESP32_KEY;
  if (strlen(k) != 64) return false;
  for (int i = 0; i < 32; i++) {
    int h = hexNib(k[2 * i]), l = hexNib(k[2 * i + 1]);
    if (h < 0 || l < 0) return false;
    authKey[i] = (uint8_t)(h * 16 + l);
  }
#if MBEDTLS_VERSION_MAJOR >= 4
  if (psa_crypto_init() != PSA_SUCCESS) return false;
  psa_key_attributes_t at = PSA_KEY_ATTRIBUTES_INIT;
  psa_set_key_type(&at, PSA_KEY_TYPE_HMAC);
  psa_set_key_bits(&at, 256);
  psa_set_key_usage_flags(&at, PSA_KEY_USAGE_SIGN_MESSAGE);
  psa_set_key_algorithm(&at, PSA_ALG_HMAC(PSA_ALG_SHA_256));
  if (psa_import_key(&at, authKey, 32, &psaKey) != PSA_SUCCESS) return false;
#endif
  return true;
}
// mac32 = lowercase hex of the first 16 bytes of HMAC-SHA256(key, dom + "\n" [+ nonce + "\n"] + payload)
static bool hmac16(char dom, const char* nonceStr, const char* payload, size_t plen, char* mac32) {
  uint8_t msg[160];
  if (plen > 120) return false;
  size_t n = 0;
  msg[n++] = (uint8_t)dom; msg[n++] = '\n';
  if (nonceStr) { memcpy(msg + n, nonceStr, 8); n += 8; msg[n++] = '\n'; }
  memcpy(msg + n, payload, plen); n += plen;
  uint8_t out[32];
#if MBEDTLS_VERSION_MAJOR >= 4
  size_t outLen = 0;
  if (psa_mac_compute(psaKey, PSA_ALG_HMAC(PSA_ALG_SHA_256), msg, n, out, sizeof out, &outLen) != PSA_SUCCESS || outLen != 32) return false;
#else
  if (mbedtls_md_hmac(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256), authKey, 32, msg, n, out) != 0) return false;
#endif
  static const char* hx = "0123456789abcdef";
  for (int i = 0; i < 16; i++) { mac32[2 * i] = hx[out[i] >> 4]; mac32[2 * i + 1] = hx[out[i] & 15]; }
  mac32[32] = 0;
  return true;
}
// "<payload> |E <nonce8> <mac32>": true (and s truncated to the payload) if the nonce is the CURRENT one or the bootstrap
// nonce 00000000 and the MAC is valid; *boot says which. Bootstrap packets are never executed (see parseV).
static bool authenticate(char* s, bool* boot) {
  if (!keyOk) return false;
  char* p = NULL;
  for (char* q = strstr(s, " |E "); q; q = strstr(q + 1, " |E ")) p = q;   // the LAST trailer
  if (!p) return false;
  const char* t = p + 4;
  if (strlen(t) < 8 + 1 + 32 || t[8] != ' ') return false;
  bool cur = memcmp(t, nonce, 8) == 0;
  bool bs = memcmp(t, BOOT_NONCE, 8) == 0;
  if (!cur && !bs) return false;
  char mac[33];
  if (!hmac16('V', cur ? nonce : BOOT_NONCE, s, (size_t)(p - s), mac)) return false;
  uint8_t diff = 0;                                                         // constant-time compare
  for (int i = 0; i < 32; i++) diff |= (uint8_t)(mac[i] ^ t[9 + i]);
  if (diff != 0) return false;
  *p = 0;
  *boot = !cur;
  return true;
}

// ---------------------------------------------------------------- packet parsing
// "V <seq> <v> <steer> <hazard> <src>" (already authenticated); returns true if well-formed (applied or dropped as stale).
// Sets addrOk when the packet may update the reply address.
static bool parseV(char* s, bool boot) {
  char* sp = NULL;
  char* t = strtok_r(s, " \t\r\n", &sp);
  if (!t || t[0] != 'V' || t[1]) return false;
  char* f[5];
  for (int i = 0; i < 5; i++) { f[i] = strtok_r(NULL, " \t\r\n", &sp); if (!f[i] && i < 4) return false; }
  char* e;
  if (f[0][0] < '0' || f[0][0] > '9') return false;                 // no sign, no blank: digits only
  uint64_t seq = strtoull(f[0], &e, 10); if (e == f[0] || *e) return false;
  float v = (float)atof(f[1]), st = (float)atof(f[2]);
  int hz = atoi(f[3]);
  if (!isfinite(v) || !isfinite(st)) return false;
  bool mrm = f[4] && strncmp(f[4], "MRM", 3) == 0;

  uint32_t now = millis();
  if (boot) {   // bootstrap nonce: never executed; it only lets the vehicle learn our nonce from the S reply
    authRej++;
    if (seq > lastBootSeq) { lastBootSeq = seq; addrOk = true; }
    return false;
  }
  // strict: seq must increase. No reset after a failsafe (an authenticated old packet would be a replay).
  if (haveSeq && seq <= lastSeq) { dropCount++; return true; }  // old / replayed / reordered
  // freshness (6.3): seq must keep pace with OUR clock. A packet held back by a jam fails here.
  if (haveSeq) {
    uint64_t need = lastSeq + (uint64_t)((uint32_t)(now - lastRxMs) / 20u);
    need = need > FRESH_SLACK_UNITS ? need - FRESH_SLACK_UNITS : 0;
    if (seq < need) { dropCount++; staleCount++; return true; }
  }
  haveSeq = true; lastSeq = seq; addrOk = true;

  cmdV = clampf(v, 0, V_MAX_CLAMP);
  cmdSteer = clampf(st, -STEER_MAX_RAD, STEER_MAX_RAD);
  cmdHazard = hz != 0;
  cmdMrm = mrm;
  if (everRx && now - lastRxMs > maxGapMs) maxGapMs = now - lastRxMs;
  lastRxMs = now; everRx = true; pktCount++; pktWin++;
  return true;
}

// ---------------------------------------------------------------- control step (runs every loop)
static void control(uint32_t nowMs, float dt) {
  failsafe = !everRx || (nowMs - lastRxMs) > FAILSAFE_MS;

  float v = failsafe ? 0 : cmdV;
  // brake with hysteresis
  if (failsafe) brakeOn = true;
  else if (!brakeOn && (v < V_BRAKE_ON || (cmdMrm && v < MRM_BRAKE_V))) brakeOn = true;
  else if (brakeOn && v > V_BRAKE_OFF && !(cmdMrm && v < MRM_BRAKE_V)) brakeOn = false;

  float target = 0;
  if (!brakeOn) {
    float raw = v / V_FULL_MPS;
    target = clampf(DUTY_START + raw * (1.0f - DUTY_START), 0, MAX_DUTY);
  }
  if (brakeOn) duty = 0;                                   // brake bypasses the slew limit
  else if (target > duty) duty = fminf(target, duty + SLEW_UP_PER_S * dt);
  else duty = fmaxf(target, duty - SLEW_DOWN_PER_S * dt);
  motorWrite(brakeOn, duty);

  // steering (centre on failsafe)
  float st = failsafe ? 0 : cmdSteer;
#ifdef STEER_DC
  int dir = st > STEER_DC_THRESH ? 1 : (st < -STEER_DC_THRESH ? -1 : 0);
  steerDc = dir; steerDcWrite(dir);
  servoDeg = SERVO_CENTER_DEG;
#else
  float off = st * SERVO_GAIN_DEG_PER_RAD * (SERVO_INVERT ? -1.0f : 1.0f);
  servoDeg = SERVO_CENTER_DEG + clampf(off, -SERVO_MAX_DEG, SERVO_MAX_DEG);
  servoWrite(servoDeg);
#endif

  // hazards: 2 Hz blink (250 ms on / 250 ms off) when commanded or failsafe
  bool hz = failsafe || cmdHazard;
  hazardLed = hz && ((nowMs / 250) % 2 == 0);
  digitalWrite(PIN_LED_L, hazardLed); digitalWrite(PIN_LED_R, hazardLed);
  digitalWrite(PIN_LED_BOARD, failsafe ? hazardLed : (hz ? hazardLed : HIGH)); // solid ON = linked, blinking = hazard/failsafe
}

// ---------------------------------------------------------------- status reply + debug
static int batteryMv() {
#if PIN_BATT >= 0
  return (int)(analogReadMilliVolts(PIN_BATT) * BATT_DIV_RATIO);
#else
  return 0;
#endif
}
static void sendStatus(uint32_t nowMs) {
  if (!haveSender) return;
  if (!keyOk) return;                       // cannot sign: send nothing
  char b[112];
  int n = snprintf(b, sizeof b, "S %llu %d %d %s", (unsigned long long)lastSeq, apMode ? 0 : (int)WiFi.RSSI(), batteryMv(), nonce);
  char mac[33];
  if (!hmac16('S', NULL, b, (size_t)n, mac)) return;
  n += snprintf(b + n, sizeof b - n, " |E %s", mac);   // signed status (6.3)
  udp.beginPacket(senderIp, senderPort); udp.write((const uint8_t*)b, n); udp.endPacket();
}
static void debugLine(uint32_t nowMs) {
  if (nowMs - winStartMs >= 1000) { pktRate = pktWin * 1000.0f / (nowMs - winStartMs); pktWin = 0; winStartMs = nowMs; }
  Serial.printf("auth_rej=%lu stale=%lu nonce=%s key=%s\n", (unsigned long)authRej, (unsigned long)staleCount, nonce, keyOk ? "ok" : "MISSING");
  Serial.printf("rx=%lu %.0fHz drop=%lu bad=%lu gapmax=%lums | v=%.1f st=%+.2f | duty=%3.0f%% %s servo=%.0f%s hz=%d | %s | rssi=%d batt=%dmV\n",
    (unsigned long)pktCount, pktRate, (unsigned long)dropCount, (unsigned long)badCount, (unsigned long)maxGapMs,
    cmdV, cmdSteer, duty * 100, brakeOn ? "BRAKE" : "drive", servoDeg,
#ifdef STEER_DC
    steerDc > 0 ? "(L)" : steerDc < 0 ? "(R)" : "(C)",
#else
    "",
#endif
    hazardLed, failsafe ? "FAILSAFE" : "linked", apMode ? 0 : (int)WiFi.RSSI(), batteryMv());
  maxGapMs = 0;
}

// ---------------------------------------------------------------- setup / loop
static void safeOutputsEarly() {            // first thing in setup: motor braked, nothing driven
  pinMode(PIN_MOT_IN1, OUTPUT); pinMode(PIN_MOT_IN2, OUTPUT);
  digitalWrite(PIN_MOT_IN1, HIGH); digitalWrite(PIN_MOT_IN2, HIGH);
  if (PIN_MOT_STBY >= 0) { pinMode(PIN_MOT_STBY, OUTPUT); digitalWrite(PIN_MOT_STBY, HIGH); }
  pinMode(PIN_LED_L, OUTPUT); pinMode(PIN_LED_R, OUTPUT); pinMode(PIN_LED_BOARD, OUTPUT);
#ifdef STEER_DC
  pinMode(PIN_STEER_IN1, OUTPUT); pinMode(PIN_STEER_IN2, OUTPUT);
  digitalWrite(PIN_STEER_IN1, LOW); digitalWrite(PIN_STEER_IN2, LOW);
#endif
}

// 6.3: new at every boot, drawn after Wi-Fi is up, mixing the hardware RNG and the microsecond counter. Never the bootstrap value.
static void drawNonce() {
  uint32_t r;
  do {
    r = esp_random();
    uint32_t u = micros();
    r ^= u * 2654435761u;
    r ^= (r << 13) | (r >> 19);
    r ^= esp_random() + u;
  } while (r == 0);
  snprintf(nonce, sizeof nonce, "%08lx", (unsigned long)r);
}

void setup() {
  Serial.begin(SERIAL_BAUD);
  safeOutputsEarly();
  keyOk = loadKey();
  strcpy(nonce, BOOT_NONCE);                // placeholder until Wi-Fi is up; UDP is not open yet
  pwmAttach(PIN_MOT_PWM, CH_MOT, MOT_FREQ, MOT_BITS);
  motorWrite(true, 0);
#ifdef STEER_DC
  pwmAttach(PIN_STEER_PWM, CH_STEER, MOT_FREQ, MOT_BITS);
  steerDcWrite(0);
#else
  pwmAttach(PIN_SERVO, CH_SERVO, SRV_FREQ, SRV_BITS);
  servoWrite(SERVO_CENTER_DEG);
#endif
#if PIN_BATT >= 0
  analogSetPinAttenuation(PIN_BATT, ADC_11db);
#endif

  Serial.printf("\nTETHER ESP32 RC car. UDP %d, failsafe %d ms, MAX_DUTY %.0f%%\n", UDP_PORT, FAILSAFE_MS, MAX_DUTY * 100);
  if (!keyOk) Serial.println("!! TETHER_ESP32_KEY in config.h is not 64 hex characters: every V packet is rejected, the car stays in failsafe.");
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);                     // modem sleep adds 100+ ms latency spikes; keep radio on
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  uint32_t t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < WIFI_CONNECT_MS) { delay(250); Serial.print('.'); digitalWrite(PIN_LED_BOARD, !digitalRead(PIN_LED_BOARD)); }
  if (WiFi.status() == WL_CONNECTED) {
    Serial.printf("\nWi-Fi OK, car IP = %s  (use: tether-vehicle -e %s)\n", WiFi.localIP().toString().c_str(), WiFi.localIP().toString().c_str());
  } else if (AP_FALLBACK) {
    apMode = true;
    WiFi.mode(WIFI_AP);
    WiFi.softAP(AP_SSID, AP_PASS);
    Serial.printf("\nSTA failed, SoftAP '%s' up, car IP = %s\n", AP_SSID, WiFi.softAPIP().toString().c_str());
  } else {
    Serial.println("\nWi-Fi failed; failsafe stays active (brake + hazards). Reboot to retry.");
  }
  drawNonce();                              // after Wi-Fi is up: esp_random() is then fully seeded, micros() is jittered by the join
  Serial.printf("nonce %s\n", nonce);
  udp.begin(UDP_PORT);
  lastLoopUs = micros(); winStartMs = millis();
}

void loop() {
  // drain every queued packet so we always act on the newest
  int n;
  while ((n = udp.parsePacket()) > 0) {
    char buf[192];
    int len = udp.read(buf, sizeof(buf) - 1);
    if (len <= 0) continue;
    buf[len] = 0;
    bool boot = false;
    if (!authenticate(buf, &boot)) { authRej++; badCount++; continue; }   // drop: the failsafe keeps running; address untouched
    addrOk = false;
    if (!parseV(buf, boot)) badCount++;
    if (addrOk) { senderIp = udp.remoteIP(); senderPort = udp.remotePort(); haveSender = true; }   // 6.3: authentic + new only
  }
  uint32_t nowMs = millis(), nowUs = micros();
  float dt = (nowUs - lastLoopUs) * 1e-6f; lastLoopUs = nowUs;
  if (dt > 0.1f) dt = 0.1f;
  control(nowMs, dt);

  if (nowMs - lastStatusMs >= 1000 / STATUS_HZ) { lastStatusMs = nowMs; sendStatus(nowMs); }
  if (nowMs - lastDbgMs >= DEBUG_LINE_MS) { lastDbgMs = nowMs; debugLine(nowMs); }
  delay(1);
}
