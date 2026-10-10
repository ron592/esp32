// Local network API v2 — keep in sync with firmware/include/protocol_ids.h and docs/PROTOCOL.md.

export const PROTOCOL_VERSION = 2;

/** The single request/response endpoint on the controller (HTTPS, same origin as the app). */
export const RPC_PATH = '/api/rpc';
/** Largest request or response body either side accepts. */
export const MAX_MESSAGE_SIZE = 4096;

export const KEY_BYTES = 32;
export const NONCE_BYTES = 16;

/**
 * Valve pulse lengths accepted by `valve.pulse`, in milliseconds.
 * 0 = continuous: the open output stays active while the zone waters.
 */
export const VALVE_PULSE_CONTINUOUS = 0;
export const VALVE_PULSE_MIN_MS = 20;
export const VALVE_PULSE_MAX_MS = 100;
export const VALVE_PULSE_STEP_MS = 10;

/** Error codes returned by the controller in `{ ok: false, e }`. */
export type DeviceErrorCode =
  | 'BAD_REQUEST'
  | 'UNSUPPORTED_VERSION'
  | 'UNKNOWN_OP'
  | 'UNAUTHORIZED'
  | 'SESSION_EXPIRED'
  | 'AUTH_FAILED'
  | 'BAD_CHALLENGE'
  | 'LOCKED_OUT'
  | 'PAIRING_CLOSED'
  | 'OWNERS_FULL'
  | 'INVALID_ARG'
  | 'BUSY'
  | 'ALREADY_ON'
  | 'CONFLICT'
  | 'FULL'
  | 'NOT_FOUND'
  | 'UNSUPPORTED'
  | 'TOO_LARGE'
  | 'INTERNAL';

/**
 * Error codes raised locally by the app when no controller answer exists.
 * TIMEOUT and UNREACHABLE mean the request may or may not have reached the
 * controller; NOT_CONNECTED means it was never sent.
 */
export type LocalErrorCode = 'TIMEOUT' | 'UNREACHABLE' | 'DISCONNECTED' | 'NOT_CONNECTED' | 'PROTOCOL';

export type ErrorCode = DeviceErrorCode | LocalErrorCode;

/** Why a zone is (or was last) running. */
export enum ZoneSource {
  None = 0,
  Manual = 1,
  Schedule = 2,
  Auto = 3,
}

/** Why a zone last stopped. */
export enum StopReason {
  None = 0,
  ManualStop = 1,
  TimerDone = 2,
  AutoThreshold = 3,
  AutoMaxDuration = 4,
  SensorFault = 5,
  StopAll = 6,
}

export enum SensorStatus {
  Ok = 0,
  Invalid = 1,
  Stale = 2,
}

export enum AutoStatus {
  Off = 0,
  Monitoring = 1,
  Watering = 2,
  Cooldown = 3,
  SensorFault = 4,
}
