// Local network API v2 (docs/PROTOCOL.md): one JSON request in, one JSON
// response out, plus sessions, ownership and rate limiting. Transport-agnostic
// — web.cpp only moves the bytes over HTTPS.
#pragma once
#include <Arduino.h>
#include <ArduinoJson.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <string>
#include "controller.h"

namespace irrig {

/**
 * Serialises access to the controller between the main loop and the web
 * server task. Hold it for every Controller or Api call.
 */
extern SemaphoreHandle_t g_stateLock;

struct StateGuard {
  StateGuard() { xSemaphoreTake(g_stateLock, portMAX_DELAY); }
  ~StateGuard() { xSemaphoreGive(g_stateLock); }
};

class Api {
 public:
  explicit Api(Controller& controller) : c_(controller) {}

  /** Call once after Controller::begin(). `setupCode` is the device's printed code. */
  void begin(const String& setupCode);

  // Pairing window (button press / first boot / after Wi-Fi setup)
  void openPairingWindow(uint32_t seconds);
  bool pairingOpen() const;
  /** After a successful Wi-Fi setup: a one-time claim token (hex) and an open pairing window. */
  String issueClaimToken(uint32_t seconds);

  struct Reply {
    std::string body;
    int status;
  };

  /**
   * Handles one request. `bearer` is the token from the Authorization header
   * (empty when absent); `client` the caller's IPv4 address, used for rate
   * limiting failed authentication.
   */
  Reply handle(const char* body, size_t length, const char* bearer, uint32_t client);

  /** Forgets every session (they live in RAM only; a restart does the same). */
  void endAllSessions();

  /** `time.set` arguments from Wi-Fi setup ({t, off, tr}); same validation as the API. */
  bool setTimeFrom(JsonObjectConst a) { return opTimeSet(a) == nullptr; }

  bool claimed() const { return c_.ownerCount() > 0; }

  /** True once a factory reset was requested and its answer had time to leave. */
  bool factoryResetDue() const { return resetAtMs_ != 0 && nowMs() >= resetAtMs_; }

  /** Fills `net.get` (Wi-Fi, address, certificate); provided by main.cpp. */
  void (*netInfo)(JsonObject out) = nullptr;

  /** Controller id shown to the app (derived from the MAC address). */
  static String deviceId();
  /** Local host name, e.g. "irrig-a1b2c3". */
  static String hostName();

 private:
  struct Cached {
    uint32_t id;
    std::string response;
  };
  static constexpr uint8_t CACHE_SLOTS = 6;
  static constexpr size_t CACHE_MAX_BYTES = 640;
  static constexpr uint8_t MAX_SESSIONS = 6;
  static constexpr uint8_t MAX_CHALLENGES = 8;
  static constexpr uint8_t MAX_CLIENTS = 8;

  struct Session {
    bool used;
    uint8_t token[TOKEN_BYTES];
    int64_t createdMs;
    int64_t lastUsedMs;
    Cached cache[CACHE_SLOTS];
    uint8_t cacheNext;
  };
  struct Challenge {
    uint8_t nonce[NONCE_BYTES];
    int64_t untilMs;
  };
  struct ClientLock {
    uint32_t ip;
    uint8_t failures;
    int64_t untilMs;
    uint32_t nextLockMs;
    int64_t lastMs;
  };

  const char* dispatch(const char* op, JsonObjectConst a, JsonDocument& res, String& detail, Session* session);
  const char* opHello(JsonObjectConst a, JsonDocument& res, String& detail);
  const char* opClaim(JsonObjectConst a, JsonDocument& res, uint32_t client, String& detail);
  const char* opAuth(JsonObjectConst a, JsonDocument& res, uint32_t client, String& detail);
  const char* opTimeSet(JsonObjectConst a);
  const char* opSchedulePut(JsonObjectConst a, JsonDocument& res, String& detail);
  const char* opAutoPut(JsonObjectConst a);
  void writeState(JsonObject r);
  void writeConfig(JsonObject r);

  Session* findSession(const char* bearer);
  void newSession(JsonDocument& res);
  bool takeChallenge(const uint8_t* nonce);
  /** LOCKED_OUT (with seconds left in `detail`) or nullptr. */
  const char* checkLockout(uint32_t client, String& detail);
  void recordFailure(uint32_t client);
  void clearFailures(uint32_t client);

  Controller& c_;
  String setupCode_;
  Session sessions_[MAX_SESSIONS] = {};
  Challenge challenges_[MAX_CHALLENGES] = {};
  uint8_t challengeNext_ = 0;
  ClientLock clients_[MAX_CLIENTS] = {};
  // Global brake on guessing from many addresses at once.
  uint16_t globalFailures_ = 0;
  int64_t globalWindowMs_ = 0;
  int64_t globalLockUntilMs_ = 0;
  uint8_t claimToken_[16] = {};
  int64_t claimTokenUntilMs_ = 0;
  int64_t pairingUntilMs_ = 0;
  int64_t resetAtMs_ = 0;
};

}  // namespace irrig
