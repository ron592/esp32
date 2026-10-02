// SIMULATED verification of app behaviour (pairing, pending commands, command
// failures, disconnects) against the virtual controller — not a physical ESP32.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppStore, ConnectError } from '../src/store/AppStore';
import { advance, makeRig } from './rig';

afterEach(() => vi.useRealTimers());

async function pairedRig(hw = {}) {
  const rig = makeRig(hw);
  await rig.store.pair('demo');
  await rig.store.claim('test phone');
  return rig;
}

describe('pairing and saved devices', () => {
  it('requires ownership before a new controller can be used', async () => {
    const { store } = makeRig();
    await store.pair('demo');
    expect(store.getState().conn).toMatchObject({ status: 'needs-claim', deviceId: 'TEST01', pairingOpen: true });
    expect(store.getState().saved).toEqual([]);
    expect(store.getState().live).toBeNull();
    await store.claim('test phone');
    const state = store.getState();
    expect(state.conn.status).toBe('connected');
    expect(state.saved).toHaveLength(1);
    expect(state.saved[0]).toMatchObject({ deviceId: 'TEST01', bleName: 'Irrig-TEST' });
    expect(state.saved[0].keyHex).toHaveLength(64);
    expect(state.live?.state.zones).toHaveLength(3);
  });

  it('explains when the pairing window is closed', async () => {
    const { store, sim } = makeRig();
    await advance(301000); // boot window expired
    await store.pair('demo');
    expect(store.getState().conn.pairingOpen).toBe(false);
    await expect(store.claim('x')).rejects.toMatchObject({ code: 'PAIRING_CLOSED' });
    expect(store.getState().saved).toEqual([]);
    sim.pressPairButton();
    expect(await store.refreshPairing()).toBe(true);
    await store.claim('x');
    expect(store.getState().conn.status).toBe('connected');
  });

  it('syncs the controller clock on connect', async () => {
    const { store } = await pairedRig();
    const live = store.getState().live!;
    expect(live.state.clockMs).not.toBeNull();
    expect(Math.abs(live.state.clockMs! - Date.now())).toBeLessThan(2000);
    expect(live.state.faults).not.toContain('TIME');
    expect(store.getState().clockSyncedAt).not.toBeNull();
  });

  it('keeps saved devices across app restarts and reconnects with the stored key', async () => {
    const { store, connector, kv } = await pairedRig();
    store.disconnect();
    expect(store.getState().conn.status).toBe('idle');
    expect(store.getState().live).toBeNull();
    expect(store.getState().saved[0].snapshot).not.toBeNull();

    const restarted = new AppStore({ ble: connector, demo: connector }, kv);
    expect(restarted.getState().saved).toHaveLength(1);
    expect(restarted.getState().conn.status).toBe('idle');
    await restarted.connectSaved('TEST01');
    expect(restarted.getState().conn.status).toBe('connected');
  });

  it('refuses a different controller than the saved one', async () => {
    const { store } = await pairedRig();
    store.disconnect();
    const saved = store.getState().saved[0];
    // Pretend the saved entry belongs to another controller.
    const kv = { getItem: () => JSON.stringify([{ ...saved, deviceId: 'OTHER9' }]), setItem: () => undefined };
    const { connector } = makeRig();
    const other = new AppStore({ ble: connector, demo: connector }, kv);
    await expect(other.connectSaved('OTHER9')).rejects.toMatchObject({ code: 'WRONG_DEVICE' });
    expect(other.getState().conn).toMatchObject({ status: 'idle', error: 'WRONG_DEVICE' });
  });

  it('asks to pair again when the controller no longer accepts the key', async () => {
    const { store, sim } = await pairedRig();
    await store.factoryReset();
    await advance(100);
    expect(sim.owners).toBe(0);
    expect(store.getState().saved[0].keyHex).toBe('');
    await store.connectSaved('TEST01');
    expect(store.getState().conn.status).toBe('needs-claim');
  });

  it('flags a rejected key', async () => {
    const { store, kv, connector } = await pairedRig();
    store.disconnect();
    const saved = JSON.parse(kv.getItem('irrigation.devices.v1')!);
    saved[0].keyHex = 'ee'.repeat(32);
    kv.setItem('irrigation.devices.v1', JSON.stringify(saved));
    const other = new AppStore({ ble: connector, demo: connector }, kv);
    await other.connectSaved('TEST01');
    expect(other.getState().conn).toMatchObject({ status: 'needs-claim', keyRejected: true });
  });

  it('reports an unreachable controller', async () => {
    const { store, connector } = await pairedRig();
    store.disconnect();
    connector.unreachable = true;
    await expect(store.connectSaved('TEST01')).rejects.toBeInstanceOf(ConnectError);
    expect(store.getState().conn).toMatchObject({ status: 'idle', error: 'CONNECT_FAILED' });
  });

  it('forgets a device on this phone only', async () => {
    const { store, sim } = await pairedRig();
    store.forgetDevice('TEST01');
    expect(store.getState().saved).toEqual([]);
    expect(store.getState().conn.status).toBe('idle');
    expect(sim.owners).toBe(1);
  });
});

describe('manual commands', () => {
  it('shows a command as pending until the controller confirms it', async () => {
    const { store, sim } = await pairedRig();
    const done = store.startZone(0, 300);
    expect(store.getState().pendingZones).toEqual({ 0: 'start' });
    expect(store.getState().live!.state.zones[0].on).toBe(false); // no optimistic "on"
    await done;
    expect(store.getState().pendingZones).toEqual({});
    expect(store.getState().live!.state.zones[0]).toMatchObject({ on: true, remainingS: 300 });
    expect(sim.valves[0]).toBe(true);

    const stopping = store.stopZone(0);
    expect(store.getState().pendingZones).toEqual({ 0: 'stop' });
    expect(store.getState().live!.state.zones[0].on).toBe(true); // not "stopped" before the ack
    await stopping;
    expect(store.getState().live!.state.zones[0].on).toBe(false);
  });

  it('surfaces a controller refusal without changing the shown state', async () => {
    const { store } = await pairedRig();
    await store.startZone(0, 300);
    await expect(store.startZone(1, 300)).rejects.toMatchObject({ code: 'BUSY', outcomeUnknown: false });
    expect(store.getState().zoneErrors[1]).toMatchObject({ kind: 'start', code: 'BUSY', outcomeUnknown: false });
    expect(store.getState().live!.state.zones[1].on).toBe(false);
  });

  it('a lost answer is "unknown", then the real controller state is read back', async () => {
    const { store, sim } = await pairedRig();
    sim.dropResponses = 1;
    const result = expect(store.startZone(0, 300)).rejects.toMatchObject({ code: 'TIMEOUT', outcomeUnknown: true });
    await advance(6000);
    await result;
    await advance(100);
    // The start did reach the controller; the re-read shows the truth.
    expect(store.getState().live!.state.zones[0].on).toBe(true);
    expect(store.getState().pendingZones).toEqual({});
  });

  it('a command that never arrived is not shown as done and is not repeated', async () => {
    const { store, sim } = await pairedRig();
    sim.ignoreRequests = 1;
    const result = expect(store.startZone(0, 300)).rejects.toMatchObject({ code: 'TIMEOUT' });
    await advance(6000);
    await result;
    await advance(60000);
    expect(sim.valves[0]).toBe(false);
    expect(store.getState().live!.state.zones[0].on).toBe(false);
    // Still flagged as unconfirmed, but the state next to it was re-read.
    expect(store.getState().zoneErrors[0]).toMatchObject({ kind: 'start', code: 'TIMEOUT', outcomeUnknown: false });
    await store.refreshState();
    expect(store.getState().zoneErrors).toEqual({});
  });

  it('stop all is confirmed by the controller', async () => {
    const { store, sim } = await pairedRig({ maxConcurrent: 3 });
    await store.startZone(0, 300);
    await store.startZone(1, 300);
    const stopping = store.stopAll();
    expect(store.getState().stopAllPending).toBe(true);
    expect(store.getState().live!.state.zones.filter((z) => z.on)).toHaveLength(2);
    await stopping;
    expect(store.getState().stopAllPending).toBe(false);
    expect(store.getState().live!.state.zones.every((z) => !z.on)).toBe(true);
    expect(sim.valves).toEqual([false, false, false]);
  });

  it('a failed stop-all never claims that watering stopped', async () => {
    const { store, sim } = await pairedRig();
    await store.startZone(0, 300);
    sim.ignoreRequests = 10;
    const result = expect(store.stopAll()).rejects.toMatchObject({ code: 'TIMEOUT', outcomeUnknown: true });
    await advance(12000);
    await result;
    expect(sim.valves[0]).toBe(true);
    expect(store.getState().live!.state.zones[0].on).toBe(true);
    expect(store.getState().stopAllPending).toBe(false);
  });
});

describe('disconnect behaviour', () => {
  it('refuses commands while disconnected', async () => {
    const { store, sim } = await pairedRig();
    store.disconnect();
    await expect(store.startZone(0, 60)).rejects.toMatchObject({ code: 'NOT_CONNECTED', outcomeUnknown: false });
    await expect(store.stopAll()).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    await expect(store.saveSchedule({ id: 0, enabled: true, zone: 0, days: 1, hour: 1, minute: 0, durationS: 60, name: 'x' })).rejects.toMatchObject({
      code: 'NOT_CONNECTED',
    });
    expect(sim.valves).toEqual([false, false, false]);
  });

  it('reconnects after a drop and reads the actual controller state', async () => {
    const { store, sim, connector } = await pairedRig();
    await store.startZone(0, 300);
    connector.dropLink();
    expect(store.getState().conn.status).toBe('reconnecting');
    await expect(store.stopZone(0)).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    await advance(200000); // controller keeps counting while the phone is away
    expect(sim.valves[0]).toBe(true);
    expect(store.getState().conn.status).toBe('connected');
    const zone = store.getState().live!.state.zones[0];
    expect(zone.on).toBe(true);
    const elapsedS = (Date.now() - store.getState().live!.state.receivedAt) / 1000;
    expect(zone.remainingS - elapsedS).toBeLessThanOrEqual(100);
    expect(zone.remainingS - elapsedS).toBeGreaterThan(95);
    await advance(101000);
    expect(sim.valves[0]).toBe(false);
    expect(store.getState().live!.state.zones[0].on).toBe(false);
  });

  it('never replays a start command after reconnecting', async () => {
    const { store, sim, connector } = await pairedRig();
    sim.ignoreRequests = 1; // the start is lost in transit…
    const result = expect(store.startZone(0, 300)).rejects.toMatchObject({ code: 'DISCONNECTED', outcomeUnknown: true });
    connector.dropLink(); // …and the link drops before any answer
    await result;
    expect(store.getState().pendingZones).toEqual({});
    await advance(30000);
    expect(store.getState().conn.status).toBe('connected');
    expect(sim.valves[0]).toBe(false);
    expect(store.getState().live!.state.zones[0].on).toBe(false);
    expect(store.getState().zoneErrors[0]).toMatchObject({ kind: 'start', code: 'DISCONNECTED', outcomeUnknown: false });
  });

  it('gives up reconnecting and keeps only a snapshot', async () => {
    const { store, connector } = await pairedRig();
    await store.startZone(0, 300);
    connector.unreachable = true;
    connector.dropLink();
    await advance(60000);
    const state = store.getState();
    expect(state.conn).toMatchObject({ status: 'idle', error: 'LINK_LOST' });
    expect(state.live).toBeNull();
    // The snapshot is history, kept for display with its timestamp.
    expect(state.saved[0].snapshot!.state.zones[0].on).toBe(true);
    await expect(store.stopAll()).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
  });

  it('a manual disconnect does not auto-reconnect', async () => {
    const { store } = await pairedRig();
    store.disconnect();
    await advance(60000);
    expect(store.getState().conn.status).toBe('idle');
    expect(store.getState().conn.error).toBeNull();
  });

  it('a controller restart shows closed valves and an unset clock is re-synced', async () => {
    const { store, sim } = await pairedRig();
    await store.startZone(0, 300);
    sim.powerCycle();
    expect(sim.valves[0]).toBe(false);
    await advance(30000);
    expect(store.getState().conn.status).toBe('connected');
    const live = store.getState().live!;
    expect(live.state.zones[0].on).toBe(false);
    expect(live.state.faults).not.toContain('TIME'); // synced again on reconnect
  });
});

describe('schedules and settings through the store', () => {
  const schedule = { id: 0, enabled: true, zone: 0, days: 0x7f, hour: 6, minute: 30, durationS: 1200, name: 'בוקר' };

  it('saves schedules on the controller and reports the next run', async () => {
    const { store } = await pairedRig();
    await store.saveSchedule(schedule);
    const live = store.getState().live!;
    expect(live.schedules).toHaveLength(1);
    expect(live.state.next?.scheduleId).toBe(live.schedules[0].id);
    await store.saveSchedule({ ...live.schedules[0], enabled: false });
    expect(store.getState().live!.state.next).toBeNull();
    await store.deleteSchedule(live.schedules[0].id);
    expect(store.getState().live!.schedules).toEqual([]);
  });

  it('passes on a conflict reported by the controller', async () => {
    const { store } = await pairedRig();
    await store.saveSchedule(schedule);
    await expect(store.saveSchedule({ ...schedule, zone: 1, minute: 40 })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(store.getState().live!.schedules).toHaveLength(1);
  });

  it('renames zones on the controller', async () => {
    const { store } = await pairedRig();
    await store.renameZone(1, 'עצי פרי');
    expect(store.getState().live!.config.zoneNames[1]).toBe('עצי פרי');
  });

  it('stores automation rules on the controller', async () => {
    const { store } = await pairedRig();
    await store.saveAuto({ zone: 0, enabled: true, sensor: 0, startBelow: 25, stopAbove: 50, maxRunS: 600, minIntervalS: 3600 });
    expect(store.getState().live!.autos[0]).toMatchObject({ enabled: true, startBelow: 25, stopAbove: 50 });
  });
});
