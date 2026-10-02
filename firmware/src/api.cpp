#include "api.h"

#include <esp_random.h>
#include <mbedtls/md.h>

namespace irrig {

namespace {

constexpr uint8_t MAX_AUTH_FAILURES = 5;
constexpr int64_t LOCKOUT_MS = 60000;
constexpr int64_t HEARTBEAT_MS = 10000;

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

/** Integer argument within [lo, hi]; false when missing, non-integer or out of range. */
bool intArg(JsonVariantConst v, long lo, long hi, long* out) {
  if (!v.is<long>()) return false;
  const long value = v.as<long>();
  if (value < lo || value > hi) return false;
  *out = value;
  return true;
}

}  // namespace

String Api::deviceId() {
  const uint64_t mac = ESP.getEfuseMac();
  char buf[7];
  snprintf(buf, sizeof(buf), "%02X%02X%02X", (uint8_t)(mac >> 24), (uint8_t)(mac >> 32), (uint8_t)(mac >> 40));
  return String(buf);
}

void Api::begin() {
  // A controller nobody owns yet accepts its first owner right after power-up.
  if (c_.ownerCount() == 0) openPairingWindow(PAIRING_WINDOW_BOOT_S);
}

void Api::onConnect(uint16_t mtu) {
  connected_ = true;
  authed_ = false;
  mtu_ = mtu;
  esp_fill_random(nonce_, sizeof(nonce_));
  for (Cached& entry : cache_) {
    entry.id = 0;
    entry.response.clear();
  }
  cacheNext_ = 0;
}

void Api::onDisconnect() {
  connected_ = false;
  authed_ = false;
}

void Api::openPairingWindow(uint32_t seconds) { pairingUntilMs_ = nowMs() + (int64_t)seconds * 1000; }

bool Api::pairingOpen() const { return nowMs() < pairingUntilMs_; }

std::string Api::handle(const uint8_t* data, size_t length) {
  JsonDocument req;
  const DeserializationError parseError = deserializeJson(req, data, length);
  const uint32_t id = req["id"] | 0UL;
  const char* op = req["op"] | "";
  if (parseError || id == 0 || op[0] == '\0') return "{\"id\":0,\"ok\":false,\"e\":\"BAD_REQUEST\"}";

  // Duplicate command id: answer from the cache, never execute twice.
  for (const Cached& entry : cache_) {
    if (entry.id == id) return entry.response;
  }

  JsonDocument res;
  res["id"] = id;
  String detail;
  const char* error = dispatch(op, req["a"].as<JsonObjectConst>(), res, detail);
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
  if (out.size() <= CACHE_MAX_BYTES) {
    cache_[cacheNext_] = { id, out };
    cacheNext_ = (cacheNext_ + 1) % CACHE_SLOTS;
  }
  return out;
}

const char* Api::dispatch(const char* op, JsonObjectConst a, JsonDocument& res, String& detail) {
  if (!strcmp(op, "hello")) return opHello(a, res, detail);
  if (!strcmp(op, "claim")) return opClaim(a);
  if (!strcmp(op, "auth")) return opAuth(a);
  if (!authed_) return "UNAUTHORIZED";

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
  if (!strcmp(op, "factory.reset")) {
    // Answer first; the main loop wipes and restarts shortly after.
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
  JsonObject r = res["r"].to<JsonObject>();
  r["proto"] = PROTOCOL_VERSION;
  r["fw"] = FIRMWARE_VERSION;
  r["model"] = BOARD_MODEL;
  r["dev"] = deviceId();
  r["claimed"] = c_.ownerCount() > 0;
  r["pairing"] = pairingOpen();
  r["nonce"] = toHex(nonce_, sizeof(nonce_));
  r["mtu"] = mtu_;
  return nullptr;
}

const char* Api::opClaim(JsonObjectConst a) {
  uint8_t key[KEY_BYTES];
  if (!parseHex(a["key"] | (const char*)nullptr, key, sizeof(key))) return "INVALID_ARG";
  if (!c_.hasOwner(key)) {
    // New owners are only accepted while someone has physical access.
    if (!pairingOpen()) return "PAIRING_CLOSED";
    if (c_.addOwner(key) != RES_OK) return "OWNERS_FULL";
    pairingUntilMs_ = 0;
  }
  authed_ = true;
  return nullptr;
}

const char* Api::opAuth(JsonObjectConst a) {
  if (nowMs() < lockedUntilMs_) return "LOCKED_OUT";
  uint8_t message[NONCE_BYTES * 2];
  uint8_t proof[32];
  memcpy(message, nonce_, NONCE_BYTES);
  if (!parseHex(a["cn"] | (const char*)nullptr, message + NONCE_BYTES, NONCE_BYTES) ||
      !parseHex(a["mac"] | (const char*)nullptr, proof, sizeof(proof))) {
    return "INVALID_ARG";
  }
  // Proof of key possession: HMAC-SHA256(ownerKey, controllerNonce || clientNonce).
  const mbedtls_md_info_t* sha256 = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  bool match = false;
  for (uint8_t i = 0; i < c_.ownerCount(); i++) {
    uint8_t expected[32];
    if (mbedtls_md_hmac(sha256, c_.ownerKey(i), KEY_BYTES, message, sizeof(message), expected) != 0) continue;
    uint8_t diff = 0;
    for (uint8_t k = 0; k < sizeof(expected); k++) diff |= expected[k] ^ proof[k];
    if (diff == 0) match = true;
  }
  if (!match) {
    if (++authFailures_ >= MAX_AUTH_FAILURES) {
      authFailures_ = 0;
      lockedUntilMs_ = nowMs() + LOCKOUT_MS;
    }
    return "AUTH_FAILED";
  }
  authFailures_ = 0;
  authed_ = true;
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

  lastSignature_ = stateSignature();
  lastPushMs_ = t;
}

/** Hash of everything whose change is worth telling the phone about right away. */
uint32_t Api::stateSignature() {
  uint32_t h = 2166136261UL;
  auto mix = [&h](uint32_t v) {
    for (uint8_t i = 0; i < 4; i++) {
      h ^= (v >> (i * 8)) & 0xFF;
      h *= 16777619UL;
    }
  };
  mix(c_.timeValid());
  mix((uint32_t)c_.utcOffsetMin());
  for (uint8_t z = 0; z < ZONE_COUNT; z++) {
    mix(c_.run(z).on);
    mix(c_.run(z).source);
    mix(c_.lastStop(z));
    mix(c_.autoStatus(z));
  }
  for (uint8_t i = 0; i < SENSOR_COUNT; i++) {
    mix(c_.sensorStatus(i));
    mix((uint32_t)lroundf(c_.sensor(i).value));
  }
  uint16_t nextId = 0;
  uint32_t nextAt = 0;
  if (c_.nextScheduled(&nextId, &nextAt)) {
    mix(nextId);
    mix(nextAt);
  }
  mix(c_.revSchedules());
  mix(c_.revAutomation());
  mix(c_.revConfig());
  return h;
}

std::string Api::pollStateEvent() {
  if (!connected_ || !authed_) return std::string();
  if (stateSignature() == lastSignature_ && nowMs() - lastPushMs_ < HEARTBEAT_MS) return std::string();
  JsonDocument doc;
  doc["ev"] = "state";
  writeState(doc["d"].to<JsonObject>());
  std::string out;
  serializeJson(doc, out);
  return out;
}

}  // namespace irrig
