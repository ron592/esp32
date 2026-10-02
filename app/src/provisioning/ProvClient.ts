// Wi-Fi setup client for the ESP-IDF provisioning manager (SoftAP transport),
// as served by the controller's temporary setup network at http://192.168.4.1.
//
// Endpoints (HTTP POST, binary protobuf bodies):
//   proto-ver     version and capabilities, plain JSON (not secret)
//   prov-session  Security 1 handshake (see sec1.ts)
//   prov-scan     networks the CONTROLLER can see (encrypted)
//   prov-config   send credentials / apply / connection status (encrypted)
//   irrig-setup   this project's custom step: JSON, encrypted with the same session
//
// The phone's own Wi-Fi is never scanned or changed by the browser — it cannot
// do that. The user joins the setup network in the phone's Wi-Fi settings.

import { PbMessage, PbWriter } from './protobuf';
import { ProvHttpError, Sec1Session } from './sec1';

export interface ProvLink {
  post(endpoint: string, body: Uint8Array, timeoutMs: number): Promise<Uint8Array>;
  /** Forgets the provisioning session cookie so the next handshake starts a new session. */
  resetSession(): void;
}

export interface ProvVersion {
  /** Provisioning protocol, e.g. "v1.1". */
  prov: string;
  caps: string[];
  /** Present when the setup network belongs to this project's firmware. */
  irrig: { ver: string; caps: string[] } | null;
}

/** WifiAuthMode from wifi_constants.proto */
export enum WifiAuth {
  Open = 0,
  Wep = 1,
  WpaPsk = 2,
  Wpa2Psk = 3,
  WpaWpa2Psk = 4,
  Wpa2Enterprise = 5,
  Wpa3Psk = 6,
  Wpa2Wpa3Psk = 7,
}

export interface WifiNetwork {
  ssid: string;
  ssidBytes: Uint8Array;
  rssi: number;
  channel: number;
  auth: WifiAuth;
}

/** Only WPA2-Personal and WPA3-Personal networks are accepted. */
export function isSupportedAuth(auth: WifiAuth): boolean {
  return auth === WifiAuth.Wpa2Psk || auth === WifiAuth.WpaWpa2Psk || auth === WifiAuth.Wpa3Psk || auth === WifiAuth.Wpa2Wpa3Psk;
}

export type WifiStatus =
  | { state: 'connecting' }
  | { state: 'connected'; ip: string }
  | { state: 'disconnected' }
  | { state: 'failed'; reason: 'auth' | 'not-found' };

/** Answer of the custom `finish` step. */
export interface SetupResult {
  dev: string;
  host: string;
  ip: string;
  /** One-time claim token for the phone that ran the setup. */
  tok: string;
  /** SHA-256 fingerprint of the controller's certificate authority (hex). */
  ca: string;
  /** Seconds until the token and the pairing window expire. */
  ttl: number;
}

export interface SetupInfo {
  dev: string;
  host: string;
  fw: string;
  model: string;
  claimed: boolean;
  /** Address the controller had on the home network before setup mode, if any. */
  lastIp: string;
}

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

// WiFiScanMsgType / WiFiConfigMsgType
const SCAN_START = 0;
const SCAN_STATUS = 2;
const SCAN_RESULT = 4;
const CFG_GET_STATUS = 0;
const CFG_SET = 2;
const CFG_APPLY = 4;

export class ProvError extends Error {
  constructor(
    readonly code: 'unreachable' | 'device-error' | 'protocol' | 'not-setup-network',
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'ProvError';
  }
}

export class ProvClient {
  private session: Sec1Session | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private link: ProvLink) {}

  get secured(): boolean {
    return this.session !== null;
  }

  async version(): Promise<ProvVersion> {
    const body = await this.link.post('proto-ver', utf8.encode('---'), 5000);
    let json: Record<string, { ver?: string; cap?: string[] }>;
    try {
      json = JSON.parse(fromUtf8.decode(body));
    } catch {
      throw new ProvError('not-setup-network');
    }
    const irrig = json.irrig;
    return {
      prov: json.prov?.ver ?? '',
      caps: json.prov?.cap ?? [],
      irrig: irrig ? { ver: irrig.ver ?? '', caps: irrig.cap ?? [] } : null,
    };
  }

  /** Starts a new Security 1 session with the setup code as proof of possession. */
  async connect(setupCode: string): Promise<void> {
    this.session = null;
    this.link.resetSession();
    this.session = await Sec1Session.establish((body) => this.link.post('prov-session', body, 10000), setupCode);
  }

  /** Networks the controller sees, strongest first, de-duplicated by name. */
  async scan(): Promise<WifiNetwork[]> {
    // blocking scan, active, all channels at once
    const start = new PbWriter().bool(1, true).finish();
    await this.scanCall(new PbWriter().int(1, SCAN_START).message(10, start).finish(), 20000);
    const status = (await this.scanCall(new PbWriter().int(1, SCAN_STATUS).message(12, new Uint8Array(0)).finish())).message(13);
    const count = status?.uint(2) ?? 0;
    const found: WifiNetwork[] = [];
    for (let index = 0; index < count; index += 4) {
      const request = new PbWriter().int(1, index).int(2, Math.min(4, count - index)).finish();
      const response = await this.scanCall(new PbWriter().int(1, SCAN_RESULT).message(14, request).finish());
      for (const entry of response.message(15)?.messages(1) ?? []) {
        const ssidBytes = entry.bytes(1);
        found.push({
          ssid: fromUtf8.decode(ssidBytes),
          ssidBytes,
          channel: entry.uint(2),
          rssi: entry.int(3),
          auth: entry.uint(5) as WifiAuth,
        });
      }
    }
    const best = new Map<string, WifiNetwork>();
    for (const n of found) {
      if (!n.ssid) continue; // hidden networks are entered by name
      const seen = best.get(n.ssid);
      if (!seen || n.rssi > seen.rssi) best.set(n.ssid, n);
    }
    return [...best.values()].sort((a, b) => b.rssi - a.rssi);
  }

  /** Sends the home network credentials and asks the controller to join. */
  async join(ssid: Uint8Array, password: string): Promise<void> {
    const set = new PbWriter().bytesField(1, ssid).bytesField(2, utf8.encode(password)).finish();
    const setResp = await this.configCall(new PbWriter().int(1, CFG_SET).message(12, set).finish());
    if ((setResp.message(13)?.uint(1) ?? 0) !== 0) throw new ProvError('device-error', 'set-config');
    const applyResp = await this.configCall(new PbWriter().int(1, CFG_APPLY).message(14, new Uint8Array(0)).finish());
    if ((applyResp.message(15)?.uint(1) ?? 0) !== 0) throw new ProvError('device-error', 'apply-config');
  }

  async status(): Promise<WifiStatus> {
    const resp = (await this.configCall(new PbWriter().int(1, CFG_GET_STATUS).message(10, new Uint8Array(0)).finish())).message(11);
    if (!resp) throw new ProvError('protocol');
    switch (resp.uint(2)) {
      case 0: {
        const connected = resp.message(11);
        return { state: 'connected', ip: connected ? fromUtf8.decode(connected.bytes(1)) : '' };
      }
      case 1:
        return { state: 'connecting' };
      case 3:
        return { state: 'failed', reason: resp.uint(10) === 1 ? 'not-found' : 'auth' };
      default:
        return { state: 'disconnected' };
    }
  }

  /** This project's custom endpoint (JSON inside the encrypted session). */
  async custom<T>(request: Record<string, unknown>): Promise<T> {
    const body = await this.secureCall('irrig-setup', utf8.encode(JSON.stringify(request)), 10000);
    let json: { ok: boolean; r?: T; e?: string };
    try {
      json = JSON.parse(fromUtf8.decode(body));
    } catch {
      throw new ProvError('protocol');
    }
    if (!json.ok) throw new ProvError('device-error', json.e);
    return json.r as T;
  }

  private async scanCall(payload: Uint8Array, timeoutMs = 10000): Promise<PbMessage> {
    const msg = PbMessage.decode(await this.secureCall('prov-scan', payload, timeoutMs));
    if (msg.uint(2) !== 0) throw new ProvError('device-error', `scan status ${msg.uint(2)}`);
    return msg;
  }

  private async configCall(payload: Uint8Array): Promise<PbMessage> {
    return PbMessage.decode(await this.secureCall('prov-config', payload, 10000));
  }

  /**
   * Encrypt → send → decrypt, strictly one at a time: both directions share
   * one keystream, so requests must not overlap. Any failure breaks the
   * stream; the caller then has to connect() again.
   */
  private secureCall(endpoint: string, payload: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
    const run = async (): Promise<Uint8Array> => {
      const session = this.session;
      if (!session) throw new ProvError('protocol', 'no session');
      try {
        const reply = await this.link.post(endpoint, session.encrypt(payload), timeoutMs);
        return session.decrypt(reply);
      } catch (err) {
        this.session = null;
        if (err instanceof ProvHttpError) throw new ProvError('device-error', `HTTP ${err.status}`);
        if (err instanceof ProvError) throw err;
        throw new ProvError('unreachable', String(err));
      }
    };
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => undefined);
    return result;
  }
}

/** Provisioning over the setup network: same-origin POSTs to the page's own host. */
export class HttpProvLink implements ProvLink {
  async post(endpoint: string, body: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const res = await fetch(`/${endpoint}`, {
        method: 'POST',
        // The provisioning manager reads the raw body; this matches esp_prov.
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/plain' },
        body: body as unknown as BodyInit,
        // Same origin: the session cookie set by the controller is sent back.
        credentials: 'same-origin',
        cache: 'no-store',
        signal: abort.signal,
      });
      if (!res.ok) throw new ProvHttpError(res.status);
      return new Uint8Array(await res.arrayBuffer());
    } catch (err) {
      if (err instanceof ProvHttpError) throw err;
      throw new ProvError('unreachable', abort.signal.aborted ? 'timeout' : String(err));
    } finally {
      clearTimeout(timer);
    }
  }

  resetSession(): void {
    try {
      document.cookie = 'session=; Max-Age=0; path=/';
    } catch {
      // No cookie access: the controller starts a new session on a new connection anyway.
    }
  }
}
