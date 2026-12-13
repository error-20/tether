// TETHER ESP32 RC car - configuration. Edit this file, then flash esp32-rc.ino.
// tools/esp32-sim.js uses the SAME constant names and defaults (keep them in sync when you calibrate).
#pragma once

// ---------------------------------------------------------------- Wi-Fi
#define WIFI_SSID        "YOUR_WIFI_SSID"      // 2.4 GHz network the laptop / QNX host is on
#define WIFI_PASS        "YOUR_WIFI_PASSWORD"
#define WIFI_CONNECT_MS  12000                 // give up on STA after this long ...
#define AP_FALLBACK      1                     // ... and start SoftAP "TETHER-CAR" (car is 192.168.4.1)
#define AP_SSID          "TETHER-CAR"
#define AP_PASS          "tether-car"          // >= 8 chars
#define UDP_PORT         4210

// ---------------------------------------------------------------- authentication (docs/PROTOCOL.md 5.2)
// 64 hex characters = the first line of pki/esp32.key. scripts/gen-pki.sh prints this define ready to paste.
// The QNX vehicle must hold the same key (-E /data/tether/keys/esp32.key). With the example value below (or any
// invalid key) the car rejects every V packet and stays in failsafe: it will not move.
#define TETHER_ESP32_KEY "REPLACE_WITH_64_HEX_FROM_scripts_gen-pki.sh"

// ---------------------------------------------------------------- mapping (must match tools/esp32-sim.js)
#define V_FULL_MPS       22.2f   // simulated speed that means 100 % duty (80 km/h)
#define MAX_DUTY         0.35f   // hard cap. KEEP LOW INDOORS (0.60 is the protocol default)
#define DUTY_START       0.0f    // motor dead-band: duty offset once moving (raise if the car hums but does not move)
#define SLEW_UP_PER_S    1.5f    // duty/s, acceleration limit (0.35 duty reached in ~0.25 s)
#define SLEW_DOWN_PER_S  6.0f    // duty/s, deceleration limit (brake engages at V_BRAKE_ON anyway)
#define V_BRAKE_ON       0.15f   // m/s below this: active brake
#define V_BRAKE_OFF      0.30f   // m/s above this: release brake (hysteresis)
#define MRM_BRAKE_V      1.0f    // src==MRM and v below this: brake at once
#define FAILSAFE_MS      250     // no valid V packet for this long: brake + hazards + steering centre
#define V_MAX_CLAMP      30.0f   // reject absurd values
#define STEER_MAX_RAD    0.70f
#define MOTOR_INVERT     0       // 1 = swap forward/reverse pins (motor wired backwards)

// ---------------------------------------------------------------- steering: servo (default) or DC motor
// #define STEER_DC               // cheap RC toy cars steer with a small DC motor + spring: uncomment
#define SERVO_CENTER_DEG 90.0f   // servo angle that drives straight
#define SERVO_GAIN_DEG_PER_RAD 54.5f  // 0.55 rad of wheel angle -> 30 deg of servo
#define SERVO_MAX_DEG    35.0f   // mechanical limit either side of centre (protect the linkage!)
#define SERVO_INVERT     0       // 1 = flip left/right
#define SERVO_US_MIN     500     // SG90 / MG90S: 500..2400 us = 0..180 deg
#define SERVO_US_MAX     2400
#define STEER_DC_THRESH  0.12f   // rad: |steer| above this pushes the steering motor
#define STEER_DC_DUTY    0.70f   // PWM on steering motor (spring return does the centring)
#define STEER_DC_INVERT  0

// ---------------------------------------------------------------- pins (ESP32 DevKit v1, 30/38 pin)
// Drive motor, TB6612FNG or L298N (same wiring: PWM -> PWMA/ENA, AIN1/IN1, AIN2/IN2)
#define PIN_MOT_PWM      25
#define PIN_MOT_IN1      26
#define PIN_MOT_IN2      27
#define PIN_MOT_STBY     14      // TB6612 STBY (set HIGH). Set -1 for L298N / if STBY tied to 3V3
// Servo signal (powered from the 5 V buck, NOT the ESP32 3V3 pin)
#define PIN_SERVO        18
// Steering DC motor H-bridge (only with STEER_DC): second channel of the same driver
#define PIN_STEER_PWM    13
#define PIN_STEER_IN1    32
#define PIN_STEER_IN2    33
// LEDs (series resistor 330 ohm each) and onboard LED
#define PIN_LED_L        15
#define PIN_LED_R        4
#define PIN_LED_BOARD    2
// Battery sense: 2S pack -> 100k / 33k divider -> ADC1 pin (GPIO34..39 only). -1 disables.
#define PIN_BATT         34
#define BATT_DIV_RATIO   4.03f   // (100k + 33k) / 33k

// ---------------------------------------------------------------- misc
#define STATUS_HZ        10
#define SERIAL_BAUD      115200
#define DEBUG_LINE_MS    500
