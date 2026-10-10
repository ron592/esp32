#include "controller.h"

#include <Preferences.h>
#include <esp_timer.h>

#if RTC_DS3231
#include <Wire.h>
#endif

namespace irrig {

namespace {

constexpr int32_t DAY_S = 86400;
constexpr int32_t WEEK_S = 7 * DAY_S;
// A schedule fires if the controller notices its start time within this window.
constexpr int32_t SCHEDULE_GRACE_S = 120;
constexpr uint32_t MIN_VALID_EPOCH = 1700000000UL;
constexpr uint8_t STORAGE_VERSION = 1;
constexpr uint8_t VALVE_IDLE_LEVEL = (VALVE_ACTIVE_LEVEL == HIGH) ? LOW : HIGH;

Preferences prefs;

struct ScheduleBlob {
  uint8_t version;
  uint8_t count;
  uint16_t nextId;
  Schedule items[MAX_SCHEDULES];
};

struct AutoBlob {
  uint8_t version;
  uint8_t zones;
  AutoRule rules[ZONE_COUNT];
};

struct OwnerBlob {
  uint8_t version;
  uint8_t count;
  uint8_t keys[MAX_OWNERS][KEY_BYTES];
};

struct NameBlob {
  uint8_t version;
  uint8_t zones;
  char names[ZONE_COUNT][MAX_NAME_BYTES + 1];
};

struct TzBlob {
  uint8_t version;
  TzInfo tz;
};

struct ValveBlob {
  uint8_t version;
  uint8_t pulseMs;
};

constexpr bool validPulseMs(long ms) {
  return ms == 0 || (ms >= VALVE_PULSE_MIN_MS && ms <= VALVE_PULSE_MAX_MS && ms % VALVE_PULSE_STEP_MS == 0);
}
#if VALVE_DRIVER_LATCHING
static_assert(validPulseMs(LATCH_PULSE_MS), "LATCH_PULSE_MS: 0 (continuous) or 20 to 100 in steps of 10");
#endif

template <typename T>
bool loadBlob(const char* key, T& blob) {
  if (prefs.getBytesLength(key) != sizeof(T)) return false;
  if (prefs.getBytes(key, &blob, sizeof(T)) != sizeof(T)) return false;
  return blob.version == STORAGE_VERSION;
}

uint16_t readSensorRaw(uint8_t pin) {
  // 8 samples, drop the extremes, average the rest.
  uint32_t sum = 0;
  uint16_t lo = 0xFFFF, hi = 0;
  for (uint8_t i = 0; i < 8; i++) {
    uint16_t v = analogRead(pin);
    sum += v;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return (uint16_t)((sum - lo - hi) / 6);
}

bool overlap(int32_t aStart, int32_t aLen, int32_t bStart, int32_t bLen, int32_t* from, int32_t* to) {
  // Compare against the neighbouring weeks too, for runs that cross Saturday midnight.
  for (int32_t shift = -WEEK_S; shift <= WEEK_S; shift += WEEK_S) {
    int32_t f = max(aStart, bStart + shift);
    int32_t t = min(aStart + aLen, bStart + shift + bLen);
    if (f < t) {
      *from = f;
      *to = t;
      return true;
    }
  }
  return false;
}

#if RTC_DS3231
constexpr uint8_t DS3231_ADDR = 0x68;

uint8_t bcd2bin(uint8_t v) { return (v >> 4) * 10 + (v & 0x0F); }
uint8_t bin2bcd(uint8_t v) { return ((v / 10) << 4) | (v % 10); }

// Days since 1970-01-01 for a civil date (proleptic Gregorian).
int32_t daysFromCivil(int32_t y, uint8_t m, uint8_t d) {
  y -= m <= 2;
  const int32_t era = (y >= 0 ? y : y - 399) / 400;
  const uint32_t yoe = (uint32_t)(y - era * 400);
  const uint32_t doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
  const uint32_t doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  return era * 146097 + (int32_t)doe - 719468;
}

bool rtcRead(uint32_t* epoch) {
  Wire.beginTransmission(DS3231_ADDR);
  Wire.write(0x0F);
  if (Wire.endTransmission() != 0) return false;
  if (Wire.requestFrom(DS3231_ADDR, (uint8_t)1) != 1) return false;
  // Oscillator-stop flag: the RTC lost power and its time is not trustworthy.
  if (Wire.read() & 0x80) return false;
  Wire.beginTransmission(DS3231_ADDR);
  Wire.write(0x00);
  if (Wire.endTransmission() != 0) return false;
  if (Wire.requestFrom(DS3231_ADDR, (uint8_t)7) != 7) return false;
  uint8_t ss = bcd2bin(Wire.read() & 0x7F);
  uint8_t mm = bcd2bin(Wire.read());
  uint8_t hh = bcd2bin(Wire.read() & 0x3F);
  Wire.read();  // weekday
  uint8_t d = bcd2bin(Wire.read());
  uint8_t mo = bcd2bin(Wire.read() & 0x1F);
  uint16_t y = 2000 + bcd2bin(Wire.read());
  uint32_t t = (uint32_t)daysFromCivil(y, mo, d) * DAY_S + hh * 3600UL + mm * 60UL + ss;
  if (t < MIN_VALID_EPOCH) return false;
  *epoch = t;
  return true;
}

void rtcWrite(uint32_t epoch) {
  time_t t = epoch;
  struct tm tm;
  gmtime_r(&t, &tm);
  Wire.beginTransmission(DS3231_ADDR);
  Wire.write(0x00);
  Wire.write(bin2bcd(tm.tm_sec));
  Wire.write(bin2bcd(tm.tm_min));
  Wire.write(bin2bcd(tm.tm_hour));
  Wire.write(bin2bcd(tm.tm_wday + 1));
  Wire.write(bin2bcd(tm.tm_mday));
  Wire.write(bin2bcd(tm.tm_mon + 1));
  Wire.write(bin2bcd(tm.tm_year % 100));
  Wire.endTransmission();
  // Clear the oscillator-stop flag.
  Wire.beginTransmission(DS3231_ADDR);
  Wire.write(0x0F);
  Wire.write(0x00);
  Wire.endTransmission();
}
#endif

}  // namespace

int64_t nowMs() { return esp_timer_get_time() / 1000; }

// ── start-up ───────────────────────────────────────────────────────────────

void Controller::begin() {
  // Valves first: drive every output to its OFF level before anything else.
  for (uint8_t z = 0; z < ZONE_COUNT; z++) {
    digitalWrite(ZONE_PINS[z], VALVE_IDLE_LEVEL);
    pinMode(ZONE_PINS[z], OUTPUT);
    digitalWrite(ZONE_PINS[z], VALVE_IDLE_LEVEL);
#if VALVE_DRIVER_LATCHING
    digitalWrite(ZONE_CLOSE_PINS[z], VALVE_IDLE_LEVEL);
    pinMode(ZONE_CLOSE_PINS[z], OUTPUT);
    digitalWrite(ZONE_CLOSE_PINS[z], VALVE_IDLE_LEVEL);
#endif
  }
  const int64_t t = nowMs();
  for (uint8_t z = 0; z < ZONE_COUNT; z++) {
    runs_[z] = {};
    lastStop_[z] = STOP_NONE;
    // Automation waits a full interval after a restart before it may water.
    autoLastEndMs_[z] = t;
    autoStatus_[z] = AUTO_OFF;
    autos_[z] = { false, 0, 30, 45, (uint16_t)min(900, MAX_RUN_S), 3600 };
    for (uint8_t i = 0; i < SENSOR_COUNT; i++) {
      if (SENSORS[i].zone == (int8_t)z) {
        autos_[z].sensor = i;
        break;
      }
    }
  }
  for (uint8_t i = 0; i < MAX_SCHEDULES; i++) lastFiredDay_[i] = -1;
  for (uint8_t i = 0; i < SENSOR_COUNT; i++) {
    pinMode(SENSORS[i].pin, INPUT);
    sensors_[i] = { 0, t, false };
  }

  prefs.begin("irrig", false);
  load();
#if VALVE_DRIVER_LATCHING
  // A latching valve keeps its last position; close each one explicitly,
  // with the stored pulse length (hence after load()).
  for (uint8_t z = 0; z < ZONE_COUNT; z++) writeValve(z, false);
#endif

#if RTC_DS3231
  Wire.begin(RTC_SDA_PIN, RTC_SCL_PIN);
  uint32_t rtcEpoch;
  if (rtcRead(&rtcEpoch)) {
    syncEpoch_ = rtcEpoch;
    syncMs_ = nowMs();
    timeValid_ = true;
    timeSource_ = TIME_RTC;
  }
#endif
  sampleSensors(true);
}

void Controller::load() {
  ScheduleBlob sb;
  if (loadBlob("sched", sb) && sb.count <= MAX_SCHEDULES) {
    scheduleCount_ = sb.count;
    nextScheduleId_ = sb.nextId ? sb.nextId : 1;
    memcpy(schedules_, sb.items, sizeof(schedules_));
  }
  AutoBlob ab;
  if (loadBlob("auto", ab) && ab.zones == ZONE_COUNT) memcpy(autos_, ab.rules, sizeof(autos_));
  OwnerBlob ob;
  if (loadBlob("owners", ob) && ob.count <= MAX_OWNERS) {
    ownerCount_ = ob.count;
    memcpy(owners_, ob.keys, sizeof(owners_));
  }
  NameBlob nb;
  if (loadBlob("names", nb) && nb.zones == ZONE_COUNT) memcpy(zoneNames_, nb.names, sizeof(zoneNames_));
  TzBlob tb;
  if (loadBlob("tz", tb) && tb.tz.count <= 8) tz_ = tb.tz;
#if VALVE_DRIVER_LATCHING
  ValveBlob vb;
  if (loadBlob("valve", vb) && validPulseMs(vb.pulseMs)) valvePulseMs_ = vb.pulseMs;
#endif
}

void Controller::saveSchedules() {
  ScheduleBlob sb = {};
  sb.version = STORAGE_VERSION;
  sb.count = scheduleCount_;
  sb.nextId = nextScheduleId_;
  memcpy(sb.items, schedules_, sizeof(schedules_));
  prefs.putBytes("sched", &sb, sizeof(sb));
}

void Controller::saveAutos() {
  AutoBlob ab = {};
  ab.version = STORAGE_VERSION;
  ab.zones = ZONE_COUNT;
  memcpy(ab.rules, autos_, sizeof(autos_));
  prefs.putBytes("auto", &ab, sizeof(ab));
}

void Controller::saveOwners() {
  OwnerBlob ob = {};
  ob.version = STORAGE_VERSION;
  ob.count = ownerCount_;
  memcpy(ob.keys, owners_, sizeof(owners_));
  prefs.putBytes("owners", &ob, sizeof(ob));
}

void Controller::saveNames() {
  NameBlob nb = {};
  nb.version = STORAGE_VERSION;
  nb.zones = ZONE_COUNT;
  memcpy(nb.names, zoneNames_, sizeof(zoneNames_));
  prefs.putBytes("names", &nb, sizeof(nb));
}

void Controller::saveTz() {
  TzBlob tb = {};
  tb.version = STORAGE_VERSION;
  tb.tz = tz_;
  prefs.putBytes("tz", &tb, sizeof(tb));
}

void Controller::saveValve() {
  ValveBlob vb = {};
  vb.version = STORAGE_VERSION;
  vb.pulseMs = valvePulseMs_;
  prefs.putBytes("valve", &vb, sizeof(vb));
}

void Controller::factoryReset() {
  stopAll();
  prefs.clear();
}

// ── valves ─────────────────────────────────────────────────────────────────

void Controller::writeValve(uint8_t zone, bool open) {
#if VALVE_DRIVER_LATCHING
  // Never drive the open and close outputs of one valve at the same time.
  digitalWrite(ZONE_PINS[zone], VALVE_IDLE_LEVEL);
  digitalWrite(ZONE_CLOSE_PINS[zone], VALVE_IDLE_LEVEL);
  if (open && valvePulseMs_ == 0) {
    // Continuous: the open output stays active until the zone is stopped.
    digitalWrite(ZONE_PINS[zone], VALVE_ACTIVE_LEVEL);
    return;
  }
  const uint8_t pin = open ? ZONE_PINS[zone] : ZONE_CLOSE_PINS[zone];
  digitalWrite(pin, VALVE_ACTIVE_LEVEL);
  // Closing after a continuous run has no chosen length: use the longest.
  delay(valvePulseMs_ ? valvePulseMs_ : VALVE_PULSE_MAX_MS);
  digitalWrite(pin, VALVE_IDLE_LEVEL);
#else
  digitalWrite(ZONE_PINS[zone], open ? VALVE_ACTIVE_LEVEL : VALVE_IDLE_LEVEL);
#endif
}

Result Controller::setValvePulseMs(long ms) {
  if (!valvePulseAdjustable()) return RES_UNSUPPORTED;
  if (!validPulseMs(ms)) return RES_INVALID_ARG;
  // An open valve is closed the way it was opened.
  if (activeCount() > 0) return RES_BUSY;
  if (valvePulseMs_ == ms) return RES_OK;
  valvePulseMs_ = (uint8_t)ms;
  revConfig_++;
  saveValve();
  return RES_OK;
}

uint8_t Controller::activeCount() const {
  uint8_t n = 0;
  for (uint8_t z = 0; z < ZONE_COUNT; z++) n += runs_[z].on ? 1 : 0;
  return n;
}

void Controller::startZone(uint8_t zone, ZoneSource source, uint32_t durationS) {
  // Whatever asked for it, no run may exceed the controller's own limit.
  if (durationS > MAX_RUN_S) durationS = MAX_RUN_S;
  runs_[zone] = { true, source, nowMs(), durationS };
  writeValve(zone, true);
}

void Controller::stopZone(uint8_t zone, StopReason reason) {
  const bool wasOn = runs_[zone].on;
  const bool wasAuto = runs_[zone].source == SRC_AUTO;
#if VALVE_DRIVER_LATCHING
  if (wasOn) writeValve(zone, false);
#else
  writeValve(zone, false);
#endif
  if (!wasOn) return;
  if (wasAuto) autoLastEndMs_[zone] = nowMs();
  runs_[zone] = {};
  lastStop_[zone] = reason;
}

Result Controller::startManual(uint8_t zone, uint32_t durationS) {
  if (zone >= ZONE_COUNT || durationS < 1 || durationS > MAX_RUN_S) return RES_INVALID_ARG;
  if (runs_[zone].on) return RES_ALREADY_ON;
  if (activeCount() >= MAX_CONCURRENT_ZONES) return RES_BUSY;
  startZone(zone, SRC_MANUAL, durationS);
  return RES_OK;
}

void Controller::stopManual(uint8_t zone) {
  if (zone >= ZONE_COUNT) return;
  stopZone(zone, STOP_MANUAL);
  // A manual stop also holds automation off for its minimum interval.
  autoLastEndMs_[zone] = nowMs();
}

void Controller::stopAll() {
  for (uint8_t z = 0; z < ZONE_COUNT; z++) {
    stopZone(z, STOP_ALL);
    autoLastEndMs_[z] = nowMs();
  }
}

uint32_t Controller::remainingS(uint8_t zone) const {
  const ZoneRun& r = runs_[zone];
  if (!r.on) return 0;
  const int64_t leftMs = r.startMs + (int64_t)r.totalS * 1000 - nowMs();
  return leftMs <= 0 ? 0 : (uint32_t)((leftMs + 999) / 1000);
}

// ── control loop ───────────────────────────────────────────────────────────

void Controller::tick() {
  const int64_t t = nowMs();
  // Run limits are checked on every pass, independent of the network.
  for (uint8_t z = 0; z < ZONE_COUNT; z++) {
    const ZoneRun& r = runs_[z];
    if (r.on && t - r.startMs >= (int64_t)r.totalS * 1000) {
      stopZone(z, r.source == SRC_AUTO ? STOP_AUTO_MAX : STOP_TIMER);
    }
  }
  if (t - lastSecondMs_ < 1000) return;
  lastSecondMs_ = t;
  sampleSensors(false);
  applyTransitions();
  runAutomation();
  runSchedules();
}

void Controller::sampleSensors(bool force) {
  const int64_t t = nowMs();
  if (!force && t - lastSampleMs_ < SENSOR_SAMPLE_MS) return;
  lastSampleMs_ = t;
  for (uint8_t i = 0; i < SENSOR_COUNT; i++) {
    const SensorConfig& cfg = SENSORS[i];
    const uint16_t raw = readSensorRaw(cfg.pin);
    const bool ok = raw >= SENSOR_RAW_MIN && raw <= SENSOR_RAW_MAX && cfg.rawDry != cfg.rawWet;
    sensors_[i].lastSampleOk = ok;
    if (!ok) continue;
    float pct = 100.0f * ((float)cfg.rawDry - (float)raw) / ((float)cfg.rawDry - (float)cfg.rawWet);
    sensors_[i].value = constrain(pct, 0.0f, 100.0f);
    sensors_[i].lastValidMs = t;
  }
}

SensorStatus Controller::sensorStatus(uint8_t index) const {
  if (index >= SENSOR_COUNT) return SENSOR_INVALID;
  if (!sensors_[index].lastSampleOk) return SENSOR_INVALID;
  if (nowMs() - sensors_[index].lastValidMs > (int64_t)SENSOR_STALE_S * 1000) return SENSOR_STALE;
  return SENSOR_OK;
}

void Controller::runAutomation() {
  const int64_t t = nowMs();
  for (uint8_t z = 0; z < ZONE_COUNT; z++) {
    const AutoRule& rule = autos_[z];
    const bool mine = runs_[z].on && runs_[z].source == SRC_AUTO;
    if (!rule.enabled || SENSOR_COUNT == 0) {
      if (mine) stopZone(z, STOP_MANUAL);
      autoStatus_[z] = AUTO_OFF;
      continue;
    }
    if (sensorStatus(rule.sensor) != SENSOR_OK) {
      // Never water on a reading that cannot be trusted.
      if (mine) stopZone(z, STOP_SENSOR_FAULT);
      autoStatus_[z] = AUTO_SENSOR_FAULT;
      continue;
    }
    const float moisture = sensors_[rule.sensor].value;
    if (mine) {
      if (moisture >= rule.stopAbove) {
        stopZone(z, STOP_AUTO_THRESHOLD);
        autoStatus_[z] = AUTO_COOLDOWN;
      } else {
        autoStatus_[z] = AUTO_WATERING;
      }
      continue;
    }
    if (runs_[z].on) {
      autoStatus_[z] = AUTO_MONITORING;
      continue;
    }
    if (t - autoLastEndMs_[z] < (int64_t)rule.minIntervalS * 1000) {
      autoStatus_[z] = AUTO_COOLDOWN;
      continue;
    }
    if (moisture <= rule.startBelow && activeCount() < MAX_CONCURRENT_ZONES) {
      startZone(z, SRC_AUTO, rule.maxRunS);
      autoStatus_[z] = AUTO_WATERING;
    } else {
      autoStatus_[z] = AUTO_MONITORING;
    }
  }
}

void Controller::runSchedules() {
  // Without a trustworthy clock, scheduled watering is suspended.
  if (!timeValid_) return;
  const int64_t local = localSeconds();
  const int32_t day = (int32_t)(local / DAY_S);
  const int32_t secondOfDay = (int32_t)(local % DAY_S);
  const uint8_t weekday = (uint8_t)((day + 4) % 7);  // 1970-01-01 was a Thursday
  for (uint8_t i = 0; i < scheduleCount_; i++) {
    const Schedule& s = schedules_[i];
    if (!s.enabled || !(s.days & (1 << weekday))) continue;
    const int32_t start = s.hour * 3600 + s.minute * 60;
    if (secondOfDay < start || secondOfDay >= start + SCHEDULE_GRACE_S) continue;
    if (lastFiredDay_[i] == day) continue;
    lastFiredDay_[i] = day;
    // A busy zone or exhausted concurrency skips this run; it is not queued.
    if (runs_[s.zone].on || activeCount() >= MAX_CONCURRENT_ZONES) continue;
    startZone(s.zone, SRC_SCHEDULE, s.durationS);
  }
}

// ── clock ──────────────────────────────────────────────────────────────────

uint32_t Controller::epoch() const {
  if (!timeValid_) return 0;
  return syncEpoch_ + (uint32_t)((nowMs() - syncMs_) / 1000);
}

int64_t Controller::localSeconds() const { return (int64_t)epoch() + (int64_t)tz_.offsetMin * 60; }

Result Controller::setTime(uint32_t epochS, const TzInfo& tz) {
  if (epochS < MIN_VALID_EPOCH || tz.offsetMin < -840 || tz.offsetMin > 840 || tz.count > 8) return RES_INVALID_ARG;
  TzInfo next = {};
  next.offsetMin = tz.offsetMin;
  for (uint8_t i = 0; i < tz.count; i++) {
    if (tz.tr[i].offsetMin < -840 || tz.tr[i].offsetMin > 840) return RES_INVALID_ARG;
    if (tz.tr[i].at > epochS) next.tr[next.count++] = tz.tr[i];
  }
  syncEpoch_ = epochS;
  syncMs_ = nowMs();
  timeValid_ = true;
  timeSource_ = TIME_PHONE;
  tz_ = next;
  saveTz();
#if RTC_DS3231
  rtcWrite(epochS);
#endif
  return RES_OK;
}

void Controller::setEpoch(uint32_t epochS, TimeSource source) {
  if (epochS < MIN_VALID_EPOCH) return;
  syncEpoch_ = epochS;
  syncMs_ = nowMs();
  timeValid_ = true;
  timeSource_ = source;
#if RTC_DS3231
  if (source != TIME_RTC) rtcWrite(epochS);
#endif
}

void Controller::applyTransitions() {
  if (!timeValid_) return;
  bool changed = false;
  while (tz_.count > 0 && epoch() >= tz_.tr[0].at) {
    tz_.offsetMin = tz_.tr[0].offsetMin;
    for (uint8_t i = 1; i < tz_.count; i++) tz_.tr[i - 1] = tz_.tr[i];
    tz_.count--;
    changed = true;
  }
  if (changed) saveTz();
}

// ── schedules ──────────────────────────────────────────────────────────────

bool Controller::conflicts(const Schedule& c, uint16_t* conflictId) const {
  if (!c.enabled) return false;
  struct Hit {
    uint16_t id;
    int32_t from;
    int32_t to;
  };
  static Hit hits[MAX_SCHEDULES * 7];
  for (uint8_t day = 0; day < 7; day++) {
    if (!(c.days & (1 << day))) continue;
    const int32_t start = day * DAY_S + c.hour * 3600 + c.minute * 60;
    uint8_t n = 0;
    for (uint8_t i = 0; i < scheduleCount_; i++) {
      const Schedule& o = schedules_[i];
      if (!o.enabled || o.id == c.id) continue;
      for (uint8_t oday = 0; oday < 7; oday++) {
        if (!(o.days & (1 << oday))) continue;
        const int32_t ostart = oday * DAY_S + o.hour * 3600 + o.minute * 60;
        int32_t from, to;
        if (!overlap(start, c.durationS, ostart, o.durationS, &from, &to)) continue;
        // One zone can never overlap itself.
        if (o.zone == c.zone) {
          *conflictId = o.id;
          return true;
        }
        if (n < sizeof(hits) / sizeof(hits[0])) hits[n++] = { o.id, from, to };
      }
    }
    // The candidate plus MAX_CONCURRENT_ZONES others open at one instant is too many.
    for (uint8_t i = 0; i < n; i++) {
      uint8_t together = 0;
      for (uint8_t k = 0; k < n; k++) {
        if (hits[k].from <= hits[i].from && hits[i].from < hits[k].to) together++;
      }
      if (together >= MAX_CONCURRENT_ZONES) {
        *conflictId = hits[i].id;
        return true;
      }
    }
  }
  return false;
}

Result Controller::putSchedule(Schedule s, uint16_t* storedId, uint16_t* conflictId) {
  if (s.zone >= ZONE_COUNT || s.days == 0 || s.days > 0x7F || s.hour > 23 || s.minute > 59 || s.durationS < 60 ||
      s.durationS > MAX_RUN_S) {
    return RES_INVALID_ARG;
  }
  s.name[MAX_NAME_BYTES] = '\0';
  int8_t index = -1;
  for (uint8_t i = 0; i < scheduleCount_; i++) {
    if (schedules_[i].id == s.id) index = i;
  }
  if (s.id != 0 && index < 0) return RES_NOT_FOUND;
  if (s.id == 0 && scheduleCount_ >= MAX_SCHEDULES) return RES_FULL;
  if (conflicts(s, conflictId)) return RES_CONFLICT;
  if (index < 0) {
    index = scheduleCount_++;
    s.id = nextScheduleId_++;
    if (nextScheduleId_ == 0) nextScheduleId_ = 1;
  }
  schedules_[index] = s;
  lastFiredDay_[index] = -1;
  // A start time that is "now" must not fire as a side effect of saving.
  if (timeValid_) {
    const int64_t local = localSeconds();
    const int32_t secondOfDay = (int32_t)(local % DAY_S);
    const int32_t start = s.hour * 3600 + s.minute * 60;
    if (secondOfDay >= start && secondOfDay < start + SCHEDULE_GRACE_S) lastFiredDay_[index] = (int32_t)(local / DAY_S);
  }
  revSchedules_++;
  saveSchedules();
  *storedId = s.id;
  return RES_OK;
}

void Controller::deleteSchedule(uint16_t id) {
  for (uint8_t i = 0; i < scheduleCount_; i++) {
    if (schedules_[i].id != id) continue;
    for (uint8_t k = i + 1; k < scheduleCount_; k++) {
      schedules_[k - 1] = schedules_[k];
      lastFiredDay_[k - 1] = lastFiredDay_[k];
    }
    scheduleCount_--;
    revSchedules_++;
    saveSchedules();
    return;
  }
}

bool Controller::nextScheduled(uint16_t* id, uint32_t* atEpoch) const {
  if (!timeValid_) return false;
  const int64_t local = localSeconds();
  const int32_t day = (int32_t)(local / DAY_S);
  bool found = false;
  int64_t best = 0;
  for (uint8_t i = 0; i < scheduleCount_; i++) {
    const Schedule& s = schedules_[i];
    if (!s.enabled) continue;
    for (uint8_t ahead = 0; ahead <= 7; ahead++) {
      if (!(s.days & (1 << ((day + ahead + 4) % 7)))) continue;
      const int64_t start = (int64_t)(day + ahead) * DAY_S + s.hour * 3600 + s.minute * 60;
      if (start <= local) continue;
      int64_t utc = start - (int64_t)tz_.offsetMin * 60;
      if (tz_.count > 0 && utc >= (int64_t)tz_.tr[0].at) utc = start - (int64_t)tz_.tr[0].offsetMin * 60;
      if (!found || utc < best) {
        found = true;
        best = utc;
        *id = s.id;
      }
      break;
    }
  }
  if (found) *atEpoch = (uint32_t)best;
  return found;
}

// ── automation, names, owners ──────────────────────────────────────────────

Result Controller::putAutoRule(uint8_t zone, const AutoRule& rule) {
  if (SENSOR_COUNT == 0) return RES_UNSUPPORTED;
  if (zone >= ZONE_COUNT || rule.sensor >= SENSOR_COUNT || rule.startBelow > 95 || rule.stopAbove > 100 ||
      rule.stopAbove < rule.startBelow + 5 || rule.maxRunS < 60 || rule.maxRunS > MAX_RUN_S || rule.minIntervalS < 300 ||
      rule.minIntervalS > 7UL * DAY_S) {
    return RES_INVALID_ARG;
  }
  autos_[zone] = rule;
  revAutomation_++;
  saveAutos();
  runAutomation();
  return RES_OK;
}

Result Controller::setZoneName(uint8_t zone, const char* name) {
  if (zone >= ZONE_COUNT || strlen(name) > MAX_NAME_BYTES) return RES_INVALID_ARG;
  strlcpy(zoneNames_[zone], name, sizeof(zoneNames_[zone]));
  revConfig_++;
  saveNames();
  return RES_OK;
}

bool Controller::hasOwner(const uint8_t* key) const {
  for (uint8_t i = 0; i < ownerCount_; i++) {
    if (memcmp(owners_[i], key, KEY_BYTES) == 0) return true;
  }
  return false;
}

Result Controller::addOwner(const uint8_t* key) {
  if (hasOwner(key)) return RES_OK;
  if (ownerCount_ >= MAX_OWNERS) return RES_FULL;
  memcpy(owners_[ownerCount_++], key, KEY_BYTES);
  saveOwners();
  return RES_OK;
}

}  // namespace irrig
