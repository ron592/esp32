// Virtual controller for demo mode and tests. It speaks the local network API
// v2 at the request/response level (one JSON body in, one JSON body out, a
// session token alongside) and mirrors the firmware's behaviour
// (firmware/src), so the whole app stack above the transport runs unchanged
// against it.

import { findConflict } from '../domain/schedule';
import { decodeSchedule } from '../device/ControllerApi';
import {
  AutoStatus,
  KEY_BYTES,
  NONCE_BYTES,
  PROTOCOL_VERSION,
  SensorStatus,
  StopReason,
  VALVE_PULSE_MAX_MS,
  VALVE_PULSE_MIN_MS,
  VALVE_PULSE_STEP_MS,
  ZoneSource,
  type DeviceErrorCode,
} from '../protocol/constants';
import { authMac, hexEqual, randomBytes, toHex } from '../protocol/crypto';
import type {
  HelloResult,
  SessionResult,
  WireAuto,
  WireConfig,
  WireNet,
  WireRequest,
  WireSchedule,
  WireState,
  WireTimeSet,
} from '../protocol/messages';

const DAY_MS = 86400000;
const SCHEDULE_GRACE_MS = 120000;
const SENSOR_SAMPLE_MS = 5000;
const SENSOR_STALE_MS = 60000;
const PAIR_WINDOW_BUTTON_MS = 600000;
const PAIR_WINDOW_BOOT_MS = 300000;
const PAIR_WINDOW_SETUP_MS = 1800000;
const MAX_OWNERS = 4;
const MAX_AUTH_FAILURES = 5;
const LOCKOUT_MS = 60000;
const MAX_LOCKOUT_MS = 900000;
const DEDUPE_SLOTS = 8;
const MAX_NAME_BYTES = 40;
const MIN_VALID_EPOCH_S = 1700000000;
const CHALLENGE_MS = 30000;
const MAX_CHALLENGES = 8;
const MAX_SESSIONS = 6;
export const SESSION_IDLE_MS = 1800000;
export const SESSION_MAX_MS = 43200000;

export interface SimHardware {
  deviceId: string;
  /** Host name without domain, e.g. "irrig-demo01". */
  host: string;
  /** Per-device setup code (printed on the controller's label). */
  setupCode: string;
  model: string;
  fw: string;
  zones: number;
  maxConcurrent: number;
  maxSchedules: number;
  maxRunS: number;
  sensors: { name: string; zone: number }[];
  /**
   * Latching valve driver (an open and a close output per zone) and its
   * default pulse length in ms; undefined = "held" driver, no such setting.
   */
  valvePulseMs?: number;
}

export interface SimNv {
  owners: string[];
  schedules: WireSchedule[];
  autos: WireAuto[];
  zoneNames: string[];
  nextScheduleId: number;
  rev: [number, number, number];
  tz: { off: number; tr: [number, number][] };
  /** Valve pulse length in ms, 0 = continuous (latching driver only). */
  pulseMs?: number;
}

export interface SimStorage {
  load(): SimNv | null;
  save(nv: SimNv): void;
}

export class MemoryStorage implements SimStorage {
  private nv: SimNv | null = null;
  load(): SimNv | null {
    return this.nv ? (JSON.parse(JSON.stringify(this.nv)) as SimNv) : null;
  }
  save(nv: SimNv): void {
    this.nv = JSON.parse(JSON.stringify(nv)) as SimNv;
  }
}

interface Run {
  source: ZoneSource;
  startMs: number;
  endMs: number;
  totalS: number;
}

interface Sensor {
  /** Current raw reading; null = implausible value (unplugged / shorted). */
  input: number | null;
  frozen: boolean;
  value: number;
  lastValidMs: number;
  lastSampleOk: boolean;
}

interface Session {
  createdMs: number;
  lastUsedMs: number;
  /** Answers already sent in this session, by command id. */
  cache: Map<number, string>;
}

interface Lockout {
  failures: number;
  untilMs: number;
  nextLockMs: number;
}

class Reject extends Error {
  constructor(
    readonly code: DeviceErrorCode,
    readonly detail?: string,
  ) {
    super(code);
  }
}

const encoder = new TextEncoder();

function isInt(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

export class SimController {
  /** Valve state as driven by the controller. */
  valves: boolean[] = [];
  /**
   * Latching driver: what was sent to the two outputs of each valve, in order.
   * 'hold' = open output switched on and kept on, 'release' = switched off.
   */
  drive: { zone: number; out: 'open' | 'close' | 'hold' | 'release'; ms: number }[] = [];
  /** Test hooks: swallow the next N answers / ignore the next N requests. */
  dropResponses = 0;
  ignoreRequests = 0;
  /** Demo only: soil moisture drifts and reacts to watering. */
  sensorModel = false;
  /** Requests executed so far, by op (tests check that nothing was replayed). */
  executed: string[] = [];

  private nv!: SimNv;
  private sessions = new Map<string, Session>();
  private challenges = new Map<string, number>();
  private lockouts = new Map<string, Lockout>();
  private claimToken: { code: string; untilMs: number } | null = null;
  private runs: (Run | null)[] = [];
  private lastStop: StopReason[] = [];
  private autoLastEndMs: number[] = [];
  private autoStatus: AutoStatus[] = [];
  private sensors: Sensor[] = [];
  private lastFiredDay = new Map<number, number>();
  private bootMs = 0;
  private timeValid = false;
  private clockEpochMs = 0;
  private clockSetAtMs = 0;
  private pairingUntilMs = 0;
  private lastSampleMs = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    readonly hw: SimHardware,
    private storage: SimStorage = new MemoryStorage(),
    private now: () => number = Date.now,
  ) {
    this.boot();
  }

  // ── power and physical controls ────────────────────────────────────────

  /** Runs the 1 Hz control loop on a timer (demo). Tests call tick() directly. */
  start(): void {
    if (!this.timer) this.timer = setInterval(() => this.tick(), 1000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Power loss / restart: RAM (sessions too) is lost, valves are OFF, the clock is invalid. */
  powerCycle(): void {
    this.dropResponses = 0;
    this.ignoreRequests = 0;
    this.boot();
  }

  pressPairButton(): void {
    this.pairingUntilMs = this.now() + PAIR_WINDOW_BUTTON_MS;
  }

  /**
   * What a successful Wi-Fi setup does: a one-time claim token for the phone
   * that ran the setup, and an open pairing window.
   */
  finishSetup(): string {
    const code = toHex(randomBytes(16));
    this.claimToken = { code, untilMs: this.now() + PAIR_WINDOW_SETUP_MS };
    this.pairingUntilMs = this.now() + PAIR_WINDOW_SETUP_MS;
    return code;
  }

  /** Test hook: all sessions are forgotten (as after a restart), nothing else changes. */
  expireSessions(): void {
    this.sessions.clear();
  }

  /** null = sensor unplugged or reading out of range. */
  setSensor(index: number, value: number | null): void {
    this.sensors[index].input = value;
    this.sample(true);
  }

  /** The sensor stops delivering samples (reading becomes stale). */
  freezeSensor(index: number, frozen: boolean): void {
    this.sensors[index].frozen = frozen;
  }

  get owners(): number {
    return this.nv.owners.length;
  }

  private boot(): void {
    const t = this.now();
    this.nv = this.storage.load() ?? this.defaults();
    this.sessions.clear();
    this.challenges.clear();
    this.lockouts.clear();
    this.claimToken = null;
    this.valves = new Array(this.hw.zones).fill(false);
    this.runs = new Array(this.hw.zones).fill(null);
    this.lastStop = new Array(this.hw.zones).fill(StopReason.None);
    // Automation waits a full interval after a restart before it may water.
    this.autoLastEndMs = new Array(this.hw.zones).fill(t);
    this.autoStatus = new Array(this.hw.zones).fill(AutoStatus.Off);
    this.sensors = this.hw.sensors.map((_, i) => ({
      input: this.sensors[i]?.input ?? 45,
      frozen: false,
      value: 0,
      lastValidMs: t,
      lastSampleOk: false,
    }));
    this.lastFiredDay.clear();
    this.bootMs = t;
    this.timeValid = false;
    this.pairingUntilMs = this.nv.owners.length === 0 ? t + PAIR_WINDOW_BOOT_MS : 0;
    if (this.latching()) {
      // Settings stored before this one existed.
      this.nv.pulseMs ??= this.hw.valvePulseMs;
      // A latching valve keeps its last position; close each one explicitly.
      for (let z = 0; z < this.hw.zones; z++) this.driveValve(z, false);
    }
    this.sample(true);
  }

  private defaults(): SimNv {
    return {
      owners: [],
      schedules: [],
      autos: Array.from({ length: this.hw.zones }, (_, z) => ({
        z,
        en: 0 as const,
        s: Math.max(0, this.hw.sensors.findIndex((s) => s.zone === z)),
        lo: 30,
        hi: 45,
        max: Math.min(900, this.hw.maxRunS),
        gap: 3600,
      })),
      zoneNames: Array.from({ length: this.hw.zones }, () => ''),
      nextScheduleId: 1,
      rev: [0, 0, 0],
      tz: { off: 0, tr: [] },
      ...(this.hw.valvePulseMs === undefined ? {} : { pulseMs: this.hw.valvePulseMs }),
    };
  }

  /** Demo only: pre-load stored settings. */
  seed(patch: Partial<SimNv>): void {
    Object.assign(this.nv, patch);
    this.storage.save(this.nv);
  }

  // ── local network API (POST /api/rpc) ──────────────────────────────────

  /**
   * Handles one request body, as the firmware's /api/rpc handler does.
   * `token` is the bearer token from the Authorization header, `client` the
   * caller's address (rate limiting is per address). Returns the answer
   * body, or null when the request or its answer is lost (test hooks).
   */
  handleRpc(body: string, token: string | null, client = 'phone'): string | null {
    if (this.ignoreRequests > 0) {
      this.ignoreRequests--;
      return null;
    }
    const answer = this.answer(body, token, client);
    if (this.dropResponses > 0) {
      this.dropResponses--;
      return null;
    }
    return answer;
  }

  private answer(body: string, token: string | null, client: string): string {
    let request: WireRequest;
    try {
      if (encoder.encode(body).length > 4096) throw new Error();
      request = JSON.parse(body) as WireRequest;
      if (!isInt(request.id, 1, 0xffffffff) || typeof request.op !== 'string') throw new Error();
    } catch {
      return JSON.stringify({ id: 0, ok: false, e: 'BAD_REQUEST' });
    }
    const reply = (fn: () => unknown): string => {
      try {
        const result = fn();
        return JSON.stringify(result === undefined ? { id: request.id, ok: true } : { id: request.id, ok: true, r: result });
      } catch (err) {
        if (!(err instanceof Reject)) throw err;
        return JSON.stringify({ id: request.id, ok: false, e: err.code, ...(err.detail ? { m: err.detail } : {}) });
      }
    };
    const a = (request.a ?? {}) as Record<string, unknown>;
    switch (request.op) {
      case 'hello':
        return reply(() => this.opHello(a));
      case 'claim':
        return reply(() => this.opClaim(a, client));
      case 'auth':
        return reply(() => this.opAuth(a, client));
    }
    const session = token ? this.findSession(token) : null;
    if (!session) return reply(() => this.reject(token ? 'SESSION_EXPIRED' : 'UNAUTHORIZED'));
    // Duplicate command id within this session: answer from the cache, never execute twice.
    const cached = session.cache.get(request.id);
    if (cached) return cached;
    const out = reply(() => {
      this.executed.push(request.op);
      return this.execute(request.op, a, token!);
    });
    session.cache.set(request.id, out);
    if (session.cache.size > DEDUPE_SLOTS) session.cache.delete(session.cache.keys().next().value as number);
    return out;
  }

  private reject(code: DeviceErrorCode): never {
    throw new Reject(code);
  }

  private findSession(token: string): Session | null {
    const t = this.now();
    const session = this.sessions.get(token);
    if (!session) return null;
    if (t - session.lastUsedMs > SESSION_IDLE_MS || t - session.createdMs > SESSION_MAX_MS) {
      this.sessions.delete(token);
      return null;
    }
    session.lastUsedMs = t;
    return session;
  }

  private newSession(): SessionResult {
    const t = this.now();
    if (this.sessions.size >= MAX_SESSIONS) {
      // Evict the least recently used session.
      let oldest: [string, Session] | null = null;
      for (const entry of this.sessions) if (!oldest || entry[1].lastUsedMs < oldest[1].lastUsedMs) oldest = entry;
      if (oldest) this.sessions.delete(oldest[0]);
    }
    const tok = toHex(randomBytes(16));
    this.sessions.set(tok, { createdMs: t, lastUsedMs: t, cache: new Map() });
    return { tok, ttl: SESSION_IDLE_MS / 1000 };
  }

  private checkLockout(client: string): void {
    const entry = this.lockouts.get(client);
    if (entry && this.now() < entry.untilMs) throw new Reject('LOCKED_OUT', String(Math.ceil((entry.untilMs - this.now()) / 1000)));
  }

  private recordFailure(client: string): void {
    const entry = this.lockouts.get(client) ?? { failures: 0, untilMs: 0, nextLockMs: LOCKOUT_MS };
    entry.failures++;
    if (entry.failures >= MAX_AUTH_FAILURES) {
      // Each further lockout of the same client lasts twice as long, up to 15 minutes.
      entry.failures = 0;
      entry.untilMs = this.now() + entry.nextLockMs;
      entry.nextLockMs = Math.min(entry.nextLockMs * 2, MAX_LOCKOUT_MS);
    }
    this.lockouts.set(client, entry);
  }

  private takeChallenge(nonce: unknown): boolean {
    if (typeof nonce !== 'string') return false;
    const until = this.challenges.get(nonce);
    // One use only, whatever the outcome.
    this.challenges.delete(nonce);
    return until !== undefined && this.now() < until;
  }

  // ── commands ───────────────────────────────────────────────────────────

  private execute(op: string, a: Record<string, unknown>, token: string): unknown {
    switch (op) {
      case 'session.end':
        this.sessions.delete(token);
        return undefined;
      case 'net.get':
        return this.wireNet();
      case 'cfg.get':
        return this.wireConfig();
      case 'state.get':
        return this.stateReply();
      case 'zone.start':
        return this.opZoneStart(a);
      case 'zone.stop': {
        const z = this.zoneArg(a.z);
        this.stopZone(z, StopReason.ManualStop);
        this.autoLastEndMs[z] = this.now();
        return this.stateReply();
      }
      case 'stop.all':
        for (let z = 0; z < this.hw.zones; z++) {
          this.stopZone(z, StopReason.StopAll);
          this.autoLastEndMs[z] = this.now();
        }
        return this.stateReply();
      case 'time.set':
        return this.opTimeSet(a as unknown as WireTimeSet);
      case 'sched.list':
        return { items: this.nv.schedules };
      case 'sched.put':
        return this.opSchedulePut(a.s as WireSchedule);
      case 'sched.del':
        return this.opScheduleDelete(a.id);
      case 'auto.list':
        return { items: this.hw.sensors.length ? this.nv.autos : [] };
      case 'auto.put':
        return this.opAutoPut(a.r as WireAuto);
      case 'zone.name':
        return this.opZoneName(a);
      case 'valve.pulse':
        return this.opValvePulse(a);
      case 'factory.reset':
        // Answer first, then wipe and restart.
        setTimeout(() => this.factoryReset(), 50);
        return undefined;
      default:
        throw new Reject('UNKNOWN_OP', op);
    }
  }

  private opHello(a: Record<string, unknown>): HelloResult {
    if (a.proto !== PROTOCOL_VERSION) throw new Reject('UNSUPPORTED_VERSION', String(PROTOCOL_VERSION));
    const t = this.now();
    for (const [nonce, until] of this.challenges) if (t >= until) this.challenges.delete(nonce);
    if (this.challenges.size >= MAX_CHALLENGES) this.challenges.delete(this.challenges.keys().next().value as string);
    const nonce = toHex(randomBytes(NONCE_BYTES));
    this.challenges.set(nonce, t + CHALLENGE_MS);
    return {
      proto: PROTOCOL_VERSION,
      fw: this.hw.fw,
      model: this.hw.model,
      dev: this.hw.deviceId,
      host: this.hw.host,
      claimed: this.nv.owners.length > 0,
      pairing: t < this.pairingUntilMs,
      nonce,
    };
  }

  private opClaim(a: Record<string, unknown>, client: string): SessionResult {
    this.checkLockout(client);
    const key = a.key;
    if (typeof key !== 'string' || !/^[0-9a-f]+$/.test(key) || key.length !== KEY_BYTES * 2) {
      throw new Reject('INVALID_ARG', 'key');
    }
    if (typeof a.code !== 'string') throw new Reject('INVALID_ARG', 'code');
    if (this.now() >= this.pairingUntilMs) throw new Reject('PAIRING_CLOSED');
    // Proof of physical access: the code on the label, or the token from Wi-Fi setup.
    const code = a.code.replace(/[\s-]/g, '').toLowerCase();
    const token = this.claimToken && this.now() < this.claimToken.untilMs ? this.claimToken.code : null;
    if (!hexEqual(code, this.hw.setupCode) && !(token && hexEqual(code, token))) {
      this.recordFailure(client);
      throw new Reject('AUTH_FAILED');
    }
    if (!this.nv.owners.includes(key)) {
      if (this.nv.owners.length >= MAX_OWNERS) throw new Reject('OWNERS_FULL');
      this.nv.owners.push(key);
      this.storage.save(this.nv);
    }
    if (token && hexEqual(code, token)) this.claimToken = null;
    this.pairingUntilMs = 0;
    return this.newSession();
  }

  private opAuth(a: Record<string, unknown>, client: string): SessionResult {
    this.checkLockout(client);
    const { n, cn, mac } = a;
    if (typeof n !== 'string' || typeof cn !== 'string' || typeof mac !== 'string' || cn.length !== NONCE_BYTES * 2 || mac.length !== 64) {
      throw new Reject('INVALID_ARG');
    }
    // A stale challenge is not a guess: refused, but not counted towards the lockout.
    if (!this.takeChallenge(n)) throw new Reject('BAD_CHALLENGE');
    let match = false;
    for (const key of this.nv.owners) {
      if (hexEqual(authMac(key, n, cn), mac)) match = true;
    }
    if (!match) {
      this.recordFailure(client);
      throw new Reject('AUTH_FAILED');
    }
    this.lockouts.delete(client);
    return this.newSession();
  }

  private zoneArg(z: unknown): number {
    if (!isInt(z, 0, this.hw.zones - 1)) throw new Reject('INVALID_ARG', 'z');
    return z;
  }

  private opZoneStart(a: Record<string, unknown>): WireState {
    const z = this.zoneArg(a.z);
    if (!isInt(a.dur, 1, this.hw.maxRunS)) throw new Reject('INVALID_ARG', 'dur');
    if (this.runs[z]) throw new Reject('ALREADY_ON');
    if (this.activeCount() >= this.hw.maxConcurrent) throw new Reject('BUSY');
    this.startZone(z, ZoneSource.Manual, a.dur);
    return this.stateReply();
  }

  private opTimeSet(a: WireTimeSet): WireState {
    const validTransitions =
      Array.isArray(a.tr) &&
      a.tr.length <= 8 &&
      a.tr.every((t) => Array.isArray(t) && isInt(t[0], MIN_VALID_EPOCH_S, 0xffffffff) && isInt(t[1], -840, 840));
    if (!isInt(a.t, MIN_VALID_EPOCH_S, 0xffffffff) || !isInt(a.off, -840, 840) || !validTransitions) {
      throw new Reject('INVALID_ARG');
    }
    this.clockEpochMs = a.t * 1000;
    this.clockSetAtMs = this.now();
    this.timeValid = true;
    this.nv.tz = { off: a.off, tr: a.tr.filter((t) => t[0] > a.t) };
    this.storage.save(this.nv);
    return this.stateReply();
  }

  private opSchedulePut(s: WireSchedule): { id: number } {
    const nameOk = s && typeof s.n === 'string' && encoder.encode(s.n).length <= MAX_NAME_BYTES;
    if (
      !nameOk ||
      !isInt(s.id, 0, 0xffff) ||
      !isInt(s.en, 0, 1) ||
      !isInt(s.z, 0, this.hw.zones - 1) ||
      !isInt(s.d, 1, 0x7f) ||
      !isInt(s.h, 0, 23) ||
      !isInt(s.m, 0, 59) ||
      !isInt(s.dur, 60, this.hw.maxRunS)
    ) {
      throw new Reject('INVALID_ARG');
    }
    const index = this.nv.schedules.findIndex((x) => x.id === s.id);
    if (s.id !== 0 && index < 0) throw new Reject('NOT_FOUND');
    if (s.id === 0 && this.nv.schedules.length >= this.hw.maxSchedules) throw new Reject('FULL');
    const clash = findConflict(decodeSchedule(s), this.nv.schedules.map(decodeSchedule), this.hw.maxConcurrent);
    if (clash) throw new Reject('CONFLICT', String(clash.id));
    const stored: WireSchedule = { id: s.id || this.nv.nextScheduleId++, en: s.en, z: s.z, d: s.d, h: s.h, m: s.m, dur: s.dur, n: s.n };
    if (index < 0) this.nv.schedules.push(stored);
    else this.nv.schedules[index] = stored;
    // A start time that is "now" must not fire as a side effect of saving.
    if (this.timeValid) {
      const local = this.localMs();
      const day = Math.floor(local / DAY_MS);
      const start = day * DAY_MS + (s.h * 60 + s.m) * 60000;
      if (local >= start && local < start + SCHEDULE_GRACE_MS) this.lastFiredDay.set(stored.id, day);
    }
    this.nv.rev[0]++;
    this.storage.save(this.nv);
    return { id: stored.id };
  }

  private opScheduleDelete(id: unknown): void {
    const index = this.nv.schedules.findIndex((x) => x.id === id);
    // Deleting something already gone is a success, so a repeated command is safe.
    if (index < 0) return;
    this.nv.schedules.splice(index, 1);
    this.lastFiredDay.delete(id as number);
    this.nv.rev[0]++;
    this.storage.save(this.nv);
  }

  private opAutoPut(r: WireAuto): void {
    if (!this.hw.sensors.length) throw new Reject('UNSUPPORTED');
    if (
      !r ||
      !isInt(r.z, 0, this.hw.zones - 1) ||
      !isInt(r.en, 0, 1) ||
      !isInt(r.s, 0, this.hw.sensors.length - 1) ||
      !isInt(r.lo, 0, 95) ||
      !isInt(r.hi, 5, 100) ||
      r.hi - r.lo < 5 ||
      !isInt(r.max, 60, this.hw.maxRunS) ||
      !isInt(r.gap, 300, 7 * 86400)
    ) {
      throw new Reject('INVALID_ARG');
    }
    this.nv.autos[r.z] = { z: r.z, en: r.en, s: r.s, lo: r.lo, hi: r.hi, max: r.max, gap: r.gap };
    this.nv.rev[1]++;
    this.storage.save(this.nv);
    this.runAutomation();
  }

  private opZoneName(a: Record<string, unknown>): void {
    const z = this.zoneArg(a.z);
    if (typeof a.n !== 'string' || encoder.encode(a.n).length > MAX_NAME_BYTES) throw new Reject('INVALID_ARG', 'n');
    this.nv.zoneNames[z] = a.n;
    this.nv.rev[2]++;
    this.storage.save(this.nv);
  }

  private opValvePulse(a: Record<string, unknown>): void {
    if (!this.latching()) throw new Reject('UNSUPPORTED');
    const ms = a.ms;
    const valid = ms === 0 || (isInt(ms, VALVE_PULSE_MIN_MS, VALVE_PULSE_MAX_MS) && ms % VALVE_PULSE_STEP_MS === 0);
    if (!valid) throw new Reject('INVALID_ARG', 'ms');
    // An open valve is closed the way it was opened.
    if (this.activeCount() > 0) throw new Reject('BUSY');
    if (this.nv.pulseMs === ms) return;
    this.nv.pulseMs = ms as number;
    this.nv.rev[2]++;
    this.storage.save(this.nv);
  }

  /** The app's factory reset: owners, schedules and settings. Wi-Fi settings stay (physical reset only). */
  private factoryReset(): void {
    this.nv = this.defaults();
    this.storage.save(this.nv);
    this.powerCycle();
  }

  // ── valves ─────────────────────────────────────────────────────────────

  private latching(): boolean {
    return this.hw.valvePulseMs !== undefined;
  }

  /** The latching driver's two outputs per valve (firmware: Controller::writeValve). */
  private driveValve(z: number, open: boolean): void {
    if (!this.latching()) return;
    const ms = this.nv.pulseMs ?? 0;
    const last = this.drive.filter((d) => d.zone === z).pop();
    if (last?.out === 'hold') this.drive.push({ zone: z, out: 'release', ms: 0 });
    if (open && ms === 0) {
      // Continuous: the open output stays active until the zone is stopped.
      this.drive.push({ zone: z, out: 'hold', ms: 0 });
      return;
    }
    // Closing after a continuous run has no chosen length: use the longest.
    this.drive.push({ zone: z, out: open ? 'open' : 'close', ms: ms || VALVE_PULSE_MAX_MS });
  }

  private activeCount(): number {
    return this.runs.filter(Boolean).length;
  }

  private startZone(z: number, source: ZoneSource, durationS: number): void {
    const limited = Math.min(durationS, this.hw.maxRunS);
    const t = this.now();
    this.runs[z] = { source, startMs: t, endMs: t + limited * 1000, totalS: limited };
    this.valves[z] = true;
    this.driveValve(z, true);
  }

  private stopZone(z: number, reason: StopReason): void {
    const run = this.runs[z];
    this.valves[z] = false;
    if (!run) return;
    this.driveValve(z, false);
    if (run.source === ZoneSource.Auto) this.autoLastEndMs[z] = this.now();
    this.runs[z] = null;
    this.lastStop[z] = reason;
  }

  // ── control loop ───────────────────────────────────────────────────────

  tick(): void {
    const t = this.now();
    this.sample(false);
    for (let z = 0; z < this.hw.zones; z++) {
      const run = this.runs[z];
      if (run && t >= run.endMs) {
        this.stopZone(z, run.source === ZoneSource.Auto ? StopReason.AutoMaxDuration : StopReason.TimerDone);
      }
    }
    this.applyTransitions();
    this.runAutomation();
    this.runSchedules();
  }

  private sample(force: boolean): void {
    const t = this.now();
    if (!force && t - this.lastSampleMs < SENSOR_SAMPLE_MS) return;
    const elapsedS = (t - this.lastSampleMs) / 1000;
    this.lastSampleMs = t;
    this.sensors.forEach((sensor, i) => {
      if (this.sensorModel && sensor.input !== null && !force) {
        const zone = this.hw.sensors[i].zone;
        const wet = zone >= 0 && this.valves[zone];
        sensor.input = Math.max(5, Math.min(95, sensor.input + (wet ? 0.6 : -0.01) * elapsedS));
      }
      if (sensor.frozen) return;
      sensor.lastSampleOk = sensor.input !== null;
      if (sensor.input !== null) {
        sensor.value = sensor.input;
        sensor.lastValidMs = t;
      }
    });
  }

  private sensorStatus(i: number): SensorStatus {
    const sensor = this.sensors[i];
    if (!sensor.frozen && !sensor.lastSampleOk) return SensorStatus.Invalid;
    if (this.now() - sensor.lastValidMs > SENSOR_STALE_MS) return SensorStatus.Stale;
    return SensorStatus.Ok;
  }

  private runAutomation(): void {
    const t = this.now();
    for (let z = 0; z < this.hw.zones; z++) {
      const rule = this.nv.autos[z];
      const run = this.runs[z];
      const mine = run?.source === ZoneSource.Auto;
      if (!rule?.en || !this.hw.sensors.length) {
        if (mine) this.stopZone(z, StopReason.ManualStop);
        this.autoStatus[z] = AutoStatus.Off;
        continue;
      }
      if (this.sensorStatus(rule.s) !== SensorStatus.Ok) {
        // Never water on a reading that cannot be trusted.
        if (mine) this.stopZone(z, StopReason.SensorFault);
        this.autoStatus[z] = AutoStatus.SensorFault;
        continue;
      }
      const moisture = this.sensors[rule.s].value;
      if (mine) {
        if (moisture >= rule.hi) {
          this.stopZone(z, StopReason.AutoThreshold);
          this.autoStatus[z] = AutoStatus.Cooldown;
        } else {
          this.autoStatus[z] = AutoStatus.Watering;
        }
        continue;
      }
      if (run) {
        this.autoStatus[z] = AutoStatus.Monitoring;
        continue;
      }
      if (t - this.autoLastEndMs[z] < rule.gap * 1000) {
        this.autoStatus[z] = AutoStatus.Cooldown;
        continue;
      }
      if (moisture <= rule.lo && this.activeCount() < this.hw.maxConcurrent) {
        this.startZone(z, ZoneSource.Auto, rule.max);
        this.autoStatus[z] = AutoStatus.Watering;
      } else {
        this.autoStatus[z] = AutoStatus.Monitoring;
      }
    }
  }

  private runSchedules(): void {
    // Without a trustworthy clock, scheduled watering is suspended.
    if (!this.timeValid) return;
    const local = this.localMs();
    const day = Math.floor(local / DAY_MS);
    const weekday = (day + 4) % 7; // 1970-01-01 was a Thursday
    for (const s of this.nv.schedules) {
      if (!s.en || !(s.d & (1 << weekday))) continue;
      const start = day * DAY_MS + (s.h * 60 + s.m) * 60000;
      if (local < start || local >= start + SCHEDULE_GRACE_MS) continue;
      if (this.lastFiredDay.get(s.id) === day) continue;
      this.lastFiredDay.set(s.id, day);
      // A busy zone or exhausted concurrency skips this run; it is not queued.
      if (this.runs[s.z] || this.activeCount() >= this.hw.maxConcurrent) continue;
      this.startZone(s.z, ZoneSource.Schedule, s.dur);
    }
  }

  // ── clock ──────────────────────────────────────────────────────────────

  private epochMs(): number {
    return this.clockEpochMs + (this.now() - this.clockSetAtMs);
  }

  private localMs(): number {
    return this.epochMs() + this.nv.tz.off * 60000;
  }

  private applyTransitions(): void {
    if (!this.timeValid) return;
    const tz = this.nv.tz;
    let changed = false;
    while (tz.tr.length && this.epochMs() >= tz.tr[0][0] * 1000) {
      tz.off = tz.tr[0][1];
      tz.tr.shift();
      changed = true;
    }
    if (changed) this.storage.save(this.nv);
  }

  private nextScheduled(): [number, number] | null {
    if (!this.timeValid) return null;
    const local = this.localMs();
    const day = Math.floor(local / DAY_MS);
    let best: [number, number] | null = null;
    for (const s of this.nv.schedules) {
      if (!s.en) continue;
      for (let i = 0; i <= 7; i++) {
        if (!(s.d & (1 << ((day + i + 4) % 7)))) continue;
        const start = (day + i) * DAY_MS + (s.h * 60 + s.m) * 60000;
        if (start <= local) continue;
        const tz = this.nv.tz;
        let utc = start - tz.off * 60000;
        if (tz.tr.length && utc >= tz.tr[0][0] * 1000) utc = start - tz.tr[0][1] * 60000;
        const utcS = Math.floor(utc / 1000);
        if (!best || utcS < best[1]) best = [s.id, utcS];
        break;
      }
    }
    return best;
  }

  // ── state ──────────────────────────────────────────────────────────────

  private wireConfig(): WireConfig {
    return {
      zones: this.nv.zoneNames.map((n) => ({ n })),
      sensors: this.hw.sensors.map((s) => ({ k: 'soil', u: '%', n: s.name, z: s.zone })),
      caps: {
        mc: this.hw.maxConcurrent,
        ms: this.hw.maxSchedules,
        mr: this.hw.maxRunS,
        auto: this.hw.sensors.length > 0,
      },
      ...(this.latching() ? { pulse: this.nv.pulseMs ?? 0 } : {}),
    };
  }

  wireState(): WireState {
    const t = this.now();
    return {
      t: this.timeValid ? Math.floor(this.epochMs() / 1000) : 0,
      tv: this.timeValid ? 1 : 0,
      off: this.nv.tz.off,
      up: Math.floor((t - this.bootMs) / 1000),
      z: this.runs.map((run, z) => [
        run ? 1 : 0,
        run ? Math.max(0, Math.ceil((run.endMs - t) / 1000)) : 0,
        run ? run.source : ZoneSource.None,
        run ? run.totalS : 0,
        this.lastStop[z],
      ]),
      s: this.sensors.map((sensor, i) => [
        this.sensorStatus(i),
        Math.round(sensor.value * 10),
        Math.floor((t - sensor.lastValidMs) / 1000),
      ]),
      a: [...this.autoStatus],
      nx: this.nextScheduled(),
      f: this.timeValid ? [] : ['TIME'],
      rev: [...this.nv.rev],
    };
  }

  private stateReply(): WireState {
    return this.wireState();
  }

  private wireNet(): WireNet {
    return {
      ssid: 'HomeNet',
      rssi: -58,
      ip: '192.168.1.57',
      host: this.hw.host,
      ca: 'demo',
      exp: Math.floor(this.now() / 1000) + 300 * 86400,
      ts: this.timeValid ? 1 : 0,
    };
  }
}
