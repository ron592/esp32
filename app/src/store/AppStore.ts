// Application state and device orchestration. No React, no Bluetooth APIs:
// everything device-related goes through DeviceConnector / ControllerApi.

import { ControllerApi, decodeState } from '../device/ControllerApi';
import { ControllerClient, ControllerError } from '../device/ControllerClient';
import { buildTimeSync } from '../domain/time';
import type { AutoRule, ControllerConfig, ControllerState, Schedule } from '../domain/types';
import { KEY_BYTES, NONCE_BYTES, PROTOCOL_VERSION, type ErrorCode } from '../protocol/constants';
import { authMac, randomBytes, toHex } from '../protocol/crypto';
import type { HelloResult, WireEvent, WireState } from '../protocol/messages';
import { ChooserCancelledError, type DeviceConnector, type PickedDevice } from '../transport/Transport';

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
  bleName: string;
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
  };
  /** Fresh data of the connected controller. */
  live: DeviceData | null;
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
  picked: PickedDevice;
  client: ControllerClient;
  api: ControllerApi;
  hello: HelloResult | null;
  demo: boolean;
}

const STORAGE_KEY = 'irrigation.devices.v1';
const RECONNECT_DELAYS_MS = [1000, 3000, 6000];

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
  /** Devices chosen during this page session, reusable without the chooser. */
  private picked = new Map<string, PickedDevice>();

  constructor(
    private connectors: { ble: DeviceConnector; demo: DeviceConnector },
    private storage: KeyValueStore | null,
    private now: () => number = Date.now,
  ) {
    this.state = {
      saved: this.loadSaved(),
      conn: { status: 'idle', deviceId: null, demo: false, error: null, pairingOpen: false, keyRejected: false },
      live: null,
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

  // ── connecting ─────────────────────────────────────────────────────────

  isSupported(kind: 'ble' | 'demo'): boolean {
    return this.connectors[kind].isSupported();
  }

  /** Add-device flow: opens the chooser, connects and checks ownership. Needs a user gesture. */
  async pair(kind: 'ble' | 'demo'): Promise<void> {
    const picked = await this.pick(kind);
    await this.open(picked, null, kind === 'demo', 'connecting');
  }

  /** Connects to a saved controller. Needs a user gesture (the chooser may open). */
  async connectSaved(deviceId: string): Promise<void> {
    const saved = this.savedDevice(deviceId);
    if (!saved) return;
    const kind = saved.demo ? 'demo' : 'ble';
    // Reuse the device object from this page session when we still have it;
    // otherwise the browser requires choosing the device again.
    const picked = this.picked.get(deviceId) ?? (await this.pick(kind, saved.bleName || undefined));
    await this.open(picked, deviceId, saved.demo, 'connecting');
  }

  private async pick(kind: 'ble' | 'demo', preferredName?: string): Promise<PickedDevice> {
    const connector = this.connectors[kind];
    if (!connector.isSupported()) {
      this.setConn({ error: 'UNSUPPORTED_BROWSER' });
      throw new ConnectError('UNSUPPORTED_BROWSER');
    }
    try {
      return await connector.pick(preferredName);
    } catch (err) {
      if (err instanceof ChooserCancelledError) throw new ConnectError('CANCELLED');
      this.setConn({ error: 'CONNECT_FAILED' });
      throw new ConnectError('CONNECT_FAILED');
    }
  }

  /** Ends the connection on purpose. Does not change anything on the controller. */
  disconnect(): void {
    this.generation++;
    this.session?.client.close();
    this.failPendingCommands();
    this.set({ live: null });
    this.setConn({ status: 'idle', error: null, pairingOpen: false, keyRejected: false });
  }

  private async open(
    picked: PickedDevice,
    expectDeviceId: string | null,
    demo: boolean,
    phase: 'connecting' | 'reconnecting',
  ): Promise<void> {
    const generation = ++this.generation;
    this.session?.client.close();
    this.session = null;
    this.set({ live: phase === 'reconnecting' ? this.state.live : null });
    this.setConn({ status: phase, deviceId: expectDeviceId, demo, error: null, pairingOpen: false, keyRejected: false });

    const fail = (code: ConnErrorCode): never => {
      if (generation === this.generation) {
        this.generation++;
        this.session?.client.close();
        // While reconnecting, a failed attempt is retried by reconnect(),
        // which also decides when to give up.
        if (!(phase === 'reconnecting' && code === 'CONNECT_FAILED')) {
          this.set({ live: null });
          this.setConn({ status: 'idle', error: code });
        }
      }
      throw new ConnectError(code);
    };

    let session: Session;
    try {
      const transport = await picked.connect();
      if (generation !== this.generation) {
        transport.disconnect();
        throw new ConnectError('CANCELLED');
      }
      const client = new ControllerClient(transport);
      session = { picked, client, api: new ControllerApi(client, this.now), hello: null, demo };
      this.session = session;
      client.onClosed = () => this.handleLinkLost(generation);
      client.onEvent = (event) => this.handleEvent(generation, event);
    } catch (err) {
      if (err instanceof ConnectError) throw err;
      return fail('CONNECT_FAILED');
    }

    if (phase === 'connecting') this.setConn({ status: 'handshake' });
    let hello: HelloResult;
    try {
      hello = await session.api.hello();
    } catch (err) {
      return fail(err instanceof ControllerError && err.code === 'UNSUPPORTED_VERSION' ? 'UNSUPPORTED_VERSION' : 'CONNECT_FAILED');
    }
    if (hello.proto !== PROTOCOL_VERSION) return fail('UNSUPPORTED_VERSION');
    if (expectDeviceId && hello.dev !== expectDeviceId) return fail('WRONG_DEVICE');
    session.client.setMtu(hello.mtu);
    session.hello = hello;
    this.picked.set(hello.dev, picked);
    this.setConn({ deviceId: hello.dev, pairingOpen: hello.pairing });

    const saved = this.savedDevice(hello.dev);
    if (!saved?.keyHex) {
      this.setConn({ status: 'needs-claim' });
      return;
    }
    try {
      const clientNonce = toHex(randomBytes(NONCE_BYTES));
      await session.api.auth(clientNonce, authMac(saved.keyHex, hello.nonce, clientNonce));
    } catch (err) {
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
      return fail('CONNECT_FAILED');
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
   * Registers this phone as an owner of the connected controller. Only works
   * while the controller's pairing window is open (button press / first boot).
   */
  async claim(label: string): Promise<void> {
    const session = this.session;
    const hello = session?.hello;
    if (!session || !hello || this.state.conn.status !== 'needs-claim') {
      throw new ControllerError('NOT_CONNECTED', false);
    }
    const keyHex = toHex(randomBytes(KEY_BYTES));
    await session.api.claim(keyHex, label);
    const existing = this.savedDevice(hello.dev);
    const record: SavedDevice = {
      deviceId: hello.dev,
      name: existing?.name ?? '',
      location: existing?.location ?? '',
      bleName: session.picked.bleName || existing?.bleName || '',
      keyHex,
      demo: session.demo,
      model: hello.model,
      firmware: hello.fw,
      snapshot: existing?.snapshot ?? null,
    };
    this.setSaved(existing ? this.state.saved.map((d) => (d.deviceId === hello.dev ? record : d)) : [...this.state.saved, record]);
    this.setConn({ keyRejected: false });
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
    // The phone clock is the time reference; every connection refreshes the
    // controller clock and its upcoming daylight-saving changes.
    const state = await session.api.setTime(buildTimeSync(this.now()));
    const schedules = await session.api.listSchedules();
    const autos = config.automation ? await session.api.listAuto() : [];
    if (this.session !== session) return;
    this.patchSaved(hello.dev, { model: hello.model, firmware: hello.fw });
    this.set({ clockSyncedAt: this.now(), pendingZones: {}, stopAllPending: false });
    this.setLive({ config, state, schedules, autos });
    this.markOutcomesKnown();
    this.setConn({ status: 'connected', error: null });
  }

  private setLive(live: DeviceData): void {
    this.set({ live });
    const deviceId = this.state.conn.deviceId;
    if (deviceId) this.patchSaved(deviceId, { snapshot: live });
  }

  private patchLive(patch: Partial<DeviceData>): void {
    if (this.state.live) this.setLive({ ...this.state.live, ...patch });
  }

  private handleEvent(generation: number, event: WireEvent): void {
    if (generation !== this.generation || event.ev !== 'state') return;
    this.applyState(decodeState(event.d as WireState, this.now()));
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

  private handleLinkLost(generation: number): void {
    if (generation !== this.generation) return;
    this.failPendingCommands();
    // A drop in the middle of a reconnect attempt is handled by that attempt.
    if (this.reconnecting) return;
    const session = this.session;
    if (!session || this.state.conn.status !== 'connected') {
      this.generation++;
      this.set({ live: null });
      this.setConn({ status: 'idle', error: 'LINK_LOST' });
      return;
    }
    void this.reconnect(session, this.state.conn.deviceId);
  }

  /**
   * After an unexpected drop: reconnect and read the controller's actual
   * state. Commands that were in flight are never sent again.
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
          await this.open(session.picked, deviceId, session.demo, 'reconnecting');
          return;
        } catch (err) {
          // Anything but a plain connection failure already set the final state.
          if (!(err instanceof ConnectError) || err.code !== 'CONNECT_FAILED') return;
          if (this.state.conn.status !== 'reconnecting') return;
        }
      }
      this.generation++;
      this.set({ live: null });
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
      // Still unknown; the disconnect/reconnect path takes over from here.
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
    this.applyState(await this.api().setTime(buildTimeSync(this.now())));
    this.set({ clockSyncedAt: this.now() });
  }

  async saveSchedule(schedule: Schedule): Promise<void> {
    await this.api().putSchedule(schedule);
    await this.reloadSchedules();
  }

  async deleteSchedule(id: number): Promise<void> {
    await this.api().deleteSchedule(id);
    await this.reloadSchedules();
  }

  async saveAuto(rule: AutoRule): Promise<void> {
    await this.api().putAuto(rule);
    await this.reloadAutos();
  }

  async renameZone(zone: number, name: string): Promise<void> {
    await this.api().renameZone(zone, name);
    await this.reloadConfig();
  }

  /** Wipes owners, schedules and settings on the controller, which then restarts. */
  async factoryReset(): Promise<void> {
    const deviceId = this.state.conn.deviceId;
    await this.api().factoryReset();
    if (deviceId) this.patchSaved(deviceId, { keyHex: '', snapshot: null });
    this.disconnect();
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
