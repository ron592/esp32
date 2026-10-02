// Simulated controller in Wi-Fi setup mode: the device side of the ESP-IDF
// provisioning manager (Security 1, prov-scan, prov-config) plus this
// project's `irrig-setup` endpoint. Written from esp-idf security1.c and the
// provisioning handlers so the browser client can be tested end to end. This
// is a SIMULATION — it proves the client against our reading of the protocol,
// not against a physical ESP32.

import { x25519 } from '@noble/curves/ed25519';
import { randomBytes, sha256, toHex } from '../protocol/crypto';
import { PbMessage, PbWriter } from '../provisioning/protobuf';
import type { ProvLink, SetupInfo, SetupResult } from '../provisioning/ProvClient';
import { WifiAuth } from '../provisioning/ProvClient';
import { CtrStream, ProvHttpError } from '../provisioning/sec1';
import type { SimController } from './SimController';

export interface SimNetwork {
  ssid: string;
  rssi: number;
  channel: number;
  auth: WifiAuth;
  password: string;
}

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

interface Sec1State {
  stage: 'start' | 'verify' | 'ready';
  devicePublic: Uint8Array;
  clientPublic: Uint8Array;
  stream: CtrStream;
}

export class SimProvisioner implements ProvLink {
  networks: SimNetwork[] = [
    { ssid: 'HomeNet', rssi: -52, channel: 6, auth: WifiAuth.Wpa2Psk, password: 'correct horse' },
    { ssid: 'HomeNet-5G', rssi: -71, channel: 36, auth: WifiAuth.Wpa2Wpa3Psk, password: 'correct horse' },
    { ssid: 'Neighbours', rssi: -80, channel: 1, auth: WifiAuth.Wpa3Psk, password: 'x' },
    { ssid: 'CoffeeShop', rssi: -84, channel: 11, auth: WifiAuth.Open, password: '' },
  ];
  /** Controller id and address once it joined the home network. */
  ip = '192.168.1.57';
  /** Test hook: what the controller hears (it never logs or keeps the password). */
  lastCredentials: { ssid: string; password: string } | null = null;
  /** Seconds the simulated join takes. */
  joinDelayMs = 2500;

  private sec: Sec1State | null = null;
  private staged: { ssid: string; password: string } | null = null;
  private joinStartedAt = 0;
  private joining = false;

  constructor(
    private sim: SimController,
    private latencyMs = 60,
    private now: () => number = Date.now,
  ) {}

  resetSession(): void {
    this.sec = null;
  }

  post(endpoint: string, body: Uint8Array): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      const run = (): void => {
        try {
          resolve(this.handle(endpoint, body));
        } catch (err) {
          reject(err);
        }
      };
      if (this.latencyMs > 0) setTimeout(run, endpoint === 'prov-scan' ? this.latencyMs * 10 : this.latencyMs);
      else queueMicrotask(run);
    });
  }

  private handle(endpoint: string, body: Uint8Array): Uint8Array {
    if (endpoint === 'proto-ver') {
      return utf8.encode(JSON.stringify({ irrig: { ver: '2', cap: ['setup'] }, prov: { ver: 'v1.1', cap: ['wifi_scan'] } }));
    }
    if (endpoint === 'prov-session') return this.session(body);
    const sec = this.sec;
    // Every other endpoint needs an established secure session.
    if (!sec || sec.stage !== 'ready') throw new ProvHttpError(500);
    const request = sec.stream.apply(body);
    let reply: Uint8Array;
    if (endpoint === 'prov-scan') reply = this.scan(PbMessage.decode(request));
    else if (endpoint === 'prov-config') reply = this.config(PbMessage.decode(request));
    else if (endpoint === 'irrig-setup') reply = this.custom(request);
    else throw new ProvHttpError(404);
    return sec.stream.apply(reply);
  }

  private session(body: Uint8Array): Uint8Array {
    const data = PbMessage.decode(body);
    const sec1 = data.message(11);
    if (data.uint(2) !== 1 || !sec1) throw new ProvHttpError(500);
    if (sec1.uint(1) === 0) {
      const clientPublic = sec1.message(20)?.bytes(1) ?? new Uint8Array(0);
      if (clientPublic.length !== 32) throw new ProvHttpError(500);
      const deviceSecret = x25519.utils.randomSecretKey();
      const devicePublic = x25519.getPublicKey(deviceSecret);
      const deviceRandom = randomBytes(16);
      const key = x25519.getSharedSecret(deviceSecret, clientPublic);
      const digest = sha256(utf8.encode(this.sim.hw.setupCode));
      for (let i = 0; i < 32; i++) key[i] ^= digest[i];
      this.sec = { stage: 'verify', devicePublic, clientPublic, stream: new CtrStream(key, deviceRandom) };
      const resp0 = new PbWriter().bytesField(2, devicePublic).bytesField(3, deviceRandom).finish();
      return new PbWriter().int(2, 1).message(11, new PbWriter().int(1, 1).message(21, resp0).finish()).finish();
    }
    const sec = this.sec;
    if (sec1.uint(1) !== 2 || !sec || sec.stage !== 'verify') throw new ProvHttpError(500);
    const check = sec.stream.apply(sec1.message(22)?.bytes(2) ?? new Uint8Array(0));
    if (check.length !== 32 || check.some((b, i) => b !== sec.devicePublic[i])) {
      // security1.c: "Key mismatch. Close connection"
      this.sec = null;
      throw new ProvHttpError(500);
    }
    sec.stage = 'ready';
    const resp1 = new PbWriter().bytesField(3, sec.stream.apply(sec.clientPublic)).finish();
    return new PbWriter().int(2, 1).message(11, new PbWriter().int(1, 3).message(23, resp1).finish()).finish();
  }

  private scan(req: PbMessage): Uint8Array {
    const msg = req.uint(1);
    if (msg === 0) return new PbWriter().int(1, 1).message(11, new Uint8Array(0)).finish();
    if (msg === 2) {
      const status = new PbWriter().bool(1, true).int(2, this.networks.length).finish();
      return new PbWriter().int(1, 3).message(13, status).finish();
    }
    const range = req.message(14);
    const start = range?.uint(1) ?? 0;
    const count = Math.min(range?.uint(2) ?? 0, 4);
    const list = new PbWriter();
    for (const n of this.networks.slice(start, start + count)) {
      list.message(
        1,
        new PbWriter().bytesField(1, utf8.encode(n.ssid)).int(2, n.channel).int(3, n.rssi).int(5, n.auth).finish(),
      );
    }
    return new PbWriter().int(1, 5).message(15, list.finish()).finish();
  }

  private config(req: PbMessage): Uint8Array {
    const msg = req.uint(1);
    if (msg === 2) {
      const set = req.message(12);
      this.staged = { ssid: fromUtf8.decode(set?.bytes(1) ?? new Uint8Array(0)), password: fromUtf8.decode(set?.bytes(2) ?? new Uint8Array(0)) };
      return new PbWriter().int(1, 3).message(13, new Uint8Array(0)).finish();
    }
    if (msg === 4) {
      this.lastCredentials = this.staged;
      this.joining = true;
      this.joinStartedAt = this.now();
      return new PbWriter().int(1, 5).message(15, new Uint8Array(0)).finish();
    }
    // Get status
    const status = new PbWriter();
    const staged = this.lastCredentials;
    if (!this.joining || !staged) status.int(2, 2);
    else if (this.now() - this.joinStartedAt < this.joinDelayMs) status.int(2, 1);
    else {
      const network = this.networks.find((n) => n.ssid === staged.ssid);
      if (!network) status.int(2, 3).int(10, 1);
      else if (network.password !== staged.password) status.int(2, 3).int(10, 0);
      else status.int(2, 0).message(11, new PbWriter().bytesField(1, utf8.encode(this.ip)).int(2, network.auth).finish());
    }
    return new PbWriter().int(1, 1).message(11, status.finish()).finish();
  }

  private connected(): boolean {
    const staged = this.lastCredentials;
    const network = staged && this.networks.find((n) => n.ssid === staged.ssid);
    return !!network && network.password === staged!.password && this.now() - this.joinStartedAt >= this.joinDelayMs;
  }

  private custom(body: Uint8Array): Uint8Array {
    let req: { op?: string };
    try {
      req = JSON.parse(fromUtf8.decode(body));
    } catch {
      return utf8.encode(JSON.stringify({ ok: false, e: 'BAD_REQUEST' }));
    }
    const hw = this.sim.hw;
    if (req.op === 'info') {
      const info: SetupInfo = { dev: hw.deviceId, host: hw.host, fw: hw.fw, model: hw.model, claimed: this.sim.owners > 0, lastIp: '' };
      return utf8.encode(JSON.stringify({ ok: true, r: info }));
    }
    if (req.op === 'finish') {
      if (!this.connected()) return utf8.encode(JSON.stringify({ ok: false, e: 'NOT_CONNECTED' }));
      // A stand-in fingerprint: the simulated controller has no real certificate.
      const ca = toHex(sha256(utf8.encode(`demo-ca-${hw.deviceId}`)));
      const result: SetupResult = { dev: hw.deviceId, host: hw.host, ip: this.ip, tok: this.sim.finishSetup(), ca, ttl: 1800 };
      return utf8.encode(JSON.stringify({ ok: true, r: result }));
    }
    if (req.op === 'close') return utf8.encode(JSON.stringify({ ok: true }));
    return utf8.encode(JSON.stringify({ ok: false, e: 'UNKNOWN_OP' }));
  }
}
