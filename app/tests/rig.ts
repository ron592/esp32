// Test rig: the real app stack (store → api → client → transport) wired to the
// simulated controller. NOTE: everything here is SIMULATED verification — no
// physical ESP32, router or phone is involved.

import { vi } from 'vitest';
import { ControllerApi } from '../src/device/ControllerApi';
import { ControllerClient } from '../src/device/ControllerClient';
import { authMac, randomBytes, toHex } from '../src/protocol/crypto';
import { DemoConnector } from '../src/sim/demo';
import { MemoryStorage, SimController, type SimHardware } from '../src/sim/SimController';
import { AppStore, type KeyValueStore } from '../src/store/AppStore';

export const T0 = Date.UTC(2026, 9, 4, 10, 0, 0); // Sunday 2026-10-04 10:00:00 UTC

export class MemoryKv implements KeyValueStore {
  data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

export const SETUP_CODE = 'k7qm4rtx2pab';

export const HW: SimHardware = {
  deviceId: 'TEST01',
  host: 'irrig-test01',
  setupCode: SETUP_CODE,
  model: 'sim',
  fw: '2.0.0',
  zones: 3,
  maxConcurrent: 1,
  maxSchedules: 8,
  maxRunS: 3600,
  sensors: [{ name: 'soil', zone: 0 }],
};

export function makeRig(hw: Partial<SimHardware> = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  const sim = new SimController({ ...HW, ...hw }, new MemoryStorage());
  sim.start();
  const connector = new DemoConnector(sim, 0);
  const kv = new MemoryKv();
  const store = new AppStore({ wifi: connector, demo: connector }, kv);
  return { sim, connector, kv, store };
}

/** Low-level rig: an authenticated api directly on the simulated controller. */
export async function makeApi(hw: Partial<SimHardware> = {}) {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  const sim = new SimController({ ...HW, ...hw }, new MemoryStorage());
  sim.start();
  const connector = new DemoConnector(sim, 0);
  const keyHex = toHex(randomBytes(32));
  /** A fresh client without a session (like a newly opened page). */
  const link = async () => {
    const client = new ControllerClient(connector.transport());
    const api = new ControllerApi(client);
    const hello = await api.hello();
    return { client, api, hello };
  };
  const first = await link();
  await first.api.claim(keyHex, 'test', SETUP_CODE);
  /** A fresh client that authenticates with the owner key. */
  const relink = async () => {
    const next = await link();
    const cn = toHex(randomBytes(16));
    await next.api.auth(next.hello.nonce, cn, authMac(keyHex, next.hello.nonce, cn));
    return next;
  };
  return { sim, connector, keyHex, link, relink, ...first };
}

export function advance(ms: number): Promise<unknown> {
  return vi.advanceTimersByTimeAsync(ms);
}

/**
 * Lets time pass while a phone keeps polling (as the app does every few
 * seconds), so the session stays alive across long simulated periods.
 */
export async function advancePolling(api: ControllerApi, ms: number): Promise<void> {
  const step = 10 * 60000;
  for (let left = ms; left > 0; left -= step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, left));
    await api.getState();
  }
}
