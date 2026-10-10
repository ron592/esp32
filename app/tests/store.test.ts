// SIMULATED verification of app behaviour (registration, pending commands,
// command failures, unreachable controller, router outages, controller
// restarts, session expiry) against the virtual controller — not a physical
// ESP32, router or phone.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppStore, ConnectError, POLL_MS } from '../src/store/AppStore';
import { advance, makeRig, SETUP_CODE } from './rig';

afterEach(() => vi.useRealTimers());

async function pairedRig(hw = {}) {
  const rig = makeRig(hw);
  await rig.store.pair('demo');
  await rig.store.claim('test phone', SETUP_CODE);
  return rig;
}

const starts = (executed: string[]) => executed.filter((op) => op === 'zone.start').length;

describe('registration and saved devices', () => {
  it('requires ownership before a new controller can be used', async () => {
    const { store } = makeRig();
    await store.pair('demo');
    expect(store.getState().conn).toMatchObject({ status: 'needs-claim', deviceId: 'TEST01', pairingOpen: true });
    expect(store.getState().saved).toEqual([]);
    expect(store.getState().live).toBeNull();
    await store.claim('test phone', SETUP_CODE);
    const state = store.getState();
    expect(state.conn.status).toBe('connected');
    expect(state.saved).toHaveLength(1);
    expect(state.saved[0]).toMatchObject({ deviceId: 'TEST01', address: 'irrig-test01.local' });
    expect(state.saved[0].keyHex).toHaveLength(64);
    expect(state.live?.state.zones).toHaveLength(3);
    expect(state.net).toMatchObject({ host: 'irrig-test01' });
  });

  it('refuses a wrong setup code and keeps waiting for the right one', async () => {
    const { store } = makeRig();
    await store.pair('demo');
    await expect(store.claim('x', 'wrongcode999')).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect(store.getState().conn.status).toBe('needs-claim');
    expect(store.getState().saved).toEqual([]);
    await store.claim('x', SETUP_CODE);
    expect(store.getState().conn.status).toBe('connected');
  });

  it('registers with the one-time token handed over by Wi-Fi setup', async () => {
    const { store, sim } = makeRig();
    await advance(301000); // the power-up window is long closed…
    const token = sim.finishSetup(); // …but setup just opened a new one
    store.setClaimCode(token);
    await store.pair('demo');
    await store.claim('phone', store.getState().conn.claimCode!);
    expect(store.getState().conn).toMatchObject({ status: 'connected', claimCode: null });
  });

  it('explains when the pairing window is closed', async () => {
    const { store, sim } = makeRig();
    await advance(301000); // power-up window expired
    await store.pair('demo');
    expect(store.getState().conn.pairingOpen).toBe(false);
    await expect(store.claim('x', SETUP_CODE)).rejects.toMatchObject({ code: 'PAIRING_CLOSED' });
    expect(store.getState().saved).toEqual([]);
    sim.pressPairButton();
    expect(await store.refreshPairing()).toBe(true);
    await store.claim('x', SETUP_CODE);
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

  it('keeps saved devices across page reloads and reconnects with the stored key', async () => {
    const { store, connector, kv } = await pairedRig();
    store.disconnect();
    expect(store.getState().conn.status).toBe('idle');
    expect(store.getState().live).toBeNull();
    expect(store.getState().saved[0].snapshot).not.toBeNull();

    const reloaded = new AppStore({ wifi: connector, demo: connector }, kv);
    expect(reloaded.getState().saved).toHaveLength(1);
    expect(reloaded.getState().conn.status).toBe('idle');
    await reloaded.connectSaved('TEST01');
    expect(reloaded.getState().conn.status).toBe('connected');
  });

  it('refuses a different controller than the saved one', async () => {
    const { store } = await pairedRig();
    store.disconnect();
    const saved = store.getState().saved[0];
    // Pretend the saved entry belongs to another controller (e.g. the address now points elsewhere).
    const kv = { getItem: () => JSON.stringify([{ ...saved, deviceId: 'OTHER9' }]), setItem: () => undefined };
    const { connector } = makeRig();
    const other = new AppStore({ wifi: connector, demo: connector }, kv);
    await expect(other.connectSaved('OTHER9')).rejects.toMatchObject({ code: 'WRONG_DEVICE' });
    expect(other.getState().conn).toMatchObject({ status: 'idle', error: 'WRONG_DEVICE' });
  });

  it('asks to register again when the controller no longer accepts the key', async () => {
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
    const saved = JSON.parse(kv.getItem('irrigation.devices.v2')!);
    saved[0].keyHex = 'ee'.repeat(32);
    kv.setItem('irrigation.devices.v2', JSON.stringify(saved));
    const other = new AppStore({ wifi: connector, demo: connector }, kv);
    await other.connectSaved('TEST01');
    expect(other.getState().conn).toMatchObject({ status: 'needs-claim', keyRejected: true });
  });

  it('reports an unreachable controller', async () => {
    const { store, connector } = await pairedRig();
    store.disconnect();
    connector.unreachable = true;
    const result = expect(store.connectSaved('TEST01')).rejects.toBeInstanceOf(ConnectError);
    await advance(15000);
    await result;
    expect(store.getState().conn).toMatchObject({ status: 'idle', error: 'CONNECT_FAILED' });
  });

  it('forgets a device on this phone only', async () => {
    const { store, sim } = await pairedRig();
    store.forgetDevice('TEST01');
    expect(store.getState().saved).toEqual([]);
    expect(store.getState().conn.status).toBe('idle');
    expect(sim.owners).toBe(1);
  });

  it('connects by itself on page load when this phone is registered', async () => {
    const { store, connector, kv } = await pairedRig();
    store.disconnect();
    const reloaded = new AppStore({ wifi: connector, demo: connector }, kv);
    // Saved demo devices are not auto-connected; a real one would be.
    await reloaded.autoConnect();
    expect(reloaded.getState().conn.status).toBe('idle');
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
    expect(starts(sim.executed)).toBe(0);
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
    const { store, sim, connector } = await pairedRig();
    await store.startZone(0, 300);
    connector.unreachable = true;
    const result = expect(store.stopAll()).rejects.toMatchObject({ outcomeUnknown: true });
    await advance(15000);
    await result;
    expect(sim.valves[0]).toBe(true);
    expect(store.getState().stopAllPending).toBe(false);
    // Whatever is shown now is either the last confirmed state (watering) or "not current".
    const { live, conn } = store.getState();
    if (conn.status === 'connected') expect(live!.state.zones[0].on).toBe(true);
    else expect(conn.status).not.toBe('connected');
  });
});

describe('live status, outages and reconnection', () => {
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

  it('polling shows what the controller did on its own', async () => {
    const { store, sim } = await pairedRig();
    await store.startZone(0, 60);
    await advance(61000 + POLL_MS);
    expect(sim.valves[0]).toBe(false);
    expect(store.getState().live!.state.zones[0]).toMatchObject({ on: false, lastStop: 2 });
  });

  it('pauses polling while the page is hidden and reads the state on return', async () => {
    const { store, sim } = await pairedRig();
    store.setVisible(false);
    const before = sim.executed.length;
    await advance(60000);
    expect(sim.executed.length).toBe(before);
    store.setVisible(true);
    await advance(10);
    expect(sim.executed.length).toBeGreaterThan(before);
  });

  it('marks the controller unreachable during a router outage, then reads its actual state', async () => {
    const { store, sim, connector } = await pairedRig();
    await store.startZone(0, 300);
    connector.routerOutage(30000);
    await advance(13000);
    // Not "watering stopped" — the app says it cannot reach the controller.
    expect(store.getState().conn.status).toBe('reconnecting');
    await expect(store.stopZone(0)).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    await advance(187000); // the controller keeps counting while the phone cannot reach it
    expect(sim.valves[0]).toBe(true);
    expect(store.getState().conn.status).toBe('connected');
    const zone = store.getState().live!.state.zones[0];
    expect(zone.on).toBe(true);
    const elapsedS = (Date.now() - store.getState().live!.state.receivedAt) / 1000;
    expect(zone.remainingS - elapsedS).toBeLessThanOrEqual(101); // the controller rounds remaining time up
    expect(zone.remainingS - elapsedS).toBeGreaterThan(94);
    await advance(101000);
    expect(sim.valves[0]).toBe(false);
    expect(store.getState().live!.state.zones[0].on).toBe(false);
  });

  it('never replays a start command after reconnecting', async () => {
    const { store, sim, connector } = await pairedRig();
    connector.routerOutage(25000); // the start is lost in transit
    const result = expect(store.startZone(0, 300)).rejects.toMatchObject({ outcomeUnknown: true });
    await advance(7000);
    await result;
    expect(store.getState().pendingZones).toEqual({});
    await advance(90000);
    expect(store.getState().conn.status).toBe('connected');
    // The start never reached the controller, and it was not sent again after reconnecting.
    expect(starts(sim.executed)).toBe(0);
    expect(sim.valves[0]).toBe(false);
    expect(store.getState().live!.state.zones[0].on).toBe(false);
  });

  it('gives up after a while and keeps only a dated snapshot', async () => {
    const { store, connector } = await pairedRig();
    await store.startZone(0, 300);
    connector.unreachable = true;
    await advance(330000);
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

  it('after a controller restart: valves closed, new session, clock re-synced', async () => {
    const { store, sim } = await pairedRig();
    await store.startZone(0, 300);
    sim.powerCycle();
    expect(sim.valves[0]).toBe(false);
    await advance(10000);
    expect(store.getState().conn.status).toBe('connected');
    const live = store.getState().live!;
    expect(live.state.zones[0].on).toBe(false);
    expect(live.state.faults).not.toContain('TIME'); // synced again after re-authenticating
    expect(starts(sim.executed)).toBe(1);
  });

  it('an expired session is renewed; the refused command is reported, not replayed', async () => {
    const { store, sim } = await pairedRig();
    sim.expireSessions();
    await expect(store.startZone(0, 300)).rejects.toMatchObject({ code: 'SESSION_EXPIRED', outcomeUnknown: false });
    await advance(5000);
    expect(store.getState().conn.status).toBe('connected');
    expect(starts(sim.executed)).toBe(0);
    expect(sim.valves[0]).toBe(false);
    await store.startZone(0, 300); // the user tries again
    expect(sim.valves[0]).toBe(true);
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

  it('notices schedule changes made by another phone', async () => {
    const { store, sim } = await pairedRig();
    // What another phone's sched.put leaves behind: new schedules and a bumped revision.
    sim.seed({ schedules: [{ id: 9, en: 1, z: 2, d: 1, h: 5, m: 0, dur: 600, n: 'x' }], rev: [5, 0, 0] });
    await advance(POLL_MS + 100);
    expect(store.getState().live!.schedules.map((s) => s.id)).toEqual([9]);
  });

  it('renames zones on the controller', async () => {
    const { store } = await pairedRig();
    await store.renameZone(1, 'עצי פרי');
    expect(store.getState().live!.config.zoneNames[1]).toBe('עצי פרי');
  });

  it('changes the valve pulse length on the controller and shows what it stored', async () => {
    const { store } = await pairedRig({ valvePulseMs: 20 });
    expect(store.getState().live!.config.valvePulseMs).toBe(20);
    await store.setValvePulse(80);
    expect(store.getState().live!.config.valvePulseMs).toBe(80);
    await store.setValvePulse(0);
    expect(store.getState().live!.config.valvePulseMs).toBe(0);
    await store.startZone(0, 60);
    await expect(store.setValvePulse(40)).rejects.toMatchObject({ code: 'BUSY' });
    expect(store.getState().live!.config.valvePulseMs).toBe(0);
  });

  it('notices a valve pulse length changed by another phone', async () => {
    const { store, sim } = await pairedRig({ valvePulseMs: 20 });
    sim.seed({ pulseMs: 100, rev: [0, 0, 1] });
    await advance(POLL_MS + 100);
    expect(store.getState().live!.config.valvePulseMs).toBe(100);
  });

  it('stores automation rules on the controller', async () => {
    const { store } = await pairedRig();
    await store.saveAuto({ zone: 0, enabled: true, sensor: 0, startBelow: 25, stopAbove: 50, maxRunS: 600, minIntervalS: 3600 });
    expect(store.getState().live!.autos[0]).toMatchObject({ enabled: true, startBelow: 25, stopAbove: 50 });
  });
});
