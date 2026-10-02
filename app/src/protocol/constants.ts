// BLE contract v1 — keep in sync with firmware/include/protocol_ids.h and docs/PROTOCOL.md.

export const PROTOCOL_VERSION = 1;

export const SERVICE_UUID = '8f1d0001-7a4c-4e2b-9b6d-2c5a1e3f4a50';
/** App → controller frames (write with response). */
export const RX_UUID = '8f1d0002-7a4c-4e2b-9b6d-2c5a1e3f4a50';
/** Controller → app frames (notify). */
export const TX_UUID = '8f1d0003-7a4c-4e2b-9b6d-2c5a1e3f4a50';

/** Frame header: [message seq, chunk index, flags]. */
export const FRAME_HEADER_SIZE = 3;
export const FRAME_FLAG_LAST = 0x01;
/** Safe frame size before the controller reports its negotiated ATT MTU (23 − 3). */
export const DEFAULT_FRAME_SIZE = 20;
/** Upper bound for frames the app writes even when the MTU is larger. */
export const MAX_FRAME_SIZE = 180;
export const MAX_MESSAGE_SIZE = 4096;

export const KEY_BYTES = 32;
export const NONCE_BYTES = 16;

/** Error codes returned by the controller in `{ ok: false, e }`. */
export type DeviceErrorCode =
  | 'BAD_REQUEST'
  | 'UNSUPPORTED_VERSION'
  | 'UNKNOWN_OP'
  | 'UNAUTHORIZED'
  | 'AUTH_FAILED'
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

/** Error codes raised locally by the app when no controller answer exists. */
export type LocalErrorCode = 'TIMEOUT' | 'DISCONNECTED' | 'NOT_CONNECTED' | 'PROTOCOL';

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
