// Wire-level message shapes (compact keys keep the controller's JSON small).
// Full description: docs/PROTOCOL.md.

import type { DeviceErrorCode } from './constants';

export interface WireRequest {
  id: number;
  op: string;
  a?: Record<string, unknown>;
}

export type WireResponse =
  | { id: number; ok: true; r?: unknown }
  | { id: number; ok: false; e: DeviceErrorCode; m?: string };

export interface HelloResult {
  proto: number;
  fw: string;
  model: string;
  /** Stable controller id (derived from the MAC address). */
  dev: string;
  /** Local host name without domain, e.g. "irrig-a1b2c3". */
  host: string;
  claimed: boolean;
  /** True while the pairing window is open. */
  pairing: boolean;
  /** One-time challenge (hex) for the next `auth`, valid for a few seconds. */
  nonce: string;
}

/** Answer of `auth` and `claim`: a session token for the Authorization header. */
export interface SessionResult {
  tok: string;
  /** Idle lifetime in seconds; every authorized request extends it. */
  ttl: number;
}

export interface WireNet {
  ssid: string;
  rssi: number;
  ip: string;
  host: string;
  /** Certificate the controller serves: SHA-256 of the CA, leaf expiry (UTC epoch s). */
  ca: string;
  exp: number;
  /** Clock source: 0 none, 1 phone, 2 network time (SNTP), 3 RTC module. */
  ts: number;
}

export interface WireConfig {
  zones: { n: string }[];
  /** k: kind, u: unit, n: name, z: linked zone (-1 = none). */
  sensors: { k: 'soil'; u: string; n: string; z: number }[];
  caps: {
    /** Max zones the hardware may run at once. */
    mc: number;
    /** Schedule slots. */
    ms: number;
    /** Hard watering limit per run, seconds. */
    mr: number;
    /** Sensor-based automation available. */
    auto: boolean;
  };
  /** Valve pulse length in ms (0 = continuous). Only sent by hardware with the latching valve driver. */
  pulse?: number;
}

/** [on, remainingS, source, totalS, lastStopReason] */
export type WireZoneState = [number, number, number, number, number];
/** [status, value×10, ageS] */
export type WireSensorState = [number, number, number];

export interface WireState {
  /** Controller clock, UTC epoch seconds (0 when invalid). */
  t: number;
  /** Clock valid. */
  tv: 0 | 1;
  /** UTC offset currently applied, minutes. */
  off: number;
  /** Uptime, seconds. */
  up: number;
  z: WireZoneState[];
  s: WireSensorState[];
  /** Per-zone automation status (see AutoStatus). */
  a: number[];
  /** Next scheduled run: [scheduleId, utcEpoch], or null. */
  nx: [number, number] | null;
  /** Active faults, e.g. "TIME". */
  f: string[];
  /** Revisions: [schedules, automation, config]. */
  rev: [number, number, number];
}

export interface WireSchedule {
  /** 0 = create. */
  id: number;
  en: 0 | 1;
  z: number;
  /** Weekday mask, bit 0 = Sunday. */
  d: number;
  h: number;
  m: number;
  /** Seconds. */
  dur: number;
  n: string;
}

export interface WireAuto {
  z: number;
  en: 0 | 1;
  /** Sensor index. */
  s: number;
  /** Start watering at or below this moisture (%). */
  lo: number;
  /** Stop watering at or above this moisture (%). */
  hi: number;
  /** Max watering duration per cycle, seconds. */
  max: number;
  /** Min interval between cycles, seconds. */
  gap: number;
}

export interface WireTimeSet {
  /** UTC epoch seconds. */
  t: number;
  /** Current UTC offset, minutes. */
  off: number;
  /** Upcoming offset changes: [utcEpoch, newOffsetMinutes]. */
  tr: [number, number][];
}
