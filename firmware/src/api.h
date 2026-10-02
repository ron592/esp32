// Protocol v1 command handling (docs/PROTOCOL.md): JSON requests in, JSON
// responses out, plus session authorization. Transport-agnostic — ble_link
// only moves the bytes.
#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>
#include <string>
#include "controller.h"

namespace irrig {

class Api {
 public:
  explicit Api(Controller& controller) : c_(controller) {}

  /** Call once after Controller::begin(). */
  void begin();

  // Link events
  void onConnect(uint16_t mtu);
  void onDisconnect();
  void setMtu(uint16_t mtu) { mtu_ = mtu; }
  bool authed() const { return authed_; }

  // Pairing window (button press / first boot)
  void openPairingWindow(uint32_t seconds);
  bool pairingOpen() const;

  /** Handles one complete request message and returns the response JSON. */
  std::string handle(const uint8_t* data, size_t length);

  /** A `state` event when something changed or the heartbeat is due; empty otherwise. */
  std::string pollStateEvent();

  /** True once a factory reset was requested and its answer had time to leave. */
  bool factoryResetDue() const { return resetAtMs_ != 0 && nowMs() >= resetAtMs_; }

  /** Controller id shown to the app (derived from the MAC address). */
  static String deviceId();

 private:
  struct Cached {
    uint32_t id;
    std::string response;
  };
  static constexpr uint8_t CACHE_SLOTS = 6;
  static constexpr size_t CACHE_MAX_BYTES = 640;

  const char* dispatch(const char* op, JsonObjectConst a, JsonDocument& res, String& detail);
  const char* opHello(JsonObjectConst a, JsonDocument& res, String& detail);
  const char* opClaim(JsonObjectConst a);
  const char* opAuth(JsonObjectConst a);
  const char* opTimeSet(JsonObjectConst a);
  const char* opSchedulePut(JsonObjectConst a, JsonDocument& res, String& detail);
  const char* opAutoPut(JsonObjectConst a);
  void writeState(JsonObject r);
  void writeConfig(JsonObject r);
  uint32_t stateSignature();

  Controller& c_;
  bool connected_ = false;
  bool authed_ = false;
  uint16_t mtu_ = 23;
  uint8_t nonce_[NONCE_BYTES] = {};
  Cached cache_[CACHE_SLOTS];
  uint8_t cacheNext_ = 0;
  uint8_t authFailures_ = 0;
  int64_t lockedUntilMs_ = 0;
  int64_t pairingUntilMs_ = 0;
  int64_t resetAtMs_ = 0;
  uint32_t lastSignature_ = 0;
  int64_t lastPushMs_ = 0;
};

}  // namespace irrig
