// Wire-level message shapes (compact keys to keep BLE payloads small).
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

export interface WireEvent {
  ev: string;
  d: unknown;
}

export interface HelloResult {
  proto: number;
  fw: string;
  model: string;
  /** Stable controller id (derived from the MAC address). */
  dev: string;
  claimed: boolean;
  /** True while the pairing window is open. */
  pairing: boolean;
  /** Session nonce (hex) for challenge–response authentication. */
  nonce: string;
  /** Negotiated ATT MTU as seen by the controller. */
  mtu: number;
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
