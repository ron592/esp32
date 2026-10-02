import { describe, expect, it } from 'vitest';
import { authMac, fromHex, hmacSha256, sha256, toHex } from '../src/protocol/crypto';
import { chunkMessage, Reassembler } from '../src/protocol/framing';

const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) & 0xff);

describe('framing', () => {
  it('round-trips messages of any size through any frame size', () => {
    for (const frameSize of [20, 23, 100, 180]) {
      for (const size of [0, 1, 16, 17, 18, 200, 1000, 4096]) {
        const r = new Reassembler();
        const frames = chunkMessage(5, bytes(size), frameSize);
        expect(frames.every((f) => f.length <= frameSize)).toBe(true);
        let out: Uint8Array | null = null;
        frames.forEach((f, i) => {
          out = r.push(f);
          if (i < frames.length - 1) expect(out).toBeNull();
        });
        expect(out).toEqual(bytes(size));
      }
    }
  });

  it('discards a message when a frame is missing', () => {
    const r = new Reassembler();
    const frames = chunkMessage(1, bytes(100), 20);
    expect(r.push(frames[0])).toBeNull();
    expect(r.push(frames[2])).toBeNull();
    expect(r.push(frames[frames.length - 1])).toBeNull();
    expect(r.dropped).toBeGreaterThan(0);
    // The next complete message still gets through.
    let out: Uint8Array | null = null;
    for (const f of chunkMessage(2, bytes(30), 20)) out = r.push(f);
    expect(out).toEqual(bytes(30));
  });

  it('a new first frame replaces an unfinished message', () => {
    const r = new Reassembler();
    r.push(chunkMessage(1, bytes(100), 20)[0]);
    let out: Uint8Array | null = null;
    for (const f of chunkMessage(2, bytes(10), 20)) out = r.push(f);
    expect(out).toEqual(bytes(10));
  });

  it('refuses oversized messages', () => {
    expect(() => chunkMessage(0, bytes(4097), 180)).toThrow();
    const r = new Reassembler();
    const frame = new Uint8Array(180);
    let out: Uint8Array | null = null;
    for (let i = 0; i < 30; i++) {
      frame[1] = i;
      out = r.push(frame);
    }
    expect(out).toBeNull();
    expect(r.dropped).toBeGreaterThan(0);
  });
});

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
