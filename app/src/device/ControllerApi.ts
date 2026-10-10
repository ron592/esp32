import type {
  AutoRule,
  ControllerConfig,
  ControllerState,
  Schedule,
  TimeSync,
} from '../domain/types';
import { PROTOCOL_VERSION } from '../protocol/constants';
import type {
  HelloResult,
  SessionResult,
  WireAuto,
  WireConfig,
  WireNet,
  WireSchedule,
  WireState,
} from '../protocol/messages';
import type { ControllerClient, RequestOptions } from './ControllerClient';

// Retry policy. Retries reuse the command id and session (see ControllerClient)
// and are only used for reads and idempotent writes. `zone.start` is never
// retried: when its answer is lost the app reads the state instead.
const READ = { retries: 1 };
const IDEMPOTENT_WRITE = { retries: 1 };
const STOP = { retries: 2, timeoutMs: 4000 };
const NO_RETRY = { retries: 0 };

export function decodeState(w: WireState, receivedAt: number): ControllerState {
  return {
    clockMs: w.tv ? w.t * 1000 : null,
    utcOffsetMin: w.off,
    uptimeS: w.up,
    zones: w.z.map(([on, rem, src, total, last]) => ({
      on: on === 1,
      remainingS: rem,
      source: src,
      totalS: total,
      lastStop: last,
    })),
    sensors: w.s.map(([status, value10, age]) => ({ status, value: value10 / 10, ageS: age })),
    auto: w.a,
    next: w.nx ? { scheduleId: w.nx[0], atMs: w.nx[1] * 1000 } : null,
    faults: w.f,
    rev: { schedules: w.rev[0], automation: w.rev[1], config: w.rev[2] },
    receivedAt,
  };
}

export function decodeSchedule(w: WireSchedule): Schedule {
  return {
    id: w.id,
    enabled: w.en === 1,
    zone: w.z,
    days: w.d,
    hour: w.h,
    minute: w.m,
    durationS: w.dur,
    name: w.n,
  };
}

export function encodeSchedule(s: Schedule): WireSchedule {
  return { id: s.id, en: s.enabled ? 1 : 0, z: s.zone, d: s.days, h: s.hour, m: s.minute, dur: s.durationS, n: s.name };
}

export function decodeAuto(w: WireAuto): AutoRule {
  return {
    zone: w.z,
    enabled: w.en === 1,
    sensor: w.s,
    startBelow: w.lo,
    stopAbove: w.hi,
    maxRunS: w.max,
    minIntervalS: w.gap,
  };
}

export function encodeAuto(a: AutoRule): WireAuto {
  return { z: a.zone, en: a.enabled ? 1 : 0, s: a.sensor, lo: a.startBelow, hi: a.stopAbove, max: a.maxRunS, gap: a.minIntervalS };
}

/** Typed commands of the local network API v2. */
export class ControllerApi {
  constructor(
    readonly client: ControllerClient,
    private now: () => number = Date.now,
  ) {}

  hello(): Promise<HelloResult> {
    return this.client.request<HelloResult>('hello', { proto: PROTOCOL_VERSION }, READ);
  }

  /**
   * Registers a new owner key. `code` is the one-time claim token from Wi-Fi
   * setup, or the setup code printed on the controller. Only accepted while
   * the pairing window is open. Starts a session.
   */
  async claim(keyHex: string, label: string, code: string): Promise<SessionResult> {
    const r = await this.client.request<SessionResult>('claim', { key: keyHex, label, code }, NO_RETRY);
    this.client.token = r.tok;
    return r;
  }

  /** Proves possession of the owner key for `nonce` (from hello). Starts a session. */
  async auth(nonceHex: string, clientNonceHex: string, macHex: string): Promise<SessionResult> {
    const r = await this.client.request<SessionResult>('auth', { n: nonceHex, cn: clientNonceHex, mac: macHex }, NO_RETRY);
    this.client.token = r.tok;
    return r;
  }

  /** Ends the session on the controller (best effort). */
  async endSession(): Promise<void> {
    try {
      await this.client.request('session.end', undefined, { retries: 0, timeoutMs: 2000 });
    } finally {
      this.client.token = null;
    }
  }

  getNet(): Promise<WireNet> {
    return this.client.request<WireNet>('net.get', undefined, READ);
  }

  async getConfig(): Promise<ControllerConfig> {
    const w = await this.client.request<WireConfig>('cfg.get', undefined, READ);
    return {
      zoneNames: w.zones.map((z) => z.n),
      sensors: w.sensors.map((s) => ({ kind: s.k, unit: s.u, name: s.n, zone: s.z })),
      maxConcurrent: w.caps.mc,
      maxSchedules: w.caps.ms,
      maxRunS: w.caps.mr,
      automation: w.caps.auto,
      valvePulseMs: w.pulse ?? null,
    };
  }

  async getState(options: RequestOptions = READ): Promise<ControllerState> {
    return this.state(await this.client.request<WireState>('state.get', undefined, options));
  }

  async startZone(zone: number, durationS: number): Promise<ControllerState> {
    return this.state(await this.client.request<WireState>('zone.start', { z: zone, dur: durationS }, NO_RETRY));
  }

  async stopZone(zone: number): Promise<ControllerState> {
    return this.state(await this.client.request<WireState>('zone.stop', { z: zone }, STOP));
  }

  async stopAll(): Promise<ControllerState> {
    return this.state(await this.client.request<WireState>('stop.all', undefined, STOP));
  }

  async setTime(sync: TimeSync): Promise<ControllerState> {
    const args = { t: sync.epochS, off: sync.utcOffsetMin, tr: sync.transitions };
    return this.state(await this.client.request<WireState>('time.set', args, IDEMPOTENT_WRITE));
  }

  async listSchedules(): Promise<Schedule[]> {
    const r = await this.client.request<{ items: WireSchedule[] }>('sched.list', undefined, READ);
    return r.items.map(decodeSchedule);
  }

  /** Creates (id 0) or replaces a schedule; resolves with the stored id. */
  async putSchedule(schedule: Schedule): Promise<number> {
    const r = await this.client.request<{ id: number }>('sched.put', { s: encodeSchedule(schedule) }, IDEMPOTENT_WRITE);
    return r.id;
  }

  deleteSchedule(id: number): Promise<void> {
    return this.client.request('sched.del', { id }, IDEMPOTENT_WRITE);
  }

  async listAuto(): Promise<AutoRule[]> {
    const r = await this.client.request<{ items: WireAuto[] }>('auto.list', undefined, READ);
    return r.items.map(decodeAuto);
  }

  putAuto(rule: AutoRule): Promise<void> {
    return this.client.request('auto.put', { r: encodeAuto(rule) }, IDEMPOTENT_WRITE);
  }

  renameZone(zone: number, name: string): Promise<void> {
    return this.client.request('zone.name', { z: zone, n: name }, IDEMPOTENT_WRITE);
  }

  /** 0 = continuous, otherwise the pulse length in ms. Refused (BUSY) while a zone is watering. */
  setValvePulse(ms: number): Promise<void> {
    return this.client.request('valve.pulse', { ms }, IDEMPOTENT_WRITE);
  }

  factoryReset(): Promise<void> {
    return this.client.request('factory.reset', undefined, NO_RETRY);
  }

  private state(w: WireState): ControllerState {
    return decodeState(w, this.now());
  }
}
