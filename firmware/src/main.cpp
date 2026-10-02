// Irrigation controller firmware (protocol v1).
//
// Safety rules implemented here and in controller.cpp:
//  - every valve output is driven OFF before anything else happens at start-up;
//  - watering time limits are enforced by the controller's own loop, whether or
//    not a phone is connected;
//  - a hung loop triggers the watchdog, which restarts the chip (valves OFF).
#include <Arduino.h>

#include "api.h"
#include "ble_link.h"
#include "config.h"
#include "controller.h"

using namespace irrig;

static Controller controller;
static Api api(controller);
static BleLink ble;

// ── pairing button ─────────────────────────────────────────────────────────

static void pollButton() {
#if PAIRING_BUTTON_PIN >= 0
  static bool wasDown = false;
  static bool handledHold = false;
  static int64_t downSinceMs = 0;
  const bool down = digitalRead(PAIRING_BUTTON_PIN) == PAIRING_BUTTON_ACTIVE_LEVEL;
  const int64_t t = nowMs();
  if (down && !wasDown) {
    downSinceMs = t;
    handledHold = false;
  }
  if (down && !handledHold && t - downSinceMs >= (int64_t)FACTORY_RESET_HOLD_S * 1000) {
    // Long hold: physical factory reset (also the way out when the phone is lost).
    handledHold = true;
    Serial.println("Factory reset by button");
    controller.factoryReset();
    delay(200);
    ESP.restart();
  }
  if (!down && wasDown && !handledHold && t - downSinceMs >= 50) {
    api.openPairingWindow(PAIRING_WINDOW_S);
    Serial.println("Pairing window open");
  }
  wasDown = down;
#endif
}

static void updateLed() {
#if STATUS_LED_PIN >= 0
  bool on = ble.connected();
  if (api.pairingOpen()) on = (millis() / 250) % 2 == 0;
  digitalWrite(STATUS_LED_PIN, on ? STATUS_LED_ACTIVE_LEVEL : !STATUS_LED_ACTIVE_LEVEL);
#endif
}

// ── Arduino entry points ───────────────────────────────────────────────────

void setup() {
  // Valves are forced OFF first thing, before serial, storage or Bluetooth.
  controller.begin();

  Serial.begin(115200);
#if PAIRING_BUTTON_PIN >= 0
  pinMode(PAIRING_BUTTON_PIN, PAIRING_BUTTON_ACTIVE_LEVEL == LOW ? INPUT_PULLUP : INPUT_PULLDOWN);
#endif
#if STATUS_LED_PIN >= 0
  pinMode(STATUS_LED_PIN, OUTPUT);
#endif

  api.begin();
  const String id = Api::deviceId();
  const String name = String(BLE_NAME_PREFIX) + id.substring(2);
  ble.begin(name.c_str());
  Serial.printf("Irrigation controller %s (fw %s, protocol %d), %u zones, %u sensors, owners: %u\n", name.c_str(),
                FIRMWARE_VERSION, PROTOCOL_VERSION, ZONE_COUNT, SENSOR_COUNT, controller.ownerCount());

  // Restart if loop() ever stops running, so a valve cannot be left open by a hang.
  enableLoopWDT();
}

void loop() {
  pollButton();
  controller.tick();

  if (ble.takeDisconnectEvent()) api.onDisconnect();
  if (ble.takeConnectEvent()) api.onConnect(ble.mtu());
  api.setMtu(ble.mtu());

  std::string request;
  while (ble.takeMessage(request)) {
    const std::string response = api.handle((const uint8_t*)request.data(), request.size());
    if (!response.empty()) ble.send(response);
    controller.tick();
  }

  const std::string event = api.pollStateEvent();
  if (!event.empty()) ble.send(event);

  if (api.factoryResetDue()) {
    Serial.println("Factory reset by owner command");
    controller.factoryReset();
    ble.disconnect();
    delay(200);
    ESP.restart();
  }

  updateLed();
  delay(10);
}
