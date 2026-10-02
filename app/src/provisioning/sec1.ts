// Client side of ESP-IDF protocomm "Security 1" — the established, authenticated
// session the Wi-Fi provisioning manager uses to protect the home Wi-Fi
// password on its way to the controller.
//
//   X25519 key exchange → shared key XOR SHA-256(proof of possession)
//   → AES-256-CTR with the device's 16-byte random as initial counter.
//
// Both sides verify the other: the client encrypts the device's public key, the
// device answers with the client's public key encrypted. A wrong proof of
// possession (the setup code) makes that check fail, so a device that does not
// know the code — or a phone that does not — cannot complete the session.
//
// One keystream is shared by both directions, in the order the bytes are
// processed (request, then its response, then the next request …), exactly as
// in esp-idf/components/protocomm/src/security/security1.c and esp_prov.

import { ctr } from '@noble/ciphers/aes';
import { x25519 } from '@noble/curves/ed25519';
import { sha256 } from '../protocol/crypto';
import { PbMessage, PbWriter } from './protobuf';

const SEC_SCHEME_1 = 1;
// Sec1MsgType
const SESSION_COMMAND0 = 0;
const SESSION_RESPONSE0 = 1;
const SESSION_COMMAND1 = 2;
const SESSION_RESPONSE1 = 3;

export class ProvSecurityError extends Error {
  constructor(readonly reason: 'bad-pop' | 'protocol') {
    super(reason);
    this.name = 'ProvSecurityError';
  }
}

/** AES-CTR keystream that can be applied from any byte offset. */
export class CtrStream {
  private offset = 0;

  constructor(
    private key: Uint8Array,
    private iv: Uint8Array,
  ) {}

  /** Encrypts or decrypts (the same operation in CTR) and advances the stream. */
  apply(data: Uint8Array): Uint8Array {
    const block = Math.floor(this.offset / 16);
    const skip = this.offset % 16;
    const counter = addToCounter(this.iv, block);
    const padded = new Uint8Array(skip + data.length);
    padded.set(data, skip);
    const out = ctr(this.key, counter).encrypt(padded).slice(skip);
    this.offset += data.length;
    return out;
  }
}

/** 128-bit big-endian addition, as mbedtls_aes_crypt_ctr increments its counter. */
export function addToCounter(iv: Uint8Array, n: number): Uint8Array {
  const out = iv.slice();
  let carry = n;
  for (let i = 15; i >= 0 && carry > 0; i--) {
    const sum = out[i] + (carry % 256);
    out[i] = sum & 0xff;
    carry = Math.floor(carry / 256) + (sum > 0xff ? 1 : 0);
  }
  return out;
}

function sessionData(sec1Payload: Uint8Array): Uint8Array {
  return new PbWriter().int(2, SEC_SCHEME_1).message(11, sec1Payload).finish();
}

function readSec1(body: Uint8Array, expectedMsg: number): PbMessage {
  let sec1: PbMessage | null;
  try {
    const session = PbMessage.decode(body);
    if (session.uint(2) !== SEC_SCHEME_1) throw new Error('scheme');
    sec1 = session.message(11);
  } catch {
    throw new ProvSecurityError('protocol');
  }
  if (!sec1 || sec1.uint(1) !== expectedMsg) throw new ProvSecurityError('protocol');
  return sec1;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export type SecurityTransport = (body: Uint8Array) => Promise<Uint8Array>;

/** An established Security 1 session; encrypts requests and decrypts responses in order. */
export class Sec1Session {
  private constructor(private stream: CtrStream) {}

  /**
   * Runs the two-step handshake over the `prov-session` endpoint.
   * Rejects with ProvSecurityError('bad-pop') when the setup code does not match.
   */
  static async establish(send: SecurityTransport, pop: string): Promise<Sec1Session> {
    const clientSecret = x25519.utils.randomSecretKey();
    const clientPublic = x25519.getPublicKey(clientSecret);

    // Step 0: exchange public keys.
    const cmd0 = new PbWriter().bytesField(1, clientPublic).finish();
    const req0 = sessionData(new PbWriter().int(1, SESSION_COMMAND0).message(20, cmd0).finish());
    const sec1r0 = readSec1(await send(req0), SESSION_RESPONSE0);
    const resp0 = sec1r0.message(21);
    if (!resp0 || resp0.uint(1) !== 0) throw new ProvSecurityError('protocol');
    const devicePublic = resp0.bytes(2);
    const deviceRandom = resp0.bytes(3);
    if (devicePublic.length !== 32 || deviceRandom.length !== 16) throw new ProvSecurityError('protocol');

    const key = x25519.getSharedSecret(clientSecret, devicePublic);
    if (pop) {
      const digest = sha256(new TextEncoder().encode(pop));
      for (let i = 0; i < 32; i++) key[i] ^= digest[i];
    }
    const stream = new CtrStream(key, deviceRandom);

    // Step 1: prove the key (and therefore the setup code) to each other.
    const clientVerify = stream.apply(devicePublic);
    const cmd1 = new PbWriter().bytesField(2, clientVerify).finish();
    const req1 = sessionData(new PbWriter().int(1, SESSION_COMMAND1).message(22, cmd1).finish());
    let body: Uint8Array;
    try {
      body = await send(req1);
    } catch (err) {
      // The device closes the session (HTTP error) when our proof does not match.
      if (err instanceof ProvHttpError) throw new ProvSecurityError('bad-pop');
      throw err;
    }
    const sec1r1 = readSec1(body, SESSION_RESPONSE1);
    const resp1 = sec1r1.message(23);
    if (!resp1) throw new ProvSecurityError('protocol');
    if (resp1.uint(1) !== 0) throw new ProvSecurityError('bad-pop');
    const deviceVerify = stream.apply(resp1.bytes(3));
    if (!equal(deviceVerify, clientPublic)) throw new ProvSecurityError('bad-pop');
    return new Sec1Session(stream);
  }

  encrypt(data: Uint8Array): Uint8Array {
    return this.stream.apply(data);
  }

  decrypt(data: Uint8Array): Uint8Array {
    return this.stream.apply(data);
  }
}

/** The provisioning endpoint answered with an HTTP error status. */
export class ProvHttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
    this.name = 'ProvHttpError';
  }
}
