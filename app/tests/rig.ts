// Test rig: the real app stack (store → api → client → framing) wired to the
// simulated controller. NOTE: everything here is SIMULATED verification — no
// physical ESP32 or radio link is involved.

import { vi } from 'vitest';
import { ControllerApi } from '../src/device/ControllerApi';
import { ControllerClient } from '../src/device/ControllerClient';
import { toHex, randomBytes, authMac } from '../src/protocol/crypto';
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

export const HW: SimHardware = {
  deviceId: 'TEST01',
  bleName: 'Irrig-TEST',
  model: 'sim',
  fw: '1.0.0',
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
  const store = new AppStore({ ble: connector, demo: connector }, kv);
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
  const link = async () => {
    const picked = await connector.pick();
    const client = new ControllerClient(await picked.connect());
    const api = new ControllerApi(client);
    const hello = await api.hello();
    client.setMtu(hello.mtu);
    return { client, api, hello };
  };
  const first = await link();
  await first.api.claim(keyHex, 'test');
  const relink = async () => {
    const next = await link();
    const cn = toHex(randomBytes(16));
    await next.api.auth(cn, authMac(keyHex, next.hello.nonce, cn));
    return next;
  };
  return { sim, connector, keyHex, link, relink, ...first };
}

export function advance(ms: number): Promise<unknown> {
  return vi.advanceTimersByTimeAsync(ms);
}
