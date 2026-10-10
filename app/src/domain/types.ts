import type { AutoStatus, SensorStatus, StopReason, ZoneSource } from '../protocol/constants';

export interface ControllerInfo {
  deviceId: string;
  model: string;
  firmware: string;
  protocol: number;
}

export interface ControllerConfig {
  zoneNames: string[];
  sensors: SensorDef[];
  maxConcurrent: number;
  maxSchedules: number;
  maxRunS: number;
  automation: boolean;
  /** Valve pulse length in ms, 0 = continuous; null when the hardware has no such setting. */
  valvePulseMs: number | null;
}

export interface SensorDef {
  kind: 'soil';
  unit: string;
  name: string;
  /** Linked zone index, or -1. */
  zone: number;
}

export interface ZoneState {
  on: boolean;
  remainingS: number;
  source: ZoneSource;
  totalS: number;
  lastStop: StopReason;
}

export interface SensorState {
  status: SensorStatus;
  value: number;
  ageS: number;
}

export interface ControllerState {
  /** Controller clock (UTC ms) or null when the controller has no valid time. */
  clockMs: number | null;
  utcOffsetMin: number;
  uptimeS: number;
  zones: ZoneState[];
  sensors: SensorState[];
  auto: AutoStatus[];
  next: { scheduleId: number; atMs: number } | null;
  faults: string[];
  rev: { schedules: number; automation: number; config: number };
  /** Phone time when this state was received. */
  receivedAt: number;
}

export interface Schedule {
  id: number;
  enabled: boolean;
  zone: number;
  /** Weekday mask, bit 0 = Sunday. */
  days: number;
  hour: number;
  minute: number;
  durationS: number;
  name: string;
}

export interface AutoRule {
  zone: number;
  enabled: boolean;
  sensor: number;
  startBelow: number;
  stopAbove: number;
  maxRunS: number;
  minIntervalS: number;
}

export interface TimeSync {
  epochS: number;
  utcOffsetMin: number;
  transitions: [number, number][];
}
