// Irrigation controller firmware (local network API v2).
//
// Safety rules implemented here and in controller.cpp:
//  - every valve output is driven OFF before anything else happens at start-up;
//  - watering time limits are enforced by the controller's own loop, whether or
//    not a phone, the router or the internet is available;
//  - a hung loop triggers the watchdog, which restarts the chip (valves OFF).
//
// The network (net.cpp, web.cpp) only carries requests; it never runs valves.
#include <Arduino.h>
#include <Preferences.h>
#include <esp_random.h>

#include "api.h"
#include "certs.h"
#include "config.h"
#include "controller.h"
#include "net.h"
#include "web.h"

using namespace irrig;

static Controller controller;
static Api api(controller);

// ── identity ───────────────────────────────────────────────────────────────

/**
 * The per-device setup code, created once from the hardware random number
 * generator and kept across every reset (it is printed on the controller's
 * label). No two controllers share it, and there is no default.
 */
static String setupCode() {
#ifdef SETUP_CODE_FIXED
  // Chosen at build time (see config.h). WPA2 needs at least 8 characters.
  static_assert(sizeof(SETUP_CODE_FIXED) - 1 >= 8 && sizeof(SETUP_CODE_FIXED) - 1 <= 20, "SETUP_CODE_FIXED: 8 to 20 characters");
  return String(SETUP_CODE_FIXED);
#endif
  Preferences ident;
  ident.begin("ident", false);
  String code = ident.getString("code", "");
  if (code.length() != SETUP_CODE_LENGTH) {
    // No 0/o, 1/l/i: easy to read off a label and type on a phone.
    static const char alphabet[] = "abcdefghjkmnpqrstuvwxyz23456789";
    const uint8_t n = sizeof(alphabet) - 1;
    code = "";
    while (code.length() < SETUP_CODE_LENGTH) {
      const uint8_t r = (uint8_t)(esp_random() & 0xFF);
      if (r >= 256 - (256 % n)) continue;  // reject to avoid bias
      code += alphabet[r % n];
    }
    ident.putString("code", code);
  }
  ident.end();
  return code;
}

// ── net.get ────────────────────────────────────────────────────────────────

static void netInfo(JsonObject r) {
  r["ssid"] = net::ssid();
  r["rssi"] = net::rssi();
  r["ip"] = net::ipString();
  r["host"] = Api::hostName();
  r["ca"] = certs::caFingerprint();
  r["exp"] = certs::serverNotAfter();
}

// ── button: every security-relevant change needs physical access ──────────

static void fullReset() {
  Serial.println("Full reset by button: Wi-Fi, certificates, owners, schedules, settings");
  {
    StateGuard guard;
    controller.factoryReset();
  }
  certs::erase();
  net::eraseCredentials();
  delay(200);
  ESP.restart();
}

static void pollButton() {
#if BUTTON_PIN >= 0
  static bool wasDown = false;
  static bool handledHold = false;
  static int64_t downSinceMs = 0;
  const bool down = digitalRead(BUTTON_PIN) == BUTTON_ACTIVE_LEVEL;
  const int64_t t = nowMs();
  if (down && !wasDown) {
    downSinceMs = t;
    handledHold = false;
  }
  const int64_t held = t - downSinceMs;
  if (down && !handledHold && held >= (int64_t)FULL_RESET_HOLD_S * 1000) {
    handledHold = true;
    fullReset();
  }
  if (!down && wasDown && !handledHold) {
    if (held >= (int64_t)SETUP_HOLD_S * 1000) {
      net::startSetup(SETUP_MODE_S);
    } else if (held >= 50 && held < 2000) {
      if (net::setupActive()) {
        net::stopSetup();
      } else {
        StateGuard guard;
        api.openPairingWindow(PAIRING_WINDOW_S);
        Serial.printf("Pairing window open for %u min\n", PAIRING_WINDOW_S / 60);
      }
    }
  }
  wasDown = down;
#endif
}

static void updateLed() {
#if STATUS_LED_PIN >= 0
  bool on = net::connected();
  if (net::setupActive()) on = (millis() / 150) % 2 == 0;
  else if (api.pairingOpen()) on = (millis() / 600) % 2 == 0;
  digitalWrite(STATUS_LED_PIN, on ? STATUS_LED_ACTIVE_LEVEL : !STATUS_LED_ACTIVE_LEVEL);
#endif
}

// ── Arduino entry points ───────────────────────────────────────────────────

void setup() {
  // Valves are forced OFF first thing, before serial, storage or the network.
  controller.begin();

  Serial.begin(115200);
  g_stateLock = xSemaphoreCreateMutex();
#if BUTTON_PIN >= 0
  pinMode(BUTTON_PIN, BUTTON_ACTIVE_LEVEL == LOW ? INPUT_PULLUP : INPUT_PULLDOWN);
#endif
#if STATUS_LED_PIN >= 0
  pinMode(STATUS_LED_PIN, OUTPUT);
#endif

  const String host = Api::hostName();
  const String code = setupCode();
  api.begin(code);
  api.netInfo = netInfo;
  certs::begin(host);
  web::begin(&api, host);
  Serial.printf("Irrigation controller %s (fw %s, API %d), %u zones, %u sensors, owners: %u\n", host.c_str(), FIRMWARE_VERSION,
                PROTOCOL_VERSION, ZONE_COUNT, SENSOR_COUNT, controller.ownerCount());
  Serial.printf("CA fingerprint (SHA-256): %s\n", certs::caFingerprint().c_str());
  net::begin(host, code, &api, &controller);

  // Restart if loop() ever stops running, so a valve cannot be left open by a hang.
  enableLoopWDT();
}

void loop() {
  pollButton();
  {
    StateGuard guard;
    controller.tick();
  }
  net::loop();

  bool resetDue;
  {
    StateGuard guard;
    resetDue = api.factoryResetDue();
  }
  if (resetDue) {
    // Owners, schedules and settings; Wi-Fi and certificates stay (button only).
    Serial.println("Factory reset by owner command");
    {
      StateGuard guard;
      controller.factoryReset();
    }
    delay(200);
    ESP.restart();
  }

  updateLed();
  delay(10);
}
