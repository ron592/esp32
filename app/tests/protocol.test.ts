// Protocol building blocks: hashing, the protobuf codec and the ESP-IDF
// Security 1 client used during Wi-Fi setup. The provisioning tests run
// against a SIMULATED device (src/sim/SimProvisioner.ts) written from the
// ESP-IDF sources — not against a physical ESP32.

import { ctr } from '@noble/ciphers/aes';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { authMac, fromHex, hmacSha256, sha256, toHex } from '../src/protocol/crypto';
import { PbMessage, PbWriter } from '../src/provisioning/protobuf';
import { isSupportedAuth, ProvClient, WifiAuth, type SetupResult } from '../src/provisioning/ProvClient';
import { addToCounter, CtrStream, ProvSecurityError } from '../src/provisioning/sec1';
import { MemoryStorage, SimController } from '../src/sim/SimController';
import { SimProvisioner } from '../src/sim/SimProvisioner';
import { HW, SETUP_CODE } from './rig';

afterEach(() => vi.useRealTimers());

describe('crypto', () => {
  const ascii = (s: string) => new TextEncoder().encode(s);

  it('matches SHA-256 test vectors', () => {
    expect(toHex(sha256(ascii('abc')))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(toHex(sha256(ascii('')))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(toHex(sha256(ascii('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')))).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
  });

  it('matches HMAC-SHA256 test vectors (RFC 4231)', () => {
    expect(toHex(hmacSha256(fromHex('0b'.repeat(20)), ascii('Hi There')))).toBe(
      'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7',
    );
    expect(toHex(hmacSha256(ascii('Jefe'), ascii('what do ya want for nothing?')))).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    );
    // Key longer than the block size.
    expect(toHex(hmacSha256(fromHex('aa'.repeat(131)), ascii('Test Using Larger Than Block-Size Key - Hash Key First')))).toBe(
      '60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54',
    );
  });

  it('authMac depends on key and both nonces', () => {
    const key = 'ab'.repeat(32);
    const mac = authMac(key, '01'.repeat(16), '02'.repeat(16));
    expect(mac).toHaveLength(64);
    expect(authMac(key, '01'.repeat(16), '03'.repeat(16))).not.toBe(mac);
    expect(authMac(key, '04'.repeat(16), '02'.repeat(16))).not.toBe(mac);
    expect(authMac('cd'.repeat(32), '01'.repeat(16), '02'.repeat(16))).not.toBe(mac);
  });
});

describe('protobuf codec', () => {
  it('round-trips the field kinds the provisioning messages use', () => {
    const inner = new PbWriter().bytesField(1, Uint8Array.of(1, 2, 3)).int(3, -71).int(2, 300).finish();
    const buf = new PbWriter().int(1, 5).bool(2, true).message(15, inner).message(16, new Uint8Array(0)).finish();
    const msg = PbMessage.decode(buf);
    expect(msg.uint(1)).toBe(5);
    expect(msg.uint(2)).toBe(1);
    expect(msg.has(16)).toBe(true); // empty message still sets its oneof case
    const sub = msg.message(15)!;
    expect([...sub.bytes(1)]).toEqual([1, 2, 3]);
    expect(sub.int(3)).toBe(-71); // negative int32: 10-byte varint
    expect(sub.uint(2)).toBe(300);
  });

  it('encodes exactly like protobuf for a known message', () => {
    // SessionData { sec_ver: SecScheme1, sec1: { msg: Session_Command0, sc0: { client_pubkey: 0xAA 0xBB } } }
    const cmd0 = new PbWriter().bytesField(1, Uint8Array.of(0xaa, 0xbb)).finish();
    const sec1 = new PbWriter().int(1, 0).message(20, cmd0).finish();
    const data = new PbWriter().int(2, 1).message(11, sec1).finish();
    expect(toHex(data)).toBe('1001' + '5a' + '07' + 'a201' + '04' + '0a02aabb');
  });

  it('rejects truncated input', () => {
    expect(() => PbMessage.decode(Uint8Array.of(0x0a, 0x05, 1))).toThrow();
  });
});

describe('AES-CTR keystream (Security 1)', () => {
  it('matches NIST SP 800-38A CTR-AES256', () => {
    const key = fromHex('603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4');
    const iv = fromHex('f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff');
    const pt = fromHex('6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e51');
    expect(toHex(new CtrStream(key, iv).apply(pt))).toBe('601ec313775789a5b7a7f504bbf3d228f443e3ca4d62b59aca84e990cacaf5c5');
  });

  it('continues one stream across messages of any length', () => {
    const key = fromHex('11'.repeat(32));
    const iv = fromHex('ff'.repeat(15) + 'fe'); // forces the counter to wrap
    const data = Uint8Array.from({ length: 100 }, (_, i) => i);
    const whole = ctr(key, iv).encrypt(data);
    const stream = new CtrStream(key, iv);
    const parts = [stream.apply(data.slice(0, 7)), stream.apply(data.slice(7, 39)), stream.apply(data.slice(39))];
    expect(toHex(Uint8Array.from(parts.flatMap((p) => [...p])))).toBe(toHex(whole));
  });

  it('adds to the 128-bit big-endian counter', () => {
    expect(toHex(addToCounter(fromHex('00'.repeat(15) + 'ff'), 1))).toBe('00'.repeat(14) + '0100');
    expect(toHex(addToCounter(fromHex('ff'.repeat(16)), 1))).toBe('00'.repeat(16));
  });
});

describe('Wi-Fi setup over the provisioning manager (simulated device)', () => {
  const rig = () => {
    const sim = new SimController(HW, new MemoryStorage());
    const device = new SimProvisioner(sim, 0);
    return { sim, device, client: new ProvClient(device) };
  };

  it('identifies this project’s setup network', async () => {
    const { client } = rig();
    expect(await client.version()).toMatchObject({ prov: 'v1.1', irrig: { ver: '2' } });
  });

  it('establishes a Security 1 session with the right setup code', async () => {
    const { client } = rig();
    await client.connect(SETUP_CODE);
    expect(client.secured).toBe(true);
  });

  it('refuses the session with a wrong setup code, on both sides', async () => {
    const { client } = rig();
    await expect(client.connect('wrongcode000')).rejects.toBeInstanceOf(ProvSecurityError);
    expect(client.secured).toBe(false);
    await expect(client.scan()).rejects.toBeTruthy();
    // The right code still works afterwards (a new session).
    await client.connect(SETUP_CODE);
    expect(client.secured).toBe(true);
  });

  it('detects a device that does not know the code (impostor)', async () => {
    const sim = new SimController({ ...HW, setupCode: 'impostor0000' }, new MemoryStorage());
    const client = new ProvClient(new SimProvisioner(sim, 0));
    await expect(client.connect(SETUP_CODE)).rejects.toMatchObject({ reason: 'bad-pop' });
  });

  it('lists only what the controller scanned, strongest first', async () => {
    const { client } = rig();
    await client.connect(SETUP_CODE);
    const list = await client.scan();
    expect(list.map((n) => n.ssid)).toEqual(['HomeNet', 'HomeNet-5G', 'Neighbours', 'CoffeeShop']);
    expect(list[0].rssi).toBe(-52);
    expect(list.map((n) => isSupportedAuth(n.auth))).toEqual([true, true, true, false]);
    expect(isSupportedAuth(WifiAuth.Wep)).toBe(false);
    expect(isSupportedAuth(WifiAuth.WpaPsk)).toBe(false);
  });

  it('reports a wrong Wi-Fi password and accepts a corrected one', async () => {
    vi.useFakeTimers();
    const { client, device } = rig();
    await client.connect(SETUP_CODE);
    await client.join(new TextEncoder().encode('HomeNet'), 'wrong password');
    expect(await client.status()).toEqual({ state: 'connecting' });
    await vi.advanceTimersByTimeAsync(3000);
    expect(await client.status()).toEqual({ state: 'failed', reason: 'auth' });
    await client.join(new TextEncoder().encode('HomeNet'), 'correct horse');
    await vi.advanceTimersByTimeAsync(3000);
    expect(await client.status()).toEqual({ state: 'connected', ip: '192.168.1.57' });
    // The device received exactly what was typed, through the encrypted session.
    expect(device.lastCredentials).toEqual({ ssid: 'HomeNet', password: 'correct horse' });
  });

  it('reports a network that cannot be found', async () => {
    vi.useFakeTimers();
    const { client } = rig();
    await client.connect(SETUP_CODE);
    await client.join(new TextEncoder().encode('Nope'), 'whatever1');
    await vi.advanceTimersByTimeAsync(3000);
    expect(await client.status()).toEqual({ state: 'failed', reason: 'not-found' });
  });

  it('finishes with a claim token that the controller accepts once', async () => {
    vi.useFakeTimers();
    const { client, sim } = rig();
    await client.connect(SETUP_CODE);
    await expect(client.custom({ op: 'finish' })).rejects.toMatchObject({ code: 'device-error' }); // not joined yet
    await client.join(new TextEncoder().encode('HomeNet'), 'correct horse');
    await vi.advanceTimersByTimeAsync(3000);
    const result = await client.custom<SetupResult>({ op: 'finish' });
    expect(result).toMatchObject({ dev: 'TEST01', host: 'irrig-test01', ip: '192.168.1.57', ttl: 1800 });
    const claim = (code: string) =>
      sim.handleRpc(JSON.stringify({ id: 1, op: 'claim', a: { key: 'ab'.repeat(32), label: 'x', code } }), null);
    expect(JSON.parse(claim(result.tok)!)).toMatchObject({ ok: true });
    expect(sim.owners).toBe(1);
  });

  it('never sends the Wi-Fi password in clear text', async () => {
    vi.useFakeTimers();
    const sim = new SimController(HW, new MemoryStorage());
    const device = new SimProvisioner(sim, 0);
    const seen: Uint8Array[] = [];
    const client = new ProvClient({
      post: (endpoint, body) => {
        seen.push(body);
        return device.post(endpoint, body);
      },
      resetSession: () => device.resetSession(),
    });
    await client.connect(SETUP_CODE);
    await client.join(new TextEncoder().encode('HomeNet'), 'correct horse');
    const needle = toHex(new TextEncoder().encode('correct horse'));
    expect(seen.some((b) => toHex(b).includes(needle))).toBe(false);
  });
});
