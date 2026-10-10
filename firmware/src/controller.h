// Irrigation control logic: valves, clock, sensors, schedules, automation and
// their persistent storage. Independent of the network — everything here keeps
// working with no phone, no router and no internet.
#pragma once
#include <Arduino.h>
#include "config.h"
#include "protocol_ids.h"

namespace irrig {

constexpr uint8_t ZONE_COUNT = sizeof(ZONE_PINS) / sizeof(ZONE_PINS[0]);

struct SensorConfig {
  uint8_t pin;
  uint16_t rawDry;
  uint16_t rawWet;
  int8_t zone;
  const char* name;
};
// The trailing sentinel lets SENSOR_LIST be empty.
static const SensorConfig SENSORS[] = { SENSOR_LIST { 0, 0, 0, -1, nullptr } };
constexpr uint8_t SENSOR_COUNT = sizeof(SENSORS) / sizeof(SENSORS[0]) - 1;

enum ZoneSource : uint8_t { SRC_NONE = 0, SRC_MANUAL = 1, SRC_SCHEDULE = 2, SRC_AUTO = 3 };
enum StopReason : uint8_t {
  STOP_NONE = 0,
  STOP_MANUAL = 1,
  STOP_TIMER = 2,
  STOP_AUTO_THRESHOLD = 3,
  STOP_AUTO_MAX = 4,
  STOP_SENSOR_FAULT = 5,
  STOP_ALL = 6,
};
enum SensorStatus : uint8_t { SENSOR_OK = 0, SENSOR_INVALID = 1, SENSOR_STALE = 2 };
enum AutoStatus : uint8_t { AUTO_OFF = 0, AUTO_MONITORING = 1, AUTO_WATERING = 2, AUTO_COOLDOWN = 3, AUTO_SENSOR_FAULT = 4 };

/** Where the current time came from (reported to the app). */
enum TimeSource : uint8_t { TIME_NONE = 0, TIME_PHONE = 1, TIME_NTP = 2, TIME_RTC = 3 };

enum Result : uint8_t {
  RES_OK,
  RES_INVALID_ARG,
  RES_BUSY,
  RES_ALREADY_ON,
  RES_CONFLICT,
  RES_FULL,
  RES_NOT_FOUND,
  RES_UNSUPPORTED,
};

struct Schedule {
  uint16_t id;
  bool enabled;
  uint8_t zone;
  uint8_t days;  // bit 0 = Sunday
  uint8_t hour;
  uint8_t minute;
  uint16_t durationS;
  char name[MAX_NAME_BYTES + 1];
};

struct AutoRule {
  bool enabled;
  uint8_t sensor;
  uint8_t startBelow;  // %
  uint8_t stopAbove;   // %
  uint16_t maxRunS;
  uint32_t minIntervalS;
};

struct TzTransition {
  uint32_t at;  // UTC epoch seconds
  int16_t offsetMin;
};

struct TzInfo {
  int16_t offsetMin;
  uint8_t count;
  TzTransition tr[8];
};

struct ZoneRun {
  bool on;
  ZoneSource source;
  int64_t startMs;
  uint32_t totalS;
};

struct SensorReading {
  float value;  // %
  int64_t lastValidMs;
  bool lastSampleOk;
};

/** Milliseconds since boot (64-bit, never wraps in practice). */
int64_t nowMs();

class Controller {
 public:
  /** Call first in setup(): forces every valve OFF, then loads stored settings. */
  void begin();
  /** Call from loop(). Enforces run limits and runs schedules/automation. */
  void tick();

  // Valves
  Result startManual(uint8_t zone, uint32_t durationS);
  void stopManual(uint8_t zone);
  void stopAll();
  const ZoneRun& run(uint8_t zone) const { return runs_[zone]; }
  uint32_t remainingS(uint8_t zone) const;
  StopReason lastStop(uint8_t zone) const { return lastStop_[zone]; }
  uint8_t activeCount() const;
  /** The valve driver is the latching one, whose pulse length can be changed. */
  bool valvePulseAdjustable() const { return VALVE_DRIVER_LATCHING != 0; }
  /** Pulse length in ms; 0 = continuous (open output held while the zone waters). */
  uint8_t valvePulseMs() const { return valvePulseMs_; }
  /** Refused with RES_BUSY while a zone is watering. */
  Result setValvePulseMs(long ms);

  // Clock
  /** From the phone: UTC time plus the local offset and its upcoming changes. */
  Result setTime(uint32_t epoch, const TzInfo& tz);
  /** From network time or the RTC: UTC only; the stored time-zone data is kept. */
  void setEpoch(uint32_t epoch, TimeSource source);
  bool timeValid() const { return timeValid_; }
  TimeSource timeSource() const { return timeSource_; }
  uint32_t epoch() const;
  int16_t utcOffsetMin() const { return tz_.offsetMin; }
  uint32_t uptimeS() const { return (uint32_t)(nowMs() / 1000); }

  // Schedules
  uint8_t scheduleCount() const { return scheduleCount_; }
  const Schedule& schedule(uint8_t index) const { return schedules_[index]; }
  /** Creates (id 0) or replaces. On RES_CONFLICT, *conflictId is the clashing schedule. */
  Result putSchedule(Schedule s, uint16_t* storedId, uint16_t* conflictId);
  void deleteSchedule(uint16_t id);
  /** Next scheduled run as (schedule id, UTC epoch); false when none or the clock is invalid. */
  bool nextScheduled(uint16_t* id, uint32_t* atEpoch) const;

  // Sensors and automation
  SensorStatus sensorStatus(uint8_t index) const;
  const SensorReading& sensor(uint8_t index) const { return sensors_[index]; }
  const AutoRule& autoRule(uint8_t zone) const { return autos_[zone]; }
  Result putAutoRule(uint8_t zone, const AutoRule& rule);
  AutoStatus autoStatus(uint8_t zone) const { return autoStatus_[zone]; }

  // Names
  const char* zoneName(uint8_t zone) const { return zoneNames_[zone]; }
  Result setZoneName(uint8_t zone, const char* name);

  // Owners
  uint8_t ownerCount() const { return ownerCount_; }
  const uint8_t* ownerKey(uint8_t index) const { return owners_[index]; }
  bool hasOwner(const uint8_t* key) const;
  Result addOwner(const uint8_t* key);

  /**
   * Erases owners, schedules and settings (not Wi-Fi, not the certificates,
   * not the setup code). The caller restarts the chip.
   */
  void factoryReset();

  uint16_t revSchedules() const { return revSchedules_; }
  uint16_t revAutomation() const { return revAutomation_; }
  uint16_t revConfig() const { return revConfig_; }

 private:
  void writeValve(uint8_t zone, bool open);
  void startZone(uint8_t zone, ZoneSource source, uint32_t durationS);
  void stopZone(uint8_t zone, StopReason reason);
  void sampleSensors(bool force);
  void runAutomation();
  void runSchedules();
  void applyTransitions();
  int64_t localSeconds() const;
  bool conflicts(const Schedule& candidate, uint16_t* conflictId) const;
  void load();
  void saveSchedules();
  void saveAutos();
  void saveOwners();
  void saveNames();
  void saveTz();
  void saveValve();

  ZoneRun runs_[ZONE_COUNT] = {};
  uint8_t valvePulseMs_ = LATCH_PULSE_MS;
  StopReason lastStop_[ZONE_COUNT] = {};
  int64_t autoLastEndMs_[ZONE_COUNT] = {};
  AutoStatus autoStatus_[ZONE_COUNT] = {};
  AutoRule autos_[ZONE_COUNT] = {};
  char zoneNames_[ZONE_COUNT][MAX_NAME_BYTES + 1] = {};

  Schedule schedules_[MAX_SCHEDULES] = {};
  int32_t lastFiredDay_[MAX_SCHEDULES] = {};
  uint8_t scheduleCount_ = 0;
  uint16_t nextScheduleId_ = 1;

  SensorReading sensors_[SENSOR_COUNT + 1] = {};
  int64_t lastSampleMs_ = 0;

  uint8_t owners_[MAX_OWNERS][KEY_BYTES] = {};
  uint8_t ownerCount_ = 0;

  TzInfo tz_ = {};
  bool timeValid_ = false;
  TimeSource timeSource_ = TIME_NONE;
  uint32_t syncEpoch_ = 0;
  int64_t syncMs_ = 0;
  int64_t lastSecondMs_ = 0;

  uint16_t revSchedules_ = 0;
  uint16_t revAutomation_ = 0;
  uint16_t revConfig_ = 0;
};

}  // namespace irrig
