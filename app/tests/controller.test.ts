// SIMULATED verification of the controller contract (local network API v2)
// against the virtual controller. The firmware implements the same rules, but
// nothing in this file exercises a physical ESP32.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ControllerApi } from '../src/device/ControllerApi';
import type { AutoRule, Schedule } from '../src/domain/types';
import { AutoStatus, SensorStatus, StopReason, ZoneSource } from '../src/protocol/constants';
import { authMac, randomBytes, toHex } from '../src/protocol/crypto';
import { SESSION_IDLE_MS } from '../src/sim/SimController';
import { advance, advancePolling, makeApi, SETUP_CODE, T0 } from './rig';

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

const newKey = () => toHex(randomBytes(32));

describe('ownership, sessions and authorization', () => {
  it('refuses commands without a session', async () => {
    const { link } = await makeApi();
    const { api } = await link();
    await expect(api.getState()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(api.startZone(0, 60)).rejects.toMatchObject({ code: 'UNAUTHORIZED', outcomeUnknown: false });
    await expect(api.stopAll()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('refuses a forged or stale session token', async () => {
    const { sim, link, client, api } = await makeApi();
    const other = await link();
    other.client.token = 'ab'.repeat(16);
    await expect(other.api.startZone(0, 60)).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    sim.powerCycle(); // sessions live in RAM only
    expect(client.token).not.toBeNull();
    await expect(api.getState()).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    expect(sim.valves).toEqual([false, false, false]);
  });

  it('expires idle sessions', async () => {
    const { api } = await makeApi();
    await advance(SESSION_IDLE_MS - 60000);
    await expect(api.getState()).resolves.toBeTruthy(); // use extends the session
    await advance(SESSION_IDLE_MS - 60000);
    await expect(api.getState()).resolves.toBeTruthy();
    await advance(SESSION_IDLE_MS + 1000);
    await expect(api.getState()).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
  });

  it('only accepts a new owner while the pairing window is open', async () => {
    const { sim, link } = await makeApi();
    // The first claim closed the window.
    const second = await link();
    expect(second.hello.claimed).toBe(true);
    expect(second.hello.pairing).toBe(false);
    await expect(second.api.claim(newKey(), 'x', SETUP_CODE)).rejects.toMatchObject({ code: 'PAIRING_CLOSED' });
    sim.pressPairButton();
    await second.api.claim(newKey(), 'x', SETUP_CODE);
    expect(sim.owners).toBe(2);
    await expect(second.api.getState()).resolves.toBeTruthy();
  });

  it('needs the setup code (or the setup token) as proof of physical access', async () => {
    const { sim, link } = await makeApi();
    sim.pressPairButton();
    const { api } = await link();
    await expect(api.claim(newKey(), 'x', 'wrongcode123')).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect(sim.owners).toBe(1);
    // Spaces and dashes as printed on the label are accepted.
    await api.claim(newKey(), 'x', 'K7QM-4RTX 2PAB');
    expect(sim.owners).toBe(2);
  });

  it('accepts the one-time token from Wi-Fi setup exactly once', async () => {
    const { sim, link } = await makeApi();
    const token = sim.finishSetup();
    const a = await link();
    await a.api.claim(newKey(), 'a', token);
    sim.pressPairButton();
    const b = await link();
    await expect(b.api.claim(newKey(), 'b', token)).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    expect(sim.owners).toBe(2);
  });

  it('closes the pairing window by itself', async () => {
    const { sim, link } = await makeApi();
    sim.pressPairButton();
    await advance(601000);
    const { api } = await link();
    await expect(api.claim(newKey(), 'x', SETUP_CODE)).rejects.toMatchObject({ code: 'PAIRING_CLOSED' });
  });

  it('authenticates with the owner key and rejects a wrong key', async () => {
    const { relink, link } = await makeApi();
    const ok = await relink();
    await expect(ok.api.getState()).resolves.toBeTruthy();
    const bad = await link();
    const cn = toHex(randomBytes(16));
    await expect(bad.api.auth(bad.hello.nonce, cn, authMac('00'.repeat(32), bad.hello.nonce, cn))).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    await expect(bad.api.getState()).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('a recorded proof cannot be replayed: every challenge works once', async () => {
    const { keyHex, link } = await makeApi();
    const a = await link();
    const cn = toHex(randomBytes(16));
    const mac = authMac(keyHex, a.hello.nonce, cn);
    await a.api.auth(a.hello.nonce, cn, mac);
    const b = await link();
    expect(b.hello.nonce).not.toBe(a.hello.nonce);
    await expect(b.api.auth(a.hello.nonce, cn, mac)).rejects.toMatchObject({ code: 'BAD_CHALLENGE' });
  });

  it('a challenge expires after a short time', async () => {
    const { keyHex, link } = await makeApi();
    const a = await link();
    await advance(31000);
    const cn = toHex(randomBytes(16));
    await expect(a.api.auth(a.hello.nonce, cn, authMac(keyHex, a.hello.nonce, cn))).rejects.toMatchObject({ code: 'BAD_CHALLENGE' });
  });

  it('flooding hello cannot lock an owner out', async () => {
    const { keyHex, link, relink } = await makeApi();
    for (let round = 0; round < 10; round++) {
      const victim = await link();
      for (let i = 0; i < 9; i++) await link(); // someone else's hellos push the challenge out
      const cn = toHex(randomBytes(16));
      await expect(victim.api.auth(victim.hello.nonce, cn, authMac(keyHex, victim.hello.nonce, cn))).rejects.toMatchObject({
        code: 'BAD_CHALLENGE',
      });
    }
    await expect(relink()).resolves.toBeTruthy(); // not locked out
  });

  it('locks out a client after repeated failures, longer each time', async () => {
    const { link, relink } = await makeApi();
    const fail = async () => {
      for (let i = 0; i < 5; i++) {
        const { api, hello } = await link();
        const cn = toHex(randomBytes(16));
        await expect(api.auth(hello.nonce, cn, authMac('11'.repeat(32), hello.nonce, cn))).rejects.toMatchObject({ code: 'AUTH_FAILED' });
      }
    };
    await fail();
    await expect(relink()).rejects.toMatchObject({ code: 'LOCKED_OUT' });
    await advance(61000);
    await fail();
    await advance(61000);
    await expect(relink()).rejects.toMatchObject({ code: 'LOCKED_OUT' }); // second lockout: 2 minutes
    await advance(60000);
    await expect(relink()).resolves.toBeTruthy();
  });

  it('wrong setup codes count towards the lockout too', async () => {
    const { sim, link } = await makeApi();
    sim.pressPairButton();
    for (let i = 0; i < 5; i++) {
      const { api } = await link();
      await expect(api.claim(newKey(), 'x', `guess${i}aaaaaaa`)).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    }
    const { api } = await link();
    await expect(api.claim(newKey(), 'x', SETUP_CODE)).rejects.toMatchObject({ code: 'LOCKED_OUT' });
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

  it('ends a session on request', async () => {
    const { api, client } = await makeApi();
    const token = client.token;
    await api.endSession();
    client.token = token;
    await expect(api.getState()).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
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

  it('finishes a timed run even when the phone is gone and the router is down', async () => {
    const { sim, api, client, connector } = await makeApi();
    await api.startZone(0, 300);
    client.close(); // browser closed
    connector.unreachable = true; // router restart / Wi-Fi lost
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

});

describe('valve pulse length (latching driver: an open and a close output per valve)', () => {
  it('reports the setting only on hardware that has it', async () => {
    const held = await makeApi();
    expect((await held.api.getConfig()).valvePulseMs).toBeNull();
    await expect(held.api.setValvePulse(40)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    const latching = await makeApi({ valvePulseMs: 20 });
    expect((await latching.api.getConfig()).valvePulseMs).toBe(20);
  });

  it('closes every valve with a pulse at start-up', async () => {
    const { sim } = await makeApi({ valvePulseMs: 20 });
    expect(sim.drive).toEqual([
      { zone: 0, out: 'close', ms: 20 },
      { zone: 1, out: 'close', ms: 20 },
      { zone: 2, out: 'close', ms: 20 },
    ]);
  });

  it('opens and closes with pulses of the chosen length', async () => {
    const { sim, api } = await makeApi({ valvePulseMs: 20 });
    await api.setValvePulse(70);
    expect((await api.getConfig()).valvePulseMs).toBe(70);
    sim.drive.length = 0;
    await api.startZone(1, 60);
    expect(sim.drive).toEqual([{ zone: 1, out: 'open', ms: 70 }]);
    await advance(61000); // the controller's own timer ends the run
    expect(sim.drive).toEqual([
      { zone: 1, out: 'open', ms: 70 },
      { zone: 1, out: 'close', ms: 70 },
    ]);
  });

  it('accepts 20 to 100 ms in steps of 10, or continuous, and nothing else', async () => {
    const { api } = await makeApi({ valvePulseMs: 20 });
    for (const ms of [20, 30, 40, 50, 60, 70, 80, 90, 100, 0]) {
      await api.setValvePulse(ms);
      expect((await api.getConfig()).valvePulseMs).toBe(ms);
    }
    for (const ms of [10, 25, 110, -20, 20.5]) {
      await expect(api.setValvePulse(ms)).rejects.toMatchObject({ code: 'INVALID_ARG' });
    }
    expect((await api.getConfig()).valvePulseMs).toBe(0);
  });

  it('continuous: holds the open output while watering, then releases it and pulses close', async () => {
    const { sim, api } = await makeApi({ valvePulseMs: 20 });
    await api.setValvePulse(0);
    sim.drive.length = 0;
    await api.startZone(0, 120);
    await advance(60000);
    expect(sim.drive).toEqual([{ zone: 0, out: 'hold', ms: 0 }]);
    await api.stopZone(0);
    expect(sim.drive).toEqual([
      { zone: 0, out: 'hold', ms: 0 },
      { zone: 0, out: 'release', ms: 0 },
      { zone: 0, out: 'close', ms: 100 },
    ]);
    expect(sim.valves[0]).toBe(false);
  });

  it('cannot be changed while a zone is watering', async () => {
    const { api } = await makeApi({ valvePulseMs: 20 });
    await api.startZone(0, 60);
    await expect(api.setValvePulse(50)).rejects.toMatchObject({ code: 'BUSY' });
    expect((await api.getConfig()).valvePulseMs).toBe(20);
    await api.stopZone(0);
    await api.setValvePulse(50);
    expect((await api.getConfig()).valvePulseMs).toBe(50);
  });

  it('survives a restart and is used for the start-up close pulses', async () => {
    const { sim, relink } = await makeApi({ valvePulseMs: 20 });
    await (await relink()).api.setValvePulse(90);
    sim.drive.length = 0;
    sim.powerCycle();
    expect(sim.drive).toEqual([
      { zone: 0, out: 'close', ms: 90 },
      { zone: 1, out: 'close', ms: 90 },
      { zone: 2, out: 'close', ms: 90 },
    ]);
    expect((await (await relink()).api.getConfig()).valvePulseMs).toBe(90);
  });

  it('counts as a configuration change, so other phones re-read it', async () => {
    const { api } = await makeApi({ valvePulseMs: 20 });
    const before = (await api.getState()).rev.config;
    await api.setValvePulse(60);
    expect((await api.getState()).rev.config).toBe(before + 1);
    await api.setValvePulse(60); // unchanged: nothing to re-read
    expect((await api.getState()).rev.config).toBe(before + 1);
  });
});

describe('duplicate commands, timeouts and lost answers', () => {
  it('executes a repeated command id only once', async () => {
    const { sim, client } = await makeApi();
    sim.dropResponses = 1; // the first answer is lost → the client retries with the same id
    const pending = client.request<{ z: number[][] }>('zone.start', { z: 0, dur: 100 }, { retries: 1, timeoutMs: 5000 });
    await advance(5400);
    const reply = await pending;
    // The retry was answered from the duplicate cache: still the original
    // answer (100 s remaining), not a second start.
    expect(reply.z[0][1]).toBe(100);
    expect(sim.executed.filter((op) => op === 'zone.start')).toHaveLength(1);
    await advance(96000);
    expect(sim.valves[0]).toBe(false);
  });

  it('the same id from another session is a different command', async () => {
    const { sim, relink, client } = await makeApi();
    const other = await relink();
    const body = (z: number) => JSON.stringify({ id: 42, op: 'zone.stop', a: { z } });
    sim.handleRpc(body(0), client.token);
    sim.handleRpc(body(1), other.client.token);
    expect(sim.executed.filter((op) => op === 'zone.stop')).toHaveLength(2);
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
    await advance(13000);
    expect((await pending).zones[0].on).toBe(false);
    expect(sim.valves[0]).toBe(false);
  });

  it('an unreachable controller is "outcome unknown", never "stopped"', async () => {
    const { sim, api, connector } = await makeApi();
    await api.startZone(0, 600);
    connector.unreachable = true;
    const pending = expect(api.stopAll()).rejects.toMatchObject({ code: 'TIMEOUT', outcomeUnknown: true });
    await advance(15000);
    await pending;
    expect(sim.valves[0]).toBe(true);
  });

  it('rejects requests on a closed client without sending them', async () => {
    const { sim, api, client } = await makeApi();
    client.close();
    await expect(api.startZone(0, 60)).rejects.toMatchObject({ code: 'NOT_CONNECTED', outcomeUnknown: false });
    expect(sim.valves[0]).toBe(false);
  });

  it('answers malformed requests with BAD_REQUEST and keeps working', async () => {
    const { sim, api, client } = await makeApi();
    expect(sim.handleRpc('{{', client.token)).toContain('BAD_REQUEST');
    expect(sim.handleRpc('{"id":"x","op":"state.get"}', client.token)).toContain('BAD_REQUEST');
    expect(sim.handleRpc(JSON.stringify({ id: 1, op: 'zone.name', a: { z: 0, n: 'x'.repeat(5000) } }), client.token)).toContain('BAD_REQUEST');
    await expect(api.getState()).resolves.toBeTruthy();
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
    await advancePolling(api, 31 * 60000); // past the post-restart interval
    expect(sim.valves[0]).toBe(false); // 40% is above the start threshold
    sim.setSensor(0, 29);
    await advancePolling(api, 2000);
    expect(sim.valves[0]).toBe(true);
    expect((await api.getState()).zones[0].source).toBe(ZoneSource.Auto);
    sim.setSensor(0, 40); // between thresholds: keep watering
    await advancePolling(api, 5000);
    expect(sim.valves[0]).toBe(true);
    sim.setSensor(0, 46);
    await advancePolling(api, 2000);
    expect(sim.valves[0]).toBe(false);
    const state = await api.getState();
    expect(state.zones[0].lastStop).toBe(StopReason.AutoThreshold);
    expect(state.auto[0]).toBe(AutoStatus.Cooldown);
  });

  it('enforces the maximum duration and the minimum interval', async () => {
    const { sim, api } = await makeApi();
    sim.setSensor(0, 20);
    await api.putAuto(rule({ maxRunS: 300, minIntervalS: 1800 }));
    await advancePolling(api, 29 * 60000);
    expect(sim.valves[0]).toBe(false); // interval after restart not over yet
    await advancePolling(api, 62000);
    expect(sim.valves[0]).toBe(true);
    await advancePolling(api, 301000);
    expect(sim.valves[0]).toBe(false); // still dry, but the cycle limit was reached
    expect((await api.getState()).zones[0].lastStop).toBe(StopReason.AutoMaxDuration);
    await advancePolling(api, 25 * 60000);
    expect(sim.valves[0]).toBe(false);
    await advancePolling(api, 6 * 60000);
    expect(sim.valves[0]).toBe(true);
  });

  it('stops and reports a fault when the sensor reading becomes invalid', async () => {
    const { sim, api } = await makeApi();
    sim.setSensor(0, 20);
    await api.putAuto(rule());
    await advancePolling(api, 31 * 60000);
    expect(sim.valves[0]).toBe(true);
    sim.setSensor(0, null);
    await advancePolling(api, 1000);
    expect(sim.valves[0]).toBe(false);
    const state = await api.getState();
    expect(state.zones[0].lastStop).toBe(StopReason.SensorFault);
    expect(state.auto[0]).toBe(AutoStatus.SensorFault);
    expect(state.sensors[0].status).toBe(SensorStatus.Invalid);
    await advancePolling(api, 60 * 60000);
    expect(sim.valves[0]).toBe(false);
  });

  it('stops and reports a fault when the sensor reading goes stale', async () => {
    const { sim, api } = await makeApi();
    sim.setSensor(0, 20);
    await api.putAuto(rule());
    await advancePolling(api, 31 * 60000);
    expect(sim.valves[0]).toBe(true);
    sim.freezeSensor(0, true);
    await advancePolling(api, 62000);
    expect(sim.valves[0]).toBe(false);
    const state = await api.getState();
    expect(state.sensors[0].status).toBe(SensorStatus.Stale);
    expect(state.auto[0]).toBe(AutoStatus.SensorFault);
  });

  it('a manual stop also holds automation off for the interval', async () => {
    const { sim, api } = await makeApi();
    sim.setSensor(0, 20);
    await api.putAuto(rule());
    await advancePolling(api, 31 * 60000);
    expect(sim.valves[0]).toBe(true);
    await api.stopAll();
    await advancePolling(api, 10 * 60000);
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
