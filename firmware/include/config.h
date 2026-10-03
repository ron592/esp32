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
  #define BUTTON_PIN 9                     // BOOT button on the dev kit
#elif defined(BOARD_ESP32S3)
  #define BOARD_MODEL "esp32-s3"
  #define ZONE_PIN_LIST 4, 5, 6
  #define ZONE_CLOSE_PIN_LIST 15, 16, 17
  #define BUTTON_PIN 0
#else
  #define BOARD_MODEL "esp32"
  #define ZONE_PIN_LIST 25, 26, 27
  #define ZONE_CLOSE_PIN_LIST 32, 33, 23
  #define BUTTON_PIN 0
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

// ── Button: physical access ────────────────────────────────────────────────
// Every security-relevant change needs someone at the controller:
//   short press (< 2 s)  open the pairing window (register a phone) for PAIRING_WINDOW_S
//   hold 5 s             Wi-Fi setup mode: temporary access point for SETUP_MODE_S
//   hold 15 s            full reset: Wi-Fi, certificates, owners, schedules, settings
// Set BUTTON_PIN to -1 if the board has no usable button: then setup mode only
// opens on power-up without saved Wi-Fi, and pairing only in the window after
// power-up while the controller has no owner.
//
// The setup code is normally random and unique per controller. Defining
// SETUP_CODE_FIXED (8 to 20 characters, e.g. from platformio.ini) replaces it
// with a code of your choice. An easy code is easy to guess: anyone in Wi-Fi
// range can then join the setup network while it is open, and anyone on the
// home network can register a phone while the pairing window is open.
#define BUTTON_ACTIVE_LEVEL LOW
#define PAIRING_WINDOW_S 600
// While the controller has no owner, the window also opens after power-up.
#define PAIRING_WINDOW_BOOT_S 300
// After a successful Wi-Fi setup: pairing window and one-time claim token.
#define PAIRING_WINDOW_SETUP_S 1800
#define SETUP_HOLD_S 5
#define FULL_RESET_HOLD_S 15

// ── Wi-Fi ──────────────────────────────────────────────────────────────────
// The temporary setup access point closes after this long without success.
#define SETUP_MODE_S 900
// After a successful setup it stays up a little longer so the phone can
// download the certificate, unless the app closes it earlier.
#define SETUP_LINGER_S 600
// Reconnect back-off to the home router: 1 s, 2 s, 4 s … capped here. It never gives up.
#define WIFI_BACKOFF_MAX_S 60
// Transmit power limit in units of 0.25 dBm (34 = 8.5 dBm). 0 = chip default
// (about 20 dBm). ESP32-C3 "SuperMini" boards need about 8.5 dBm: at full
// power their antenna circuit distorts the signal and phones do not see them.
#ifndef WIFI_MAX_TX_POWER
#define WIFI_MAX_TX_POWER 0
#endif
// Network time (SNTP) is used when the router has internet; never required.
#define NTP_SERVER_1 "pool.ntp.org"
#define NTP_SERVER_2 "time.google.com"

// Optional status LED (plain LED, not addressable). -1 = none.
// Fast blink: Wi-Fi setup mode. Slow blink: pairing window open.
// Steady: connected to the home network. Off: not connected.
#ifndef STATUS_LED_PIN
#define STATUS_LED_PIN -1
#endif
#define STATUS_LED_ACTIVE_LEVEL HIGH

// ── Clock ──────────────────────────────────────────────────────────────────
// Time sources, best first: DS3231 module (if fitted), network time (when the
// router has internet), the phone (on every app session).
// 0 = no backup clock: after a restart the time is unknown until network time
//     or a phone provides it; until then scheduled watering is suspended.
// 1 = DS3231 RTC module on I2C: schedules resume by themselves after a restart.
#ifndef RTC_DS3231
#define RTC_DS3231 0
#endif
#define RTC_SDA_PIN SDA
#define RTC_SCL_PIN SCL
