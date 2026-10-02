// Hardware configuration. Everything board- or installation-specific is here.
// See docs/HARDWARE.md before wiring anything: valves are NEVER driven directly
// from GPIO pins.
//
// Options wrapped in #ifndef can also be set from platformio.ini, e.g.
//   build_flags = ${env.build_flags} -D MAX_CONCURRENT_ZONES=2
#pragma once
#include <Arduino.h>

// ── Board defaults (selected by the PlatformIO environment) ────────────────
#if defined(BOARD_ESP32C3)
  #define BOARD_MODEL "esp32-c3"
  // Avoid the C3 strapping pins (2, 8, 9) for valve outputs.
  #define ZONE_PIN_LIST 5, 6, 7
  #define ZONE_CLOSE_PIN_LIST 10, 0, 1     // only used by the latching driver
  #define PAIRING_BUTTON_PIN 9             // BOOT button on the dev kit
#elif defined(BOARD_ESP32S3)
  #define BOARD_MODEL "esp32-s3"
  #define ZONE_PIN_LIST 4, 5, 6
  #define ZONE_CLOSE_PIN_LIST 15, 16, 17
  #define PAIRING_BUTTON_PIN 0
#else
  #define BOARD_MODEL "esp32"
  #define ZONE_PIN_LIST 25, 26, 27
  #define ZONE_CLOSE_PIN_LIST 32, 33, 23
  #define PAIRING_BUTTON_PIN 0
#endif

// ── Zones / valve drivers ──────────────────────────────────────────────────
// One entry per irrigation zone; the zone count is the length of this list.
static const uint8_t ZONE_PINS[] = { ZONE_PIN_LIST };

// Level that switches the valve driver ON. Many relay boards are active LOW.
#ifndef VALVE_ACTIVE_LEVEL
#define VALVE_ACTIVE_LEVEL HIGH
#endif

// 0 = "held" driver: the output stays active for as long as the zone waters
//     (24 VAC solenoid through a relay, or a normally-closed DC solenoid
//     through a MOSFET). Power loss or reset closes the valve. Recommended.
// 1 = latching (pulse) driver: one pulse on ZONE_PINS[i] opens, one pulse on
//     ZONE_CLOSE_PINS[i] closes. A latching valve stays open if power is lost
//     while watering — see docs/HARDWARE.md.
#ifndef VALVE_DRIVER_LATCHING
#define VALVE_DRIVER_LATCHING 0
#endif
static const uint8_t ZONE_CLOSE_PINS[] = { ZONE_CLOSE_PIN_LIST };
#ifndef LATCH_PULSE_MS
#define LATCH_PULSE_MS 60
#endif

// How many zones may be open at the same time. Limited by the valve power
// supply and by water pressure. Schedules that would exceed it are rejected.
#ifndef MAX_CONCURRENT_ZONES
#define MAX_CONCURRENT_ZONES 1
#endif

// Hard limit for any single watering run, enforced on the controller.
#ifndef MAX_RUN_S
#define MAX_RUN_S 3600
#endif

#ifndef MAX_SCHEDULES
#define MAX_SCHEDULES 8
#endif

// ── Soil-moisture sensors (optional) ───────────────────────────────────────
// Capacitive analog sensors on ADC1 pins. One line per sensor:
//   { adcPin, rawDry, rawWet, linkedZone (-1 = none), "name" },
// rawDry / rawWet are the analogRead() values in dry air and in water —
// calibrate them for your sensor. Leave the list empty when no sensor is
// fitted; the app then hides sensor readings and automation.
//
// Example for ESP32-C3 (ADC1 = GPIO0..4):
//   #define SENSOR_LIST { 3, 2600, 1100, 0, "" }, { 4, 2600, 1100, 2, "" },
#ifndef SENSOR_LIST
#define SENSOR_LIST
#endif

// Readings outside this raw window are treated as "sensor unplugged/shorted".
// Fit a 100 kΩ pull-down on each sensor signal so an unplugged input reads 0.
#define SENSOR_RAW_MIN 150
#define SENSOR_RAW_MAX 3950
#define SENSOR_SAMPLE_MS 5000
#define SENSOR_STALE_S 60

// ── Pairing / ownership ────────────────────────────────────────────────────
// Short press: open the pairing window. Hold 10 s: factory reset.
// Set to -1 if the board has no usable button (pairing is then only possible
// in the window after power-up while the controller has no owner).
#define PAIRING_BUTTON_ACTIVE_LEVEL LOW
#define PAIRING_WINDOW_S 120
// While the controller has no owner, the window also opens after power-up.
#define PAIRING_WINDOW_BOOT_S 300
#define FACTORY_RESET_HOLD_S 10

// Optional status LED (plain LED, not addressable). -1 = none.
// Blinks while the pairing window is open, steady while a phone is connected.
#ifndef STATUS_LED_PIN
#define STATUS_LED_PIN -1
#endif
#define STATUS_LED_ACTIVE_LEVEL HIGH

// ── Clock ──────────────────────────────────────────────────────────────────
// 0 = no backup clock: after a restart the time is unknown and schedules are
//     suspended until a phone connects (the app syncs the clock on connect).
// 1 = DS3231 RTC module on I2C: schedules resume by themselves after a restart.
#ifndef RTC_DS3231
#define RTC_DS3231 0
#endif
#define RTC_SDA_PIN SDA
#define RTC_SCL_PIN SCL

// ── Optional link encryption ───────────────────────────────────────────────
// 1 = require an encrypted, bonded BLE link (Android shows a pairing dialog
// asking for BLE_PASSKEY). Adds confidentiality on top of the owner key.
#ifndef BLE_REQUIRE_ENCRYPTION
#define BLE_REQUIRE_ENCRYPTION 0
#endif
#ifndef BLE_PASSKEY
#define BLE_PASSKEY 123456
#endif
