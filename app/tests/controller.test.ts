// SIMULATED verification of the controller contract (protocol v1) against the
// virtual controller. The firmware implements the same rules, but nothing in
// this file exercises a physical ESP32.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ControllerApi } from '../src/device/ControllerApi';
import { ControllerClient } from '../src/device/ControllerClient';
import type { AutoRule, Schedule } from '../src/domain/types';
import { AutoStatus, SensorStatus, StopReason, ZoneSource } from '../src/protocol/constants';
import { authMac, randomBytes, toHex } from '../src/protocol/crypto';
import { advance, makeApi, T0 } from './rig';

afterEach(() => vi.useRealTimers());

const sched = (patch: Partial<Schedule> = {}): Schedule => ({
  id: 0,
  enabled: true,
  zone: 0,
  days: 0x7f,
  hour: 10,
  minute: 30,
  durationS: 600,
  name: 'morning',
  ...patch,
});

const rule = (patch: Partial<AutoRule> = {}): AutoRule => ({
  zone: 0,
  enabled: true,
  sensor: 0,
  startBelow: 30,
  stopAbove: 45,
  maxRunS: 600,
  minIntervalS: 1800,
  ...patch,
});

/** Sets the controller clock to T0 (UTC, no offset) plus whatever has elapsed. */
const syncTime = (api: ControllerApi, off = 0, tr: [number, number][] = []) =>
  api.setTime({ epochS: Math.floor(Date.now() / 1000), utcOffsetMin: off, transitions: tr });

describe('ownership and authorization', () => {
  it('refuses commands before authentication', async () => {
    const { link } = await makeApi();
    const { api } = await link();
    await expect(api.getState()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(api.startZone(0, 60)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(api.stopAll()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('only accepts a new owner while the pairing window is open', async () => {
    const { sim, link } = await makeApi();
    // The first claim closed the window.
    const second = await link();
    expect(second.hello.claimed).toBe(true);
    expect(second.hello.pairing).toBe(false);
    await expect(second.api.claim(toHex(randomBytes(32)), 'x')).rejects.toMatchObject({ code: 'PAIRING_CLOSED' });
    sim.pressPairButton();
    await second.api.claim(toHex(randomBytes(32)), 'x');
    expect(sim.owners).toBe(2);
    await expect(second.api.getState()).resolves.toBeTruthy();
  });

  it('closes the pairing window by itself', async () => {
    const { sim, link } = await makeApi();
    sim.pressPairButton();
    await advance(121000);
    const { api } = await link();
    await expect(api.claim(toHex(randomBytes(32)), 'x')).rejects.toMatchObject({ code: 'PAIRING_CLOSED' });
  });

  it('authenticates with the owner key and rejects a wrong key', async () => {
    const { relink, link } = await makeApi();
    const ok = await relink();
    await expect(ok.api.getState()).resolves.toBeTruthy();
    const bad = await link();
    const cn = toHex(randomBytes(16));
    await expect(bad.api.auth(cn, authMac('00'.repeat(32), bad.hello.nonce, cn))).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    await expect(bad.api.getState()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('a recorded proof cannot be replayed on a later connection', async () => {
    const { keyHex, link } = await makeApi();
    const a = await link();
    const cn = toHex(randomBytes(16));
    const mac = authMac(keyHex, a.hello.nonce, cn);
    await a.api.auth(cn, mac);
    const b = await link();
    expect(b.hello.nonce).not.toBe(a.hello.nonce);
    await expect(b.api.auth(cn, mac)).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  });

  it('locks out after repeated failures', async () => {
    const { link, relink } = await makeApi();
    const { api, hello } = await link();
    for (let i = 0; i < 5; i++) {
      const cn = toHex(randomBytes(16));
      await expect(api.auth(cn, authMac('11'.repeat(32), hello.nonce, cn))).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    }
    await expect(relink()).rejects.toMatchObject({ code: 'LOCKED_OUT' });
    await advance(61000);
    await expect(relink()).resolves.toBeTruthy();
  });

  it('rejects an unsupported protocol version', async () => {
    const { client } = await makeApi();
    await expect(client.request('hello', { proto: 99 })).rejects.toMatchObject({ code: 'UNSUPPORTED_VERSION' });
  });

  it('answers unknown commands and malformed arguments with errors', async () => {
    const { client } = await makeApi();
    await expect(client.request('nope')).rejects.toMatchObject({ code: 'UNKNOWN_OP' });
    await expect(client.request('zone.start', { z: 'a', dur: 60 })).rejects.toMatchObject({ code: 'INVALID_ARG' });
    await expect(client.request('zone.start', { z: 9, dur: 60 })).rejects.toMatchObject({ code: 'INVALID_ARG' });
  });
});

describe('manual watering', () => {
  it('keeps every valve closed after start-up', async () => {
    const { sim, api } = await makeApi();
    expect(sim.valves).toEqual([false, false, false]);
    const state = await api.getState();
    expect(state.zones.every((z) => !z.on)).toBe(true);
  });

  it('opens a zone for the requested time and closes it on its own', async () => {
    const { sim, api } = await makeApi();
    const state = await api.startZone(1, 120);
    expect(state.zones[1]).toMatchObject({ on: true, remainingS: 120, source: ZoneSource.Manual, totalS: 120 });
    expect(sim.valves).toEqual([false, true, false]);
    await advance(119000);
    expect(sim.valves[1]).toBe(true);
    await advance(2000);
    expect(sim.valves[1]).toBe(false);
    expect((await api.getState()).zones[1]).toMatchObject({ on: false, lastStop: StopReason.TimerDone });
  });

  it('finishes a timed run even when the phone disconnects', async () => {
    const { sim, api, client } = await makeApi();
    await api.startZone(0, 300);
    client.close();
    await advance(299000);
    expect(sim.valves[0]).toBe(true);
    await advance(2000);
    expect(sim.valves[0]).toBe(false);
  });

  it('enforces the watering limit on the controller', async () => {
    const { sim, api } = await makeApi({ maxRunS: 900 });
    await expect(api.startZone(0, 901)).rejects.toMatchObject({ code: 'INVALID_ARG' });
    await expect(api.startZone(0, 0)).rejects.toMatchObject({ code: 'INVALID_ARG' });
    expect(sim.valves[0]).toBe(false);
  });

  it('enforces valve concurrency', async () => {
    const { sim, api } = await makeApi({ maxConcurrent: 1 });
    await api.startZone(0, 60);
    await expect(api.startZone(1, 60)).rejects.toMatchObject({ code: 'BUSY' });
    await expect(api.startZone(0, 60)).rejects.toMatchObject({ code: 'ALREADY_ON' });
    expect(sim.valves).toEqual([true, false, false]);
  });

  it('stop and stop-all are confirmed and safe to repeat', async () => {
    const { sim, api } = await makeApi({ maxConcurrent: 2 });
    await api.startZone(0, 600);
    await api.startZone(2, 600);
    const afterStop = await api.stopZone(0);
    expect(afterStop.zones[0]).toMatchObject({ on: false, lastStop: StopReason.ManualStop });
    expect((await api.stopZone(0)).zones[0].on).toBe(false);
    const afterAll = await api.stopAll();
    expect(afterAll.zones.every((z) => !z.on)).toBe(true);
    expect(sim.valves).toEqual([false, false, false]);
    await expect(api.stopAll()).resolves.toBeTruthy();
  });

  it('pushes state changes to the phone', async () => {
    const { api, client } = await makeApi();
    const events: string[] = [];
    client.onEvent = (e) => events.push(e.ev);
    await api.startZone(0, 60);
    await advance(61000);
    expect(events).toContain('state');
  });
});

describe('duplicate commands, timeouts and lost answers', () => {
  it('executes a repeated command id only once', async () => {
    const { sim, client } = await makeApi();
    sim.dropResponses = 1; // the first answer is lost → the client retries with the same id
    const pending = client.request<{ z: number[][] }>('zone.start', { z: 0, dur: 100 }, { retries: 1, timeoutMs: 5000 });
    await advance(5000);
    const reply = await pending;
    // The retry was answered from the duplicate cache: still the original
    // answer (100 s remaining), not a second start.
    expect(reply.z[0][1]).toBe(100);
    await advance(96000);
    expect(sim.valves[0]).toBe(false);
  });

  it('reports a timeout as "outcome unknown" when no answer arrives', async () => {
    const { sim, api } = await makeApi();
    sim.dropResponses = 1;
    const pending = expect(api.startZone(0, 60)).rejects.toMatchObject({ code: 'TIMEOUT', outcomeUnknown: true });
    await advance(6000);
    await pending;
    // The command did run — which is exactly why the app must re-read state.
    expect((await api.getState()).zones[0].on).toBe(true);
  });

  it('retries stop until the controller confirms', async () => {
    const { sim, api } = await makeApi();
    await api.startZone(0, 600);
    sim.ignoreRequests = 2;
    const pending = api.stopZone(0);
    await advance(8000);
    expect((await pending).zones[0].on).toBe(false);
    expect(sim.valves[0]).toBe(false);
  });

  it('rejects in-flight commands when the link drops', async () => {
    const { sim, api, connector } = await makeApi();
    sim.ignoreRequests = 1;
    const pending = expect(api.startZone(0, 60)).rejects.toMatchObject({ code: 'DISCONNECTED', outcomeUnknown: true });
    connector.dropLink();
    await pending;
    await expect(api.getState()).rejects.toMatchObject({ code: 'NOT_CONNECTED', outcomeUnknown: false });
  });

  it('survives garbage frames', async () => {
    const { connector, api } = await makeApi();
    const picked = await connector.pick();
    const transport = await picked.connect();
    await transport.write(new Uint8Array([1]));
    await transport.write(new Uint8Array([9, 3, 0, 1, 2]));
    const frames: Uint8Array[] = [];
    transport.onFrame = (f) => frames.push(f);
    await transport.write(new Uint8Array([0, 0, 1, 0x7b, 0x7b])); // complete message, invalid JSON
    await advance(0);
    expect(new TextDecoder().decode(frames[0].subarray(3))).toContain('BAD_REQUEST');
    // (the earlier api belongs to a replaced link)
    await expect(api.getState()).rejects.toBeTruthy();
    const client = new ControllerClient(transport);
    await expect(new ControllerApi(client).hello()).resolves.toMatchObject({ proto: 1 });
  });
});

describe('schedules', () => {
  it('validates schedules on the controller', async () => {
    const { api } = await makeApi({ maxRunS: 1800 });
    await expect(api.putSchedule(sched({ days: 0 }))).rejects.toMatchObject({ code: 'INVALID_ARG' });
    await expect(api.putSchedule(sched({ hour: 24 }))).rejects.toMatchObject({ code: 'INVALID_ARG' });
    await expect(api.putSchedule(sched({ zone: 3 }))).rejects.toMatchObject({ code: 'INVALID_ARG' });
    await expect(api.putSchedule(sched({ durationS: 1801 }))).rejects.toMatchObject({ code: 'INVALID_ARG' });
    await expect(api.putSchedule(sched({ id: 77 }))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await api.listSchedules()).toEqual([]);
  });

  it('stores, updates and deletes schedules', async () => {
    const { api } = await makeApi();
    const id = await api.putSchedule(sched({ name: 'השקיית בוקר' }));
    expect(await api.listSchedules()).toEqual([sched({ id, name: 'השקיית בוקר' })]);
    await api.putSchedule(sched({ id, enabled: false, minute: 45 }));
    expect((await api.listSchedules())[0]).toMatchObject({ id, enabled: false, minute: 45 });
    await api.deleteSchedule(id);
    await api.deleteSchedule(id); // repeat is harmless
    expect(await api.listSchedules()).toEqual([]);
  });

  it('refuses conflicting schedules for the supported concurrency', async () => {
    const { api } = await makeApi({ maxConcurrent: 1 });
    const id = await api.putSchedule(sched({ zone: 0, hour: 6, minute: 0, durationS: 1200 }));
    await expect(api.putSchedule(sched({ zone: 1, hour: 6, minute: 10 }))).rejects.toMatchObject({
      code: 'CONFLICT',
      detail: String(id),
    });
    await expect(api.putSchedule(sched({ zone: 1, hour: 6, minute: 20 }))).resolves.toBeGreaterThan(0);
    // A disabled schedule may overlap; enabling it is checked again.
    const idle = await api.putSchedule(sched({ zone: 2, hour: 6, minute: 5, enabled: false }));
    await expect(api.putSchedule(sched({ id: idle, zone: 2, hour: 6, minute: 5, enabled: true }))).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('limits the number of schedules', async () => {
    const { api } = await makeApi({ maxSchedules: 2 });
    await api.putSchedule(sched({ hour: 1 }));
    await api.putSchedule(sched({ hour: 2 }));
    await expect(api.putSchedule(sched({ hour: 3 }))).rejects.toMatchObject({ code: 'FULL' });
  });

  it('runs a schedule on the controller with nobody connected', async () => {
    const { sim, api, client } = await makeApi();
    await syncTime(api);
    const id = await api.putSchedule(sched({ hour: 10, minute: 30, durationS: 600 })); // T0 is 10:00 UTC
    expect((await api.getState()).next).toEqual({ scheduleId: id, atMs: T0 + 30 * 60000 });
    client.close();
    await advance(29 * 60000);
    expect(sim.valves[0]).toBe(false);
    await advance(2 * 60000);
    expect(sim.valves[0]).toBe(true);
    await advance(10 * 60000);
    expect(sim.valves[0]).toBe(false);
  });

  it('honours weekdays and the local time zone', async () => {
    const { sim, api } = await makeApi();
    await syncTime(api, 180); // local time is 13:00 on Sunday
    await api.putSchedule(sched({ days: 0b0000010, hour: 13, minute: 10 })); // Mondays only
    await api.putSchedule(sched({ zone: 1, days: 0b0000001, hour: 13, minute: 20 })); // Sundays
    await advance(15 * 60000);
    expect(sim.valves).toEqual([false, false, false]);
    await advance(6 * 60000);
    expect(sim.valves).toEqual([false, true, false]);
    const state = await api.getState();
    expect(state.zones[1].source).toBe(ZoneSource.Schedule);
  });

  it('suspends schedules while the clock is not valid and reports it', async () => {
    const { sim, api } = await makeApi();
    await api.putSchedule(sched({ hour: 10, minute: 5 }));
    const state = await api.getState();
    expect(state.clockMs).toBeNull();
    expect(state.faults).toContain('TIME');
    expect(state.next).toBeNull();
    await advance(10 * 60000);
    expect(sim.valves[0]).toBe(false);
  });

  it('after a restart: valves closed, schedules kept but suspended until the clock is set', async () => {
    const { sim, api, relink } = await makeApi();
    await syncTime(api);
    await api.putSchedule(sched({ hour: 10, minute: 20, durationS: 600 }));
    await api.putSchedule(sched({ zone: 1, hour: 10, minute: 40, durationS: 600 }));
    await api.startZone(2, 3000);
    sim.powerCycle();
    expect(sim.valves).toEqual([false, false, false]);
    await advance(25 * 60000); // 10:20 passes without a valid clock
    expect(sim.valves).toEqual([false, false, false]);
    const next = await relink();
    const state = await next.api.getState();
    expect(state.faults).toContain('TIME');
    expect(state.zones.every((z) => !z.on)).toBe(true);
    expect(await next.api.listSchedules()).toHaveLength(2);
    await syncTime(next.api);
    // The missed 10:20 run is not made up; the 10:40 run happens.
    await advance(60000);
    expect(sim.valves).toEqual([false, false, false]);
    await advance(15 * 60000);
    expect(sim.valves).toEqual([false, true, false]);
  });

  it('skips a scheduled run when the hardware is busy', async () => {
    const { sim, api } = await makeApi({ maxConcurrent: 1 });
    await syncTime(api);
    await api.putSchedule(sched({ zone: 1, hour: 10, minute: 5, durationS: 600 }));
    await api.startZone(0, 1200);
    await advance(6 * 60000);
    expect(sim.valves).toEqual([true, false, false]);
    await advance(20 * 60000);
    expect(sim.valves).toEqual([false, false, false]);
  });

  it('does not start watering just because a schedule was saved at its start time', async () => {
    const { sim, api } = await makeApi();
    await syncTime(api);
    await api.putSchedule(sched({ hour: 10, minute: 0 }));
    await advance(5000);
    expect(sim.valves[0]).toBe(false);
  });

  it('applies a daylight-saving change sent by the phone', async () => {
    const { sim, api } = await makeApi();
    const change = Math.floor(T0 / 1000) + 600; // offset drops from +180 to +120 in 10 minutes
    await syncTime(api, 180, [[change, 120]]);
    await api.putSchedule(sched({ hour: 12, minute: 20 })); // 12:20 local only exists after the change
    await advance(11 * 60000);
    expect((await api.getState()).utcOffsetMin).toBe(120);
    expect(sim.valves[0]).toBe(false);
    await advance(10 * 60000);
    expect(sim.valves[0]).toBe(true);
  });
});

describe('sensor automation', () => {
  it('waters between the two thresholds (hysteresis)', async () => {
    const { sim, api } = await makeApi();
    sim.setSensor(0, 40);
    await api.putAuto(rule());
    await advance(31 * 60000); // past the post-restart interval
    expect(sim.valves[0]).toBe(false); // 40% is above the start threshold
    sim.setSensor(0, 29);
    await advance(2000);
    expect(sim.valves[0]).toBe(true);
    expect((await api.getState()).zones[0].source).toBe(ZoneSource.Auto);
    sim.setSensor(0, 40); // between thresholds: keep watering
    await advance(5000);
    expect(sim.valves[0]).toBe(true);
    sim.setSensor(0, 46);
    await advance(2000);
    expect(sim.valves[0]).toBe(false);
    const state = await api.getState();
    expect(state.zones[0].lastStop).toBe(StopReason.AutoThreshold);
    expect(state.auto[0]).toBe(AutoStatus.Cooldown);
  });

  it('enforces the maximum duration and the minimum interval', async () => {
    const { sim, api } = await makeApi();
    sim.setSensor(0, 20);
    await api.putAuto(rule({ maxRunS: 300, minIntervalS: 1800 }));
    await advance(29 * 60000);
    expect(sim.valves[0]).toBe(false); // interval after restart not over yet
    await advance(62000);
    expect(sim.valves[0]).toBe(true);
    await advance(301000);
    expect(sim.valves[0]).toBe(false); // still dry, but the cycle limit was reached
    expect((await api.getState()).zones[0].lastStop).toBe(StopReason.AutoMaxDuration);
    await advance(25 * 60000);
    expect(sim.valves[0]).toBe(false);
    await advance(6 * 60000);
    expect(sim.valves[0]).toBe(true);
  });

  it('stops and reports a fault when the sensor reading becomes invalid', async () => {
    const { sim, api } = await makeApi();
    sim.setSensor(0, 20);
    await api.putAuto(rule());
    await advance(31 * 60000);
    expect(sim.valves[0]).toBe(true);
    sim.setSensor(0, null);
    await advance(1000);
    expect(sim.valves[0]).toBe(false);
    const state = await api.getState();
    expect(state.zones[0].lastStop).toBe(StopReason.SensorFault);
    expect(state.auto[0]).toBe(AutoStatus.SensorFault);
    expect(state.sensors[0].status).toBe(SensorStatus.Invalid);
    await advance(60 * 60000);
    expect(sim.valves[0]).toBe(false);
  });

  it('stops and reports a fault when the sensor reading goes stale', async () => {
    const { sim, api } = await makeApi();
    sim.setSensor(0, 20);
    await api.putAuto(rule());
    await advance(31 * 60000);
    expect(sim.valves[0]).toBe(true);
    sim.freezeSensor(0, true);
    await advance(62000);
    expect(sim.valves[0]).toBe(false);
    const state = await api.getState();
    expect(state.sensors[0].status).toBe(SensorStatus.Stale);
    expect(state.auto[0]).toBe(AutoStatus.SensorFault);
  });

  it('a manual stop also holds automation off for the interval', async () => {
    const { sim, api } = await makeApi();
    sim.setSensor(0, 20);
    await api.putAuto(rule());
    await advance(31 * 60000);
    expect(sim.valves[0]).toBe(true);
    await api.stopAll();
    await advance(10 * 60000);
    expect(sim.valves[0]).toBe(false);
  });

  it('validates automation settings', async () => {
    const { api } = await makeApi({ maxRunS: 1800 });
    await expect(api.putAuto(rule({ startBelow: 45, stopAbove: 45 }))).rejects.toMatchObject({ code: 'INVALID_ARG' });
    await expect(api.putAuto(rule({ startBelow: 42, stopAbove: 45 }))).rejects.toMatchObject({ code: 'INVALID_ARG' });
    await expect(api.putAuto(rule({ sensor: 3 }))).rejects.toMatchObject({ code: 'INVALID_ARG' });
    await expect(api.putAuto(rule({ maxRunS: 1801 }))).rejects.toMatchObject({ code: 'INVALID_ARG' });
    await expect(api.putAuto(rule({ minIntervalS: 60 }))).rejects.toMatchObject({ code: 'INVALID_ARG' });
  });

  it('is not offered by hardware without sensors', async () => {
    const { api } = await makeApi({ sensors: [] });
    expect((await api.getConfig()).automation).toBe(false);
    expect(await api.listAuto()).toEqual([]);
    await expect(api.putAuto(rule())).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
});
