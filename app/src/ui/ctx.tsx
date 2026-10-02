import { createContext, useContext, useEffect, useState } from 'react';
import { ControllerError } from '../device/ControllerClient';
import type { ErrorCode } from '../protocol/constants';
import type { DemoConnector } from '../sim/demo';
import { ConnectError, type AppState, type AppStore, type DeviceData, type SavedDevice } from '../store/AppStore';
import type { Lang, Strings } from './i18n';

export type Route =
  | { name: 'home' }
  | { name: 'systems' }
  | { name: 'schedules' }
  | { name: 'settings' }
  | { name: 'pair'; demo?: boolean }
  | { name: 'setup'; demo?: boolean }
  | { name: 'system'; id: string }
  | { name: 'sysedit'; id: string }
  | { name: 'schedule'; scheduleId?: number; zone?: number; copyOf?: number }
  | { name: 'auto'; zone: number };

export const TAB_ROUTES = ['home', 'systems', 'schedules', 'settings'] as const;

export type ToastKind = 'loading' | 'success' | 'warn' | 'error';

export interface ConfirmOptions {
  title: string;
  body: string;
  ok: string;
  cancel?: string;
  tone?: 'primary' | 'danger' | 'warn';
  /** When set, the dialog shows a text input pre-filled with this value. */
  input?: string;
}

export interface AppCtx {
  store: AppStore;
  state: AppState;
  demo: DemoConnector;
  t: Strings;
  lang: Lang;
  setLang(lang: Lang): void;
  route: Route;
  /** Opens a screen on top of the current one. */
  go(route: Route): void;
  /** Switches to a top-level tab, dropping the screen stack. */
  tab(route: Route): void;
  back(): void;
  toast(kind: ToastKind, text: string, ms?: number): void;
  /** Resolves true/false, or the entered text when `input` is used (null = cancelled). */
  confirm(options: ConfirmOptions): Promise<boolean | string | null>;
  openDemoPanel(): void;
  /** The controller the screens are about: the connected one, else the last used. */
  currentId: string | null;
  setCurrentId(id: string): void;
}

export const Ctx = createContext<AppCtx | null>(null);

export function useApp(): AppCtx {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('missing app context');
  return ctx;
}

/** Re-renders on an interval; used for countdowns and "updated … ago" labels. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export interface DeviceView {
  saved: SavedDevice | undefined;
  /** Controller data to show: live when connected, otherwise the last snapshot. */
  data: DeviceData | null;
  /** True only when `data` is the connected controller's own, current data. */
  live: boolean;
  status: 'connected' | 'connecting' | 'reconnecting' | 'needs-pairing' | 'saved';
}

export function deviceView(state: AppState, deviceId: string | null): DeviceView {
  const saved = state.saved.find((d) => d.deviceId === deviceId);
  const mine = deviceId !== null && state.conn.deviceId === deviceId;
  const conn = state.conn.status;
  if (mine && conn === 'connected' && state.live) return { saved, data: state.live, live: true, status: 'connected' };
  let status: DeviceView['status'] = 'saved';
  if (mine && conn === 'reconnecting') status = 'reconnecting';
  else if (mine && (conn === 'connecting' || conn === 'handshake')) status = 'connecting';
  else if ((mine && conn === 'needs-claim') || (saved && !saved.keyHex)) status = 'needs-pairing';
  return { saved, data: (mine && state.live) || saved?.snapshot || null, live: false, status };
}

export function zoneName(data: DeviceData | null, zone: number, t: Strings): string {
  return data?.config.zoneNames[zone]?.trim() || t.zoneDefault(zone + 1);
}

export function systemName(saved: SavedDevice | undefined, t: Strings): string {
  return saved?.name.trim() || saved?.address || t.systemDefault;
}

export function codeText(code: ErrorCode, t: Strings, maxConcurrent = 1): string {
  switch (code) {
    case 'NOT_CONNECTED':
    case 'TIMEOUT':
    case 'UNREACHABLE':
    case 'DISCONNECTED':
    case 'SESSION_EXPIRED':
    case 'AUTH_FAILED':
    case 'LOCKED_OUT':
    case 'ALREADY_ON':
    case 'INVALID_ARG':
    case 'CONFLICT':
    case 'FULL':
    case 'UNAUTHORIZED':
    case 'PAIRING_CLOSED':
    case 'OWNERS_FULL':
      return t.cmdError[code];
    case 'BUSY':
      return t.cmdError.BUSY(maxConcurrent);
    default:
      return t.cmdError.generic(code);
  }
}

/** Human-readable text for a failed command or connection attempt ('' = nothing to say). */
export function errorText(err: unknown, t: Strings, maxConcurrent = 1): string {
  if (err instanceof ConnectError) {
    return err.code === 'CANCELLED' ? '' : t.connError[err.code];
  }
  if (err instanceof ControllerError) return codeText(err.code, t, maxConcurrent);
  return t.cmdError.generic('?');
}

const utf8 = new TextEncoder();

/** Trims a name so it fits the controller's byte limit without splitting a character. */
export function fitBytes(text: string, maxBytes = 40): string {
  let out = text;
  while (utf8.encode(out).length > maxBytes) out = [...out].slice(0, -1).join('');
  return out;
}
