// Application state and device orchestration. No React, no network APIs:
// everything device-related goes through DeviceConnector / ControllerApi.

import { ControllerApi } from '../device/ControllerApi';
import { ControllerClient, ControllerError } from '../device/ControllerClient';
import { buildTimeSync } from '../domain/time';
import type { AutoRule, ControllerConfig, ControllerState, Schedule } from '../domain/types';
import { KEY_BYTES, NONCE_BYTES, PROTOCOL_VERSION, type ErrorCode } from '../protocol/constants';
import { authMac, randomBytes, toHex } from '../protocol/crypto';
import type { HelloResult, WireNet } from '../protocol/messages';
import type { DeviceConnector } from '../transport/Transport';

export type ConnStatus = 'idle' | 'connecting' | 'handshake' | 'needs-claim' | 'connected' | 'reconnecting';

export type ConnErrorCode =
  | 'UNSUPPORTED_BROWSER'
  | 'CONNECT_FAILED'
  | 'UNSUPPORTED_VERSION'
  | 'WRONG_DEVICE'
  | 'LOCKED_OUT'
  | 'LINK_LOST';

export class ConnectError extends Error {
  constructor(readonly code: ConnErrorCode | 'CANCELLED') {
    super(code);
    this.name = 'ConnectError';
  }
}

/** Everything read from a controller; kept as a snapshot for offline display. */
export interface DeviceData {
  config: ControllerConfig;
  state: ControllerState;
  schedules: Schedule[];
  autos: AutoRule[];
}

export interface SavedDevice {
  deviceId: string;
  name: string;
  location: string;
  /** Address the controller was reached at, e.g. "irrig-a1b2c3.local". */
  address: string;
  /** Owner key for this controller; empty when it must be paired again. */
  keyHex: string;
  demo: boolean;
  model: string;
  firmware: string;
  /** Last data received from the controller (may be old). */
  snapshot: DeviceData | null;
}

export interface ZoneCommandError {
  kind: 'start' | 'stop';
  code: ErrorCode;
  /** The controller may or may not have executed the command. */
  outcomeUnknown: boolean;
}

export interface AppState {
  saved: SavedDevice[];
  conn: {
    status: ConnStatus;
    /** Controller this connection belongs to (known after the handshake). */
    deviceId: string | null;
    demo: boolean;
    error: ConnErrorCode | null;
    /** While waiting for ownership: is the controller's pairing window open? */
    pairingOpen: boolean;
    /** The saved key was rejected — the controller was reset or the phone removed. */
    keyRejected: boolean;
    /** One-time claim token handed over by Wi-Fi setup (from the page address). */
    claimCode: string | null;
  };
  /** Fresh data of the connected controller. */
  live: DeviceData | null;
  /** Network details of the connected controller (Settings). */
  net: WireNet | null;
  pendingZones: Record<number, 'start' | 'stop'>;
  stopAllPending: boolean;
  zoneErrors: Record<number, ZoneCommandError>;
  clockSyncedAt: number | null;
}

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface Session {
  connector: DeviceConnector;
  client: ControllerClient;
  api: ControllerApi;
  hello: HelloResult | null;
  demo: boolean;
  generation: number;
  pollTimer: ReturnType<typeof setTimeout> | null;
  pollFailures: number;
  reauthing: Promise<void> | null;
}

const STORAGE_KEY = 'irrigation.devices.v2';
/** Live status: the app asks the controller for its state this often while visible. */
export const POLL_MS = 2000;
const POLL_TIMEOUT_MS = 4000;
const POLL_RETRY_MS = 1000;
/** Missed polls in a row before the controller counts as unreachable. */
const POLL_FAILURES_LOST = 2;
/** Back-off between reconnect attempts. With each attempt's own timeout the app keeps trying for about 4–5 minutes, then shows "not connected" with a Connect button. */
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000, 30000, 30000, 30000, 30000];

function omit<T>(record: Record<number, T>, key: number): Record<number, T> {
  const copy = { ...record };
  delete copy[key];
  return copy;
}

export class AppStore {
  private state: AppState;
  private listeners = new Set<() => void>();
  private session: Session | null = null;
  /** Bumped whenever the current connection attempt is superseded. */
  private generation = 0;
  private reconnecting = false;
  private visible = true;

  constructor(
    private connectors: { wifi: DeviceConnector; demo: DeviceConnector },
    private storage: KeyValueStore | null,
    private now: () => number = Date.now,
  ) {
    this.state = {
      saved: this.loadSaved(),
      conn: { status: 'idle', deviceId: null, demo: false, error: null, pairingOpen: false, keyRejected: false, claimCode: null },
      live: null,
      net: null,
      pendingZones: {},
      stopAllPending: false,
      zoneErrors: {},
      clockSyncedAt: null,
    };
  }

  // ── subscription ───────────────────────────────────────────────────────

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): AppState => this.state;

  private set(patch: Partial<AppState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private setConn(patch: Partial<AppState['conn']>): void {
    this.set({ conn: { ...this.state.conn, ...patch } });
  }

  // ── saved devices ──────────────────────────────────────────────────────

  private loadSaved(): SavedDevice[] {
    try {
      const raw = this.storage?.getItem(STORAGE_KEY);
      return raw ? (JSON.parse(raw) as SavedDevice[]) : [];
    } catch {
      return [];
    }
  }

  private setSaved(saved: SavedDevice[]): void {
    this.set({ saved });
    try {
      this.storage?.setItem(STORAGE_KEY, JSON.stringify(saved));
    } catch {
      // Storage full or blocked: the list still works for this session.
    }
  }

  private patchSaved(deviceId: string, patch: Partial<SavedDevice>): void {
    this.setSaved(this.state.saved.map((d) => (d.deviceId === deviceId ? { ...d, ...patch } : d)));
  }

  savedDevice(deviceId: string | null): SavedDevice | undefined {
    return this.state.saved.find((d) => d.deviceId === deviceId);
  }

  renameDevice(deviceId: string, name: string, location: string): void {
    this.patchSaved(deviceId, { name, location });
  }

  /** Removes the controller from this phone only. The controller keeps its settings. */
  forgetDevice(deviceId: string): void {
    if (this.state.conn.deviceId === deviceId) this.disconnect();
    this.setSaved(this.state.saved.filter((d) => d.deviceId !== deviceId));
  }

  // ── page lifecycle ─────────────────────────────────────────────────────

  /** Wi-Fi setup handed over a one-time claim token through the page address. */
  setClaimCode(code: string | null): void {
    this.setConn({ claimCode: code });
  }

  /**
   * The page went to the background (or came back). Polling pauses while
   * hidden; on return the controller's state is read at once.
   */
  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    const session = this.session;
    if (visible && session && this.state.conn.status === 'connected') this.schedulePoll(session, 0);
  }

  // ── connecting ─────────────────────────────────────────────────────────

  isSupported(kind: 'wifi' | 'demo'): boolean {
    return this.connectors[kind].isSupported();
  }

  /** The controller that served this page, as shown to the user. */
  address(kind: 'wifi' | 'demo'): string {
    return this.connectors[kind].address();
  }

  /** Add-device flow: talks to the controller, then checks ownership. */
  async pair(kind: 'wifi' | 'demo'): Promise<void> {
    await this.open(this.connector(kind), null, kind === 'demo', 'connecting');
  }

  /** Connects to a saved controller. */
  async connectSaved(deviceId: string): Promise<void> {
    const saved = this.savedDevice(deviceId);
    if (!saved) return;
    await this.open(this.connector(saved.demo ? 'demo' : 'wifi'), deviceId, saved.demo, 'connecting');
  }

  /** At start-up: connect to the controller that served this page if it is already set up here. */
  async autoConnect(): Promise<void> {
    if (!this.connectors.wifi.isSupported()) return;
    const saved = this.state.saved.find((d) => !d.demo && d.keyHex);
    if (!saved || this.state.conn.status !== 'idle') return;
    await this.connectSaved(saved.deviceId).catch(() => undefined);
  }

  private connector(kind: 'wifi' | 'demo'): DeviceConnector {
    const connector = this.connectors[kind];
    if (!connector.isSupported()) {
      this.setConn({ error: 'UNSUPPORTED_BROWSER' });
      throw new ConnectError('UNSUPPORTED_BROWSER');
    }
    return connector;
  }

  /** Ends the connection on purpose. Does not change anything on the controller. */
  disconnect(): void {
    this.generation++;
    const session = this.session;
    this.session = null;
    if (session) this.closeSession(session, true);
    this.failPendingCommands();
    this.set({ live: null, net: null });
    this.setConn({ status: 'idle', error: null, pairingOpen: false, keyRejected: false });
  }

  private closeSession(session: Session, endOnController: boolean): void {
    if (session.pollTimer) clearTimeout(session.pollTimer);
    session.pollTimer = null;
    if (endOnController && session.client.token) void session.api.endSession().catch(() => undefined);
    session.client.close();
  }

  private async open(connector: DeviceConnector, expectDeviceId: string | null, demo: boolean, phase: 'connecting' | 'reconnecting'): Promise<void> {
    const generation = ++this.generation;
    if (this.session) this.closeSession(this.session, false);
    this.session = null;
    this.set({ live: phase === 'reconnecting' ? this.state.live : null });
    this.setConn({ status: phase, deviceId: expectDeviceId, demo, error: null, pairingOpen: false, keyRejected: false });

    const fail = (code: ConnErrorCode): never => {
      if (generation === this.generation) {
        this.generation++;
        if (this.session) this.closeSession(this.session, false);
        this.session = null;
        // While reconnecting, a failed attempt is retried by reconnect(),
        // which also decides when to give up.
        if (!(phase === 'reconnecting' && code === 'CONNECT_FAILED')) {
          this.set({ live: null, net: null });
          this.setConn({ status: 'idle', error: code });
        }
      }
      throw new ConnectError(code);
    };

    const client = new ControllerClient(connector.transport());
    const session: Session = {
      connector,
      client,
      api: new ControllerApi(client, this.now),
      hello: null,
      demo,
      generation,
      pollTimer: null,
      pollFailures: 0,
      reauthing: null,
    };
    this.session = session;

    if (phase === 'connecting') this.setConn({ status: 'handshake' });
    let hello: HelloResult;
    try {
      hello = await session.api.hello();
    } catch (err) {
      if (generation !== this.generation) throw new ConnectError('CANCELLED');
      return fail(err instanceof ControllerError && err.code === 'UNSUPPORTED_VERSION' ? 'UNSUPPORTED_VERSION' : 'CONNECT_FAILED');
    }
    if (generation !== this.generation) throw new ConnectError('CANCELLED');
    if (hello.proto !== PROTOCOL_VERSION) return fail('UNSUPPORTED_VERSION');
    if (expectDeviceId && hello.dev !== expectDeviceId) return fail('WRONG_DEVICE');
    session.hello = hello;
    this.setConn({ deviceId: hello.dev, pairingOpen: hello.pairing });

    const saved = this.savedDevice(hello.dev);
    if (!saved?.keyHex) {
      this.setConn({ status: 'needs-claim' });
      return;
    }
    try {
      await this.authenticate(session, saved.keyHex, hello);
    } catch (err) {
      if (generation !== this.generation) throw new ConnectError('CANCELLED');
      if (err instanceof ControllerError && err.code === 'AUTH_FAILED') {
        // The controller no longer knows this phone; it has to be paired again.
        this.setConn({ status: 'needs-claim', keyRejected: true });
        return;
      }
      return fail(err instanceof ControllerError && err.code === 'LOCKED_OUT' ? 'LOCKED_OUT' : 'CONNECT_FAILED');
    }
    try {
      await this.loadAll(session);
    } catch {
      if (generation !== this.generation) throw new ConnectError('CANCELLED');
      return fail('CONNECT_FAILED');
    }
  }

  /** Challenge–response with the owner key; the controller answers with a session token. */
  private async authenticate(session: Session, keyHex: string, hello?: HelloResult): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const challenge = hello && attempt === 0 ? hello : await session.api.hello();
      session.hello = challenge;
      const clientNonce = toHex(randomBytes(NONCE_BYTES));
      try {
        await session.api.auth(challenge.nonce, clientNonce, authMac(keyHex, challenge.nonce, clientNonce));
        return;
      } catch (err) {
        // The challenge expired or was pushed out (many requests at once): ask for a new one.
        if (!(err instanceof ControllerError && err.code === 'BAD_CHALLENGE') || attempt >= 2) throw err;
      }
    }
  }

  /** Re-reads the pairing-window flag while waiting for ownership. */
  async refreshPairing(): Promise<boolean> {
    const session = this.session;
    if (!session || this.state.conn.status !== 'needs-claim') return false;
    const hello = await session.api.hello();
    session.hello = hello;
    this.setConn({ pairingOpen: hello.pairing });
    return hello.pairing;
  }

  /**
   * Registers this phone as an owner of the connected controller. Needs the
   * pairing window to be open (button press, first power-up, or just after
   * Wi-Fi setup) and proof of physical access: the claim token from Wi-Fi
   * setup or the setup code printed on the controller.
   */
  async claim(label: string, code: string): Promise<void> {
    const session = this.session;
    const hello = session?.hello;
    if (!session || !hello || this.state.conn.status !== 'needs-claim') {
      throw new ControllerError('NOT_CONNECTED', false);
    }
    const keyHex = toHex(randomBytes(KEY_BYTES));
    await session.api.claim(keyHex, label, code);
    const existing = this.savedDevice(hello.dev);
    const record: SavedDevice = {
      deviceId: hello.dev,
      name: existing?.name ?? '',
      location: existing?.location ?? '',
      address: session.connector.address() || existing?.address || '',
      keyHex,
      demo: session.demo,
      model: hello.model,
      firmware: hello.fw,
      snapshot: existing?.snapshot ?? null,
    };
    this.setSaved(existing ? this.state.saved.map((d) => (d.deviceId === hello.dev ? record : d)) : [...this.state.saved, record]);
    this.setConn({ keyRejected: false, claimCode: null });
    try {
      await this.loadAll(session);
    } catch (err) {
      // The key is stored; connecting again from the saved list will work.
      this.disconnect();
      this.setConn({ error: 'CONNECT_FAILED' });
      throw err;
    }
  }

  /** After authentication: sync the clock and read the controller's real state. */
  private async loadAll(session: Session): Promise<void> {
    const hello = session.hello!;
    const config = await session.api.getConfig();
    // The phone clock is a time reference (next to network time when the
    // router has internet); every session refreshes the controller clock and
    // its upcoming daylight-saving changes.
    const state = await session.api.setTime(buildTimeSync(this.now()));
    const schedules = await session.api.listSchedules();
    const autos = config.automation ? await session.api.listAuto() : [];
    const net = await session.api.getNet().catch(() => null);
    if (this.session !== session) return;
    this.patchSaved(hello.dev, { model: hello.model, firmware: hello.fw });
    this.set({ clockSyncedAt: this.now(), pendingZones: {}, stopAllPending: false, net });
    this.setLive({ config, state, schedules, autos });
    this.markOutcomesKnown();
    this.setConn({ status: 'connected', error: null });
    session.pollFailures = 0;
    this.schedulePoll(session, POLL_MS);
  }

  private setLive(live: DeviceData): void {
    this.set({ live });
    const deviceId = this.state.conn.deviceId;
    if (deviceId) this.patchSaved(deviceId, { snapshot: live });
  }

  private patchLive(patch: Partial<DeviceData>): void {
    if (this.state.live) this.setLive({ ...this.state.live, ...patch });
  }

  private applyState(state: ControllerState): void {
    const live = this.state.live;
    if (!live) return;
    const before = live.state.rev;
    this.patchLive({ state });
    // Another phone (or this one) changed stored settings: read them again.
    if (state.rev.schedules !== before.schedules) void this.reloadSchedules().catch(() => undefined);
    if (state.rev.automation !== before.automation) void this.reloadAutos().catch(() => undefined);
    if (state.rev.config !== before.config) void this.reloadConfig().catch(() => undefined);
  }

  // ── live status (polling) ──────────────────────────────────────────────

  private schedulePoll(session: Session, delayMs: number): void {
    if (session.pollTimer) clearTimeout(session.pollTimer);
    session.pollTimer = setTimeout(() => {
      session.pollTimer = null;
      void this.poll(session);
    }, delayMs);
  }

  private async poll(session: Session): Promise<void> {
    if (this.session !== session || this.state.conn.status !== 'connected') return;
    if (!this.visible) return; // resumed by setVisible(true)
    try {
      const state = await session.api.getState({ retries: 0, timeoutMs: POLL_TIMEOUT_MS });
      if (this.session !== session) return;
      session.pollFailures = 0;
      this.applyState(state);
      this.schedulePoll(session, POLL_MS);
    } catch (err) {
      if (this.session !== session) return;
      const code = err instanceof ControllerError ? err.code : 'PROTOCOL';
      if (code === 'SESSION_EXPIRED' || code === 'UNAUTHORIZED') {
        // Restarted controller, or the session timed out: authenticate again
        // and re-read everything. Nothing that was sent before is repeated.
        await this.reauthenticate(session).catch(() => undefined);
        return;
      }
      session.pollFailures++;
      if (session.pollFailures >= POLL_FAILURES_LOST) {
        this.handleLinkLost(session);
        return;
      }
      this.schedulePoll(session, POLL_RETRY_MS);
    }
  }

  private reauthenticate(session: Session): Promise<void> {
    if (session.reauthing) return session.reauthing;
    const run = async (): Promise<void> => {
      const deviceId = this.state.conn.deviceId;
      const saved = this.savedDevice(deviceId);
      if (!saved?.keyHex) {
        this.handleLinkLost(session);
        return;
      }
      try {
        await this.authenticate(session, saved.keyHex);
        if (this.session !== session) return;
        await this.loadAll(session);
      } catch (err) {
        if (this.session !== session) return;
        if (err instanceof ControllerError && err.code === 'AUTH_FAILED') {
          this.generation++;
          this.closeSession(session, false);
          this.session = null;
          this.set({ live: null, net: null });
          this.setConn({ status: 'idle', error: null, keyRejected: true });
          this.patchSaved(saved.deviceId, { keyHex: '' });
          return;
        }
        this.handleLinkLost(session);
      }
    };
    session.reauthing = run().finally(() => {
      session.reauthing = null;
    });
    return session.reauthing;
  }

  private handleLinkLost(session: Session): void {
    if (this.session !== session || this.reconnecting) return;
    this.failPendingCommands();
    this.closeSession(session, false);
    void this.reconnect(session, this.state.conn.deviceId);
  }

  /**
   * The controller stopped answering: keep trying for a while and, once it
   * answers, authenticate and read its actual state. Commands that were in
   * flight are never sent again.
   */
  private async reconnect(session: Session, deviceId: string | null): Promise<void> {
    this.reconnecting = true;
    try {
      for (const delay of RECONNECT_DELAYS_MS) {
        const generation = ++this.generation;
        this.setConn({ status: 'reconnecting', error: null });
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (generation !== this.generation) return;
        try {
          await this.open(session.connector, deviceId, session.demo, 'reconnecting');
          return;
        } catch (err) {
          // Anything but a plain connection failure already set the final state.
          if (!(err instanceof ConnectError) || err.code !== 'CONNECT_FAILED') return;
          if (this.state.conn.status !== 'reconnecting') return;
        }
      }
      this.generation++;
      this.session = null;
      this.set({ live: null, net: null });
      this.setConn({ status: 'idle', error: 'LINK_LOST' });
    } finally {
      this.reconnecting = false;
    }
  }

  // ── commands ───────────────────────────────────────────────────────────

  private api(): ControllerApi {
    if (this.state.conn.status !== 'connected' || !this.session) throw new ControllerError('NOT_CONNECTED', false);
    return this.session.api;
  }

  /** A command was refused because the session ended: renew it in the background (the command is not repeated). */
  private afterCommandError(err: unknown): void {
    const session = this.session;
    if (!session || !(err instanceof ControllerError)) return;
    if (err.code === 'SESSION_EXPIRED' || err.code === 'UNAUTHORIZED') void this.reauthenticate(session).catch(() => undefined);
  }

  private failPendingCommands(): void {
    if (Object.keys(this.state.pendingZones).length || this.state.stopAllPending) {
      this.set({ pendingZones: {}, stopAllPending: false });
    }
  }

  private async zoneCommand(zone: number, kind: 'start' | 'stop', run: (api: ControllerApi) => Promise<ControllerState>): Promise<void> {
    const api = this.api();
    if (this.state.pendingZones[zone]) return;
    this.set({ pendingZones: { ...this.state.pendingZones, [zone]: kind }, zoneErrors: omit(this.state.zoneErrors, zone) });
    try {
      // Success is shown only from the controller's own answer.
      this.applyState(await run(api));
    } catch (err) {
      const error = err instanceof ControllerError ? err : new ControllerError('PROTOCOL', true);
      this.set({ zoneErrors: { ...this.state.zoneErrors, [zone]: { kind, code: error.code, outcomeUnknown: error.outcomeUnknown } } });
      if (error.outcomeUnknown) void this.rereadAfterUnknown();
      this.afterCommandError(error);
      throw error;
    } finally {
      this.set({ pendingZones: omit(this.state.pendingZones, zone) });
    }
  }

  startZone(zone: number, durationS: number): Promise<void> {
    return this.zoneCommand(zone, 'start', (api) => api.startZone(zone, durationS));
  }

  stopZone(zone: number): Promise<void> {
    return this.zoneCommand(zone, 'stop', (api) => api.stopZone(zone));
  }

  async stopAll(): Promise<void> {
    const api = this.api();
    if (this.state.stopAllPending) return;
    this.set({ stopAllPending: true });
    try {
      this.applyState(await api.stopAll());
      this.set({ zoneErrors: {} });
    } catch (err) {
      if (err instanceof ControllerError && err.outcomeUnknown) void this.rereadAfterUnknown();
      this.afterCommandError(err);
      throw err;
    } finally {
      this.set({ stopAllPending: false });
    }
  }

  /** Reads the controller's actual state and dismisses command-error notices. */
  async refreshState(): Promise<void> {
    this.applyState(await this.api().getState());
    this.set({ zoneErrors: {} });
  }

  /**
   * A command got no answer: read what the controller is really doing. The
   * failed command stays flagged (it is never re-sent automatically), but the
   * state shown next to it is now the controller's own.
   */
  private async rereadAfterUnknown(): Promise<void> {
    try {
      this.applyState(await this.api().getState());
      this.markOutcomesKnown();
    } catch {
      // Still unknown; polling and the reconnect path take over from here.
    }
  }

  private markOutcomesKnown(): void {
    const entries = Object.entries(this.state.zoneErrors);
    if (!entries.some(([, e]) => e.outcomeUnknown)) return;
    this.set({ zoneErrors: Object.fromEntries(entries.map(([zone, e]) => [zone, { ...e, outcomeUnknown: false }])) });
  }

  dismissZoneError(zone: number): void {
    this.set({ zoneErrors: omit(this.state.zoneErrors, zone) });
  }

  async syncClock(): Promise<void> {
    this.applyState(await this.withSession((api) => api.setTime(buildTimeSync(this.now()))));
    this.set({ clockSyncedAt: this.now() });
  }

  async saveSchedule(schedule: Schedule): Promise<void> {
    await this.withSession((api) => api.putSchedule(schedule));
    await this.reloadSchedules();
  }

  async deleteSchedule(id: number): Promise<void> {
    await this.withSession((api) => api.deleteSchedule(id));
    await this.reloadSchedules();
  }

  async saveAuto(rule: AutoRule): Promise<void> {
    await this.withSession((api) => api.putAuto(rule));
    await this.reloadAutos();
  }

  async renameZone(zone: number, name: string): Promise<void> {
    await this.withSession((api) => api.renameZone(zone, name));
    await this.reloadConfig();
  }

  async setValvePulse(ms: number): Promise<void> {
    await this.withSession((api) => api.setValvePulse(ms));
    await this.reloadConfig();
  }

  /** Wipes owners, schedules and settings on the controller, which then restarts. Wi-Fi settings stay. */
  async factoryReset(): Promise<void> {
    const deviceId = this.state.conn.deviceId;
    await this.withSession((api) => api.factoryReset());
    if (deviceId) this.patchSaved(deviceId, { keyHex: '', snapshot: null });
    this.disconnect();
  }

  private async withSession<T>(run: (api: ControllerApi) => Promise<T>): Promise<T> {
    try {
      return await run(this.api());
    } catch (err) {
      this.afterCommandError(err);
      throw err;
    }
  }

  private async reloadSchedules(): Promise<void> {
    const schedules = await this.api().listSchedules();
    const state = await this.api().getState();
    this.patchLive({ schedules, state });
  }

  private async reloadAutos(): Promise<void> {
    const autos = await this.api().listAuto();
    const state = await this.api().getState();
    this.patchLive({ autos, state });
  }

  private async reloadConfig(): Promise<void> {
    const config = await this.api().getConfig();
    const state = await this.api().getState();
    this.patchLive({ config, state });
  }
}
