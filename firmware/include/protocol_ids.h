// Local network API v2 — keep in sync with app/src/protocol/constants.ts and docs/PROTOCOL.md.
#pragma once

#define PROTOCOL_VERSION 2
#define FIRMWARE_VERSION "2.0.0"

// POST /api/rpc: one JSON request in, one JSON response out.
#define MAX_MESSAGE_SIZE 4096

#define KEY_BYTES 32
#define NONCE_BYTES 16
#define TOKEN_BYTES 16
#define MAX_OWNERS 4
#define MAX_NAME_BYTES 40

// Valve pulse length of the latching driver, set with `valve.pulse`:
// 0 = continuous (the open output stays active while the zone waters),
// otherwise MIN…MAX milliseconds in steps of STEP.
#define VALVE_PULSE_MIN_MS 20
#define VALVE_PULSE_MAX_MS 100
#define VALVE_PULSE_STEP_MS 10

// Local host name "irrig-a1b2c3" (.local via mDNS) and setup SSID "Irrig-Setup-A1B2C3".
#define HOSTNAME_PREFIX "irrig-"
#define SETUP_SSID_PREFIX "Irrig-Setup-"
// Per-device setup code: Wi-Fi setup network password, provisioning proof of
// possession, and proof of physical access when registering a phone.
#define SETUP_CODE_LENGTH 12
