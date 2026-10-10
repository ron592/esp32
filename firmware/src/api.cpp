#include "api.h"

#include <esp_random.h>
#include <mbedtls/md.h>

namespace irrig {

SemaphoreHandle_t g_stateLock = nullptr;

namespace {

constexpr uint8_t MAX_AUTH_FAILURES = 5;
constexpr uint32_t LOCKOUT_MS = 60000;
constexpr uint32_t MAX_LOCKOUT_MS = 900000;
constexpr int64_t CHALLENGE_MS = 30000;
constexpr int64_t SESSION_IDLE_MS = 30LL * 60 * 1000;
constexpr int64_t SESSION_MAX_MS = 12LL * 3600 * 1000;
// Across all clients: this many failures within the window pause authentication.
constexpr uint16_t GLOBAL_MAX_FAILURES = 30;
constexpr int64_t GLOBAL_WINDOW_MS = 10LL * 60 * 1000;
constexpr int64_t GLOBAL_LOCK_MS = 5LL * 60 * 1000;

const char* errorCode(Result r) {
  switch (r) {
    case RES_INVALID_ARG: return "INVALID_ARG";
    case RES_BUSY: return "BUSY";
    case RES_ALREADY_ON: return "ALREADY_ON";
    case RES_CONFLICT: return "CONFLICT";
    case RES_FULL: return "FULL";
    case RES_NOT_FOUND: return "NOT_FOUND";
    case RES_UNSUPPORTED: return "UNSUPPORTED";
    default: return nullptr;
  }
}

/** HTTP status for an error code (the body always carries the details). */
int httpStatus(const char* error) {
  if (!error) return 200;
  if (!strcmp(error, "BAD_REQUEST") || !strcmp(error, "TOO_LARGE")) return 400;
  if (!strcmp(error, "UNAUTHORIZED") || !strcmp(error, "SESSION_EXPIRED")) return 401;
  if (!strcmp(error, "AUTH_FAILED") || !strcmp(error, "PAIRING_CLOSED") || !strcmp(error, "BAD_CHALLENGE")) return 403;
  if (!strcmp(error, "LOCKED_OUT")) return 429;
  if (!strcmp(error, "UNKNOWN_OP")) return 404;
  return 409;
}

int hexNibble(char ch) {
  if (ch >= '0' && ch <= '9') return ch - '0';
  if (ch >= 'a' && ch <= 'f') return ch - 'a' + 10;
  return -1;
}

/** Parses exactly `length` bytes of lowercase hex. */
bool parseHex(const char* hex, uint8_t* out, size_t length) {
  if (!hex || strlen(hex) != length * 2) return false;
  for (size_t i = 0; i < length; i++) {
    const int hi = hexNibble(hex[i * 2]);
    const int lo = hexNibble(hex[i * 2 + 1]);
    if (hi < 0 || lo < 0) return false;
    out[i] = (uint8_t)((hi << 4) | lo);
  }
  return true;
}

String toHex(const uint8_t* data, size_t length) {
  static const char digits[] = "0123456789abcdef";
  String s;
  s.reserve(length * 2);
  for (size_t i = 0; i < length; i++) {
    s += digits[data[i] >> 4];
    s += digits[data[i] & 0x0F];
  }
  return s;
}

bool equalConstantTime(const uint8_t* a, const uint8_t* b, size_t length) {
  uint8_t diff = 0;
  for (size_t i = 0; i < length; i++) diff |= a[i] ^ b[i];
  return diff == 0;
}

/** Setup code as typed: spaces and dashes removed, lower case. */
String normaliseCode(const char* code) {
  String s;
  for (const char* p = code; *p && s.length() < 40; p++) {
    if (*p == ' ' || *p == '-') continue;
    s += (char)tolower((unsigned char)*p);
  }
  return s;
}

bool equalString(const String& a, const String& b) {
  if (a.length() != b.length() || a.length() == 0) return false;
  return equalConstantTime((const uint8_t*)a.c_str(), (const uint8_t*)b.c_str(), a.length());
}

/** Integer argument within [lo, hi]; false when missing, non-integer or out of range. */
bool intArg(JsonVariantConst v, long lo, long hi, long* out) {
  if (!v.is<long>()) return false;
  const long value = v.as<long>();
  if (value < lo || value > hi) return false;
  *out = value;
  return true;
}

std::string errorBody(uint32_t id, const char* error) {
  char buf[96];
  snprintf(buf, sizeof(buf), "{\"id\":%lu,\"ok\":false,\"e\":\"%s\"}", (unsigned long)id, error);
  return buf;
}

}  // namespace

String Api::deviceId() {
  const uint64_t mac = ESP.getEfuseMac();
  char buf[7];
  snprintf(buf, sizeof(buf), "%02X%02X%02X", (uint8_t)(mac >> 24), (uint8_t)(mac >> 32), (uint8_t)(mac >> 40));
  return String(buf);
}

String Api::hostName() {
  String id = deviceId();
  id.toLowerCase();
  return String(HOSTNAME_PREFIX) + id;
}

void Api::begin(const String& setupCode) {
  setupCode_ = setupCode;
  // A controller nobody owns yet accepts its first owner right after power-up.
  if (c_.ownerCount() == 0) openPairingWindow(PAIRING_WINDOW_BOOT_S);
}

void Api::openPairingWindow(uint32_t seconds) { pairingUntilMs_ = nowMs() + (int64_t)seconds * 1000; }

bool Api::pairingOpen() const { return nowMs() < pairingUntilMs_; }

String Api::issueClaimToken(uint32_t seconds) {
  esp_fill_random(claimToken_, sizeof(claimToken_));
  claimTokenUntilMs_ = nowMs() + (int64_t)seconds * 1000;
  openPairingWindow(seconds);
  return toHex(claimToken_, sizeof(claimToken_));
}

void Api::endAllSessions() {
  for (Session& s : sessions_) s = Session{};
}

// ── sessions, challenges, lockouts ─────────────────────────────────────────

Api::Session* Api::findSession(const char* bearer) {
  uint8_t token[TOKEN_BYTES];
  if (!parseHex(bearer, token, sizeof(token))) return nullptr;
  const int64_t t = nowMs();
  for (Session& s : sessions_) {
    if (!s.used || !equalConstantTime(s.token, token, sizeof(token))) continue;
    if (t - s.lastUsedMs > SESSION_IDLE_MS || t - s.createdMs > SESSION_MAX_MS) {
      s = Session{};
      return nullptr;
    }
    s.lastUsedMs = t;
    return &s;
  }
  return nullptr;
}

void Api::newSession(JsonDocument& res) {
  // A free slot, else the least recently used one.
  Session* slot = &sessions_[0];
  for (Session& s : sessions_) {
    if (!s.used) {
      slot = &s;
      break;
    }
    if (s.lastUsedMs < slot->lastUsedMs) slot = &s;
  }
  *slot = Session{};
  slot->used = true;
  esp_fill_random(slot->token, sizeof(slot->token));
  slot->createdMs = slot->lastUsedMs = nowMs();
  JsonObject r = res["r"].to<JsonObject>();
  r["tok"] = toHex(slot->token, sizeof(slot->token));
  r["ttl"] = (uint32_t)(SESSION_IDLE_MS / 1000);
}

bool Api::takeChallenge(const uint8_t* nonce) {
  const int64_t t = nowMs();
  for (Challenge& c : challenges_) {
    if (c.untilMs == 0 || !equalConstantTime(c.nonce, nonce, NONCE_BYTES)) continue;
    const bool fresh = t < c.untilMs;
    c = Challenge{};  // one use only, whatever the outcome
    return fresh;
  }
  return false;
}

const char* Api::checkLockout(uint32_t client, String& detail) {
  const int64_t t = nowMs();
  int64_t until = t < globalLockUntilMs_ ? globalLockUntilMs_ : 0;
  for (const ClientLock& c : clients_) {
    if (c.ip == client && t < c.untilMs && c.untilMs > until) until = c.untilMs;
  }
  if (!until) return nullptr;
  detail = String((uint32_t)((until - t + 999) / 1000));
  return "LOCKED_OUT";
}

void Api::recordFailure(uint32_t client) {
  const int64_t t = nowMs();
  if (t - globalWindowMs_ > GLOBAL_WINDOW_MS) {
    globalWindowMs_ = t;
    globalFailures_ = 0;
  }
  if (++globalFailures_ >= GLOBAL_MAX_FAILURES) {
    globalFailures_ = 0;
    globalLockUntilMs_ = t + GLOBAL_LOCK_MS;
    Serial.println("Authentication paused: too many failures from the network");
  }
  ClientLock* slot = nullptr;
  for (ClientLock& c : clients_) {
    if (c.ip == client) {
      slot = &c;
      break;
    }
  }
  if (!slot) {
    slot = &clients_[0];
    for (ClientLock& c : clients_) {
      if (c.lastMs < slot->lastMs) slot = &c;
    }
    *slot = ClientLock{ client, 0, 0, LOCKOUT_MS, t };
  }
  slot->lastMs = t;
  if (++slot->failures >= MAX_AUTH_FAILURES) {
    // Each further lockout of the same client lasts twice as long, up to 15 minutes.
    slot->failures = 0;
    slot->untilMs = t + slot->nextLockMs;
    slot->nextLockMs = min(slot->nextLockMs * 2, MAX_LOCKOUT_MS);
  }
}

void Api::clearFailures(uint32_t client) {
  for (ClientLock& c : clients_) {
    if (c.ip == client) c = ClientLock{};
  }
}

// ── requests ───────────────────────────────────────────────────────────────

Api::Reply Api::handle(const char* body, size_t length, const char* bearer, uint32_t client) {
  if (length > MAX_MESSAGE_SIZE) return { errorBody(0, "TOO_LARGE"), 400 };
  JsonDocument req;
  const DeserializationError parseError = deserializeJson(req, body, length);
  const uint32_t id = req["id"] | 0UL;
  const char* op = req["op"] | "";
  if (parseError || !req.is<JsonObject>() || id == 0 || op[0] == '\0') return { errorBody(0, "BAD_REQUEST"), 400 };

  const bool open = !strcmp(op, "hello") || !strcmp(op, "claim") || !strcmp(op, "auth");
  Session* session = nullptr;
  if (!open) {
    session = findSession(bearer);
    if (!session) {
      const char* error = (bearer && bearer[0]) ? "SESSION_EXPIRED" : "UNAUTHORIZED";
      return { errorBody(id, error), 401 };
    }
    // Duplicate command id within this session: answer from the cache, never execute twice.
    for (const Cached& entry : session->cache) {
      if (entry.id == id && !entry.response.empty()) return { entry.response, 200 };
    }
  }

  JsonDocument res;
  res["id"] = id;
  String detail;
  const char* error = nullptr;
  if (!strcmp(op, "hello")) error = opHello(req["a"].as<JsonObjectConst>(), res, detail);
  else if (!strcmp(op, "claim")) error = opClaim(req["a"].as<JsonObjectConst>(), res, client, detail);
  else if (!strcmp(op, "auth")) error = opAuth(req["a"].as<JsonObjectConst>(), res, client, detail);
  else error = dispatch(op, req["a"].as<JsonObjectConst>(), res, detail, session);
  if (error) {
    res.remove("r");
    res["ok"] = false;
    res["e"] = error;
    if (detail.length()) res["m"] = detail;
  } else {
    res["ok"] = true;
  }
  std::string out;
  serializeJson(res, out);
  // Large answers are plain reads, which are harmless to execute again.
  if (session && session->used && out.size() <= CACHE_MAX_BYTES) {
    session->cache[session->cacheNext] = { id, out };
    session->cacheNext = (session->cacheNext + 1) % CACHE_SLOTS;
  }
  return { out, httpStatus(error) };
}

const char* Api::dispatch(const char* op, JsonObjectConst a, JsonDocument& res, String& detail, Session* session) {
  if (!strcmp(op, "session.end")) {
    *session = Session{};
    return nullptr;
  }
  if (!strcmp(op, "net.get")) {
    JsonObject r = res["r"].to<JsonObject>();
    if (netInfo) netInfo(r);
    r["ts"] = (uint8_t)c_.timeSource();
    return nullptr;
  }
  if (!strcmp(op, "cfg.get")) {
    writeConfig(res["r"].to<JsonObject>());
    return nullptr;
  }
  if (!strcmp(op, "state.get")) {
    writeState(res["r"].to<JsonObject>());
    return nullptr;
  }
  if (!strcmp(op, "zone.start")) {
    long zone, duration;
    if (!intArg(a["z"], 0, ZONE_COUNT - 1, &zone)) {
      detail = "z";
      return "INVALID_ARG";
    }
    if (!intArg(a["dur"], 1, MAX_RUN_S, &duration)) {
      detail = "dur";
      return "INVALID_ARG";
    }
    const Result r = c_.startManual((uint8_t)zone, (uint32_t)duration);
    if (r != RES_OK) return errorCode(r);
    writeState(res["r"].to<JsonObject>());
    return nullptr;
  }
  if (!strcmp(op, "zone.stop")) {
    long zone;
    if (!intArg(a["z"], 0, ZONE_COUNT - 1, &zone)) {
      detail = "z";
      return "INVALID_ARG";
    }
    c_.stopManual((uint8_t)zone);
    writeState(res["r"].to<JsonObject>());
    return nullptr;
  }
  if (!strcmp(op, "stop.all")) {
    c_.stopAll();
    writeState(res["r"].to<JsonObject>());
    return nullptr;
  }
  if (!strcmp(op, "time.set")) {
    const char* error = opTimeSet(a);
    if (!error) writeState(res["r"].to<JsonObject>());
    return error;
  }
  if (!strcmp(op, "sched.list")) {
    JsonArray items = res["r"]["items"].to<JsonArray>();
    for (uint8_t i = 0; i < c_.scheduleCount(); i++) {
      const Schedule& s = c_.schedule(i);
      JsonObject o = items.add<JsonObject>();
      o["id"] = s.id;
      o["en"] = s.enabled ? 1 : 0;
      o["z"] = s.zone;
      o["d"] = s.days;
      o["h"] = s.hour;
      o["m"] = s.minute;
      o["dur"] = s.durationS;
      o["n"] = s.name;
    }
    return nullptr;
  }
  if (!strcmp(op, "sched.put")) return opSchedulePut(a, res, detail);
  if (!strcmp(op, "sched.del")) {
    long id;
    if (!intArg(a["id"], 1, 0xFFFF, &id)) return "INVALID_ARG";
    // Deleting something already gone is a success, so a repeated command is safe.
    c_.deleteSchedule((uint16_t)id);
    return nullptr;
  }
  if (!strcmp(op, "auto.list")) {
    JsonArray items = res["r"]["items"].to<JsonArray>();
    if (SENSOR_COUNT > 0) {
      for (uint8_t z = 0; z < ZONE_COUNT; z++) {
        const AutoRule& rule = c_.autoRule(z);
        JsonObject o = items.add<JsonObject>();
        o["z"] = z;
        o["en"] = rule.enabled ? 1 : 0;
        o["s"] = rule.sensor;
        o["lo"] = rule.startBelow;
        o["hi"] = rule.stopAbove;
        o["max"] = rule.maxRunS;
        o["gap"] = rule.minIntervalS;
      }
    }
    return nullptr;
  }
  if (!strcmp(op, "auto.put")) return opAutoPut(a);
  if (!strcmp(op, "zone.name")) {
    long zone;
    const char* name = a["n"] | (const char*)nullptr;
    if (!intArg(a["z"], 0, ZONE_COUNT - 1, &zone) || !name) return "INVALID_ARG";
    return errorCode(c_.setZoneName((uint8_t)zone, name));
  }
  if (!strcmp(op, "valve.pulse")) {
    if (!a["ms"].is<long>()) return "INVALID_ARG";
    return errorCode(c_.setValvePulseMs(a["ms"].as<long>()));
  }
  if (!strcmp(op, "factory.reset")) {
    // Answer first; the main loop wipes and restarts shortly after. Wi-Fi
    // settings and certificates stay: a network reset needs the button.
    c_.stopAll();
    resetAtMs_ = nowMs() + 400;
    return nullptr;
  }
  detail = op;
  return "UNKNOWN_OP";
}

const char* Api::opHello(JsonObjectConst a, JsonDocument& res, String& detail) {
  if ((a["proto"] | 0) != PROTOCOL_VERSION) {
    detail = String(PROTOCOL_VERSION);
    return "UNSUPPORTED_VERSION";
  }
  Challenge& c = challenges_[challengeNext_];
  challengeNext_ = (challengeNext_ + 1) % MAX_CHALLENGES;
  esp_fill_random(c.nonce, sizeof(c.nonce));
  c.untilMs = nowMs() + CHALLENGE_MS;

  JsonObject r = res["r"].to<JsonObject>();
  r["proto"] = PROTOCOL_VERSION;
  r["fw"] = FIRMWARE_VERSION;
  r["model"] = BOARD_MODEL;
  r["dev"] = deviceId();
  r["host"] = hostName();
  r["claimed"] = c_.ownerCount() > 0;
  r["pairing"] = pairingOpen();
  r["nonce"] = toHex(c.nonce, sizeof(c.nonce));
  return nullptr;
}

const char* Api::opClaim(JsonObjectConst a, JsonDocument& res, uint32_t client, String& detail) {
  if (const char* locked = checkLockout(client, detail)) return locked;
  uint8_t key[KEY_BYTES];
  const char* code = a["code"] | (const char*)nullptr;
  if (!parseHex(a["key"] | (const char*)nullptr, key, sizeof(key)) || !code) return "INVALID_ARG";
  // New owners are only accepted while someone has physical access…
  if (!pairingOpen()) return "PAIRING_CLOSED";
  // …and can prove it: the code on the label, or the token from Wi-Fi setup.
  const String typed = normaliseCode(code);
  bool tokenOk = false;
  uint8_t token[sizeof(claimToken_)];
  if (nowMs() < claimTokenUntilMs_ && parseHex(typed.c_str(), token, sizeof(token))) {
    tokenOk = equalConstantTime(token, claimToken_, sizeof(token));
  }
  if (!tokenOk && !equalString(typed, setupCode_)) {
    recordFailure(client);
    return "AUTH_FAILED";
  }
  if (!c_.hasOwner(key) && c_.addOwner(key) != RES_OK) return "OWNERS_FULL";
  if (tokenOk) claimTokenUntilMs_ = 0;  // one use only
  pairingUntilMs_ = 0;
  clearFailures(client);
  newSession(res);
  return nullptr;
}

const char* Api::opAuth(JsonObjectConst a, JsonDocument& res, uint32_t client, String& detail) {
  if (const char* locked = checkLockout(client, detail)) return locked;
  uint8_t message[NONCE_BYTES * 2];
  uint8_t proof[32];
  if (!parseHex(a["n"] | (const char*)nullptr, message, NONCE_BYTES) ||
      !parseHex(a["cn"] | (const char*)nullptr, message + NONCE_BYTES, NONCE_BYTES) ||
      !parseHex(a["mac"] | (const char*)nullptr, proof, sizeof(proof))) {
    return "INVALID_ARG";
  }
  // The challenge must be one this controller issued, unused and recent. A
  // stale one is not a guess (nothing was checked), so it does not count
  // towards the lockout — otherwise flooding `hello` could lock owners out.
  if (!takeChallenge(message)) return "BAD_CHALLENGE";
  // Proof of key possession: HMAC-SHA256(ownerKey, controllerNonce || clientNonce).
  const mbedtls_md_info_t* sha256 = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  bool match = false;
  for (uint8_t i = 0; i < c_.ownerCount(); i++) {
    uint8_t expected[32];
    if (mbedtls_md_hmac(sha256, c_.ownerKey(i), KEY_BYTES, message, sizeof(message), expected) != 0) continue;
    if (equalConstantTime(expected, proof, sizeof(proof))) match = true;
  }
  if (!match) {
    recordFailure(client);
    return "AUTH_FAILED";
  }
  clearFailures(client);
  newSession(res);
  return nullptr;
}

const char* Api::opTimeSet(JsonObjectConst a) {
  if (!a["t"].is<uint32_t>()) return "INVALID_ARG";
  long offset;
  if (!intArg(a["off"], -840, 840, &offset)) return "INVALID_ARG";
  TzInfo tz = {};
  tz.offsetMin = (int16_t)offset;
  JsonArrayConst transitions = a["tr"];
  if (transitions.size() > 8) return "INVALID_ARG";
  for (JsonArrayConst entry : transitions) {
    long newOffset;
    if (!entry[0].is<uint32_t>() || !intArg(entry[1], -840, 840, &newOffset)) return "INVALID_ARG";
    tz.tr[tz.count++] = { entry[0].as<uint32_t>(), (int16_t)newOffset };
  }
  return errorCode(c_.setTime(a["t"].as<uint32_t>(), tz));
}

const char* Api::opSchedulePut(JsonObjectConst a, JsonDocument& res, String& detail) {
  JsonObjectConst s = a["s"];
  const char* name = s["n"] | (const char*)nullptr;
  long id, enabled, zone, days, hour, minute, duration;
  if (!name || strlen(name) > MAX_NAME_BYTES || !intArg(s["id"], 0, 0xFFFF, &id) || !intArg(s["en"], 0, 1, &enabled) ||
      !intArg(s["z"], 0, ZONE_COUNT - 1, &zone) || !intArg(s["d"], 1, 0x7F, &days) || !intArg(s["h"], 0, 23, &hour) ||
      !intArg(s["m"], 0, 59, &minute) || !intArg(s["dur"], 60, MAX_RUN_S, &duration)) {
    return "INVALID_ARG";
  }
  Schedule schedule = {};
  schedule.id = (uint16_t)id;
  schedule.enabled = enabled == 1;
  schedule.zone = (uint8_t)zone;
  schedule.days = (uint8_t)days;
  schedule.hour = (uint8_t)hour;
  schedule.minute = (uint8_t)minute;
  schedule.durationS = (uint16_t)duration;
  strlcpy(schedule.name, name, sizeof(schedule.name));
  uint16_t storedId = 0, conflictId = 0;
  const Result r = c_.putSchedule(schedule, &storedId, &conflictId);
  if (r == RES_CONFLICT) detail = String(conflictId);
  if (r != RES_OK) return errorCode(r);
  res["r"]["id"] = storedId;
  return nullptr;
}

const char* Api::opAutoPut(JsonObjectConst a) {
  if (SENSOR_COUNT == 0) return "UNSUPPORTED";
  JsonObjectConst r = a["r"];
  long zone, enabled, sensor, lo, hi, maxRun, gap;
  if (!intArg(r["z"], 0, ZONE_COUNT - 1, &zone) || !intArg(r["en"], 0, 1, &enabled) || !intArg(r["s"], 0, 255, &sensor) ||
      !intArg(r["lo"], 0, 95, &lo) || !intArg(r["hi"], 5, 100, &hi) || !intArg(r["max"], 60, MAX_RUN_S, &maxRun) ||
      !intArg(r["gap"], 300, 7L * 86400, &gap)) {
    return "INVALID_ARG";
  }
  AutoRule rule = { enabled == 1, (uint8_t)sensor, (uint8_t)lo, (uint8_t)hi, (uint16_t)maxRun, (uint32_t)gap };
  return errorCode(c_.putAutoRule((uint8_t)zone, rule));
}

void Api::writeConfig(JsonObject r) {
  JsonArray zones = r["zones"].to<JsonArray>();
  for (uint8_t z = 0; z < ZONE_COUNT; z++) zones.add<JsonObject>()["n"] = c_.zoneName(z);
  JsonArray sensors = r["sensors"].to<JsonArray>();
  for (uint8_t i = 0; i < SENSOR_COUNT; i++) {
    JsonObject o = sensors.add<JsonObject>();
    o["k"] = "soil";
    o["u"] = "%";
    o["n"] = SENSORS[i].name ? SENSORS[i].name : "";
    o["z"] = SENSORS[i].zone;
  }
  JsonObject caps = r["caps"].to<JsonObject>();
  caps["mc"] = MAX_CONCURRENT_ZONES;
  caps["ms"] = MAX_SCHEDULES;
  caps["mr"] = MAX_RUN_S;
  caps["auto"] = SENSOR_COUNT > 0;
  // Only with the latching valve driver, whose pulse length is a setting.
  if (c_.valvePulseAdjustable()) r["pulse"] = c_.valvePulseMs();
}

void Api::writeState(JsonObject r) {
  const int64_t t = nowMs();
  r["t"] = c_.epoch();
  r["tv"] = c_.timeValid() ? 1 : 0;
  r["off"] = c_.utcOffsetMin();
  r["up"] = c_.uptimeS();
  JsonArray zones = r["z"].to<JsonArray>();
  for (uint8_t z = 0; z < ZONE_COUNT; z++) {
    const ZoneRun& run = c_.run(z);
    JsonArray e = zones.add<JsonArray>();
    e.add(run.on ? 1 : 0);
    e.add(c_.remainingS(z));
    e.add(run.on ? (uint8_t)run.source : 0);
    e.add(run.on ? run.totalS : 0);
    e.add((uint8_t)c_.lastStop(z));
  }
  JsonArray sensors = r["s"].to<JsonArray>();
  for (uint8_t i = 0; i < SENSOR_COUNT; i++) {
    const SensorReading& reading = c_.sensor(i);
    JsonArray e = sensors.add<JsonArray>();
    e.add((uint8_t)c_.sensorStatus(i));
    e.add((int)lroundf(reading.value * 10));
    e.add((uint32_t)((t - reading.lastValidMs) / 1000));
  }
  JsonArray autos = r["a"].to<JsonArray>();
  for (uint8_t z = 0; z < ZONE_COUNT; z++) autos.add((uint8_t)c_.autoStatus(z));
  uint16_t nextId;
  uint32_t nextAt;
  if (c_.nextScheduled(&nextId, &nextAt)) {
    JsonArray next = r["nx"].to<JsonArray>();
    next.add(nextId);
    next.add(nextAt);
  } else {
    r["nx"] = nullptr;
  }
  JsonArray faults = r["f"].to<JsonArray>();
  if (!c_.timeValid()) faults.add("TIME");
  JsonArray rev = r["rev"].to<JsonArray>();
  rev.add(c_.revSchedules());
  rev.add(c_.revAutomation());
  rev.add(c_.revConfig());
}

}  // namespace irrig
