// Minimal proto3 encoder/decoder for the ESP-IDF provisioning messages
// (session.proto, sec1.proto, wifi_config.proto, wifi_scan.proto). Field
// numbers were checked against the compiled descriptors in the Arduino-ESP32
// 2.0.17 libraries (libprotocomm.a, libwifi_provisioning.a).

export class PbWriter {
  private bytes: number[] = [];

  private varint(value: number): void {
    // Negative int32 values are sign-extended to 64 bits (10 bytes).
    if (value < 0) {
      let lo = value >>> 0;
      let hi = 0xffffffff;
      for (let i = 0; i < 9; i++) {
        this.bytes.push((lo & 0x7f) | 0x80);
        lo = ((lo >>> 7) | (hi << 25)) >>> 0;
        hi = hi >>> 7;
      }
      this.bytes.push(1);
      return;
    }
    let v = value;
    while (v > 0x7f) {
      this.bytes.push((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    this.bytes.push(v);
  }

  private tag(field: number, wire: 0 | 2): void {
    this.varint(field * 8 + wire);
  }

  /** int32 / uint32 / enum. proto3 leaves zero out. */
  int(field: number, value: number): this {
    if (value !== 0) {
      this.tag(field, 0);
      this.varint(value);
    }
    return this;
  }

  bool(field: number, value: boolean): this {
    return this.int(field, value ? 1 : 0);
  }

  /** bytes / string. proto3 leaves an empty value out. */
  bytesField(field: number, value: Uint8Array): this {
    if (value.length) this.lengthDelimited(field, value);
    return this;
  }

  /** Embedded message — always written, even when empty, so a oneof case is set. */
  message(field: number, value: Uint8Array): this {
    this.lengthDelimited(field, value);
    return this;
  }

  private lengthDelimited(field: number, value: Uint8Array): void {
    this.tag(field, 2);
    this.varint(value.length);
    for (const b of value) this.bytes.push(b);
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

export type PbValue = number | Uint8Array;

/** Decoded message: field number → values in order (repeated fields keep all). */
export class PbMessage {
  constructor(readonly fields: Map<number, PbValue[]>) {}

  static decode(buf: Uint8Array): PbMessage {
    const fields = new Map<number, PbValue[]>();
    let at = 0;
    const varint = (): number => {
      // Keeps the low 32 bits, which is all these messages use.
      let lo = 0;
      let shift = 0;
      for (;;) {
        if (at >= buf.length) throw new Error('truncated varint');
        const b = buf[at++];
        if (shift < 32) lo |= (b & 0x7f) << shift;
        shift += 7;
        if (!(b & 0x80)) break;
        if (shift > 70) throw new Error('varint too long');
      }
      return lo >>> 0;
    };
    while (at < buf.length) {
      const key = varint();
      const field = key >>> 3;
      const wire = key & 7;
      let value: PbValue;
      if (wire === 0) value = varint();
      else if (wire === 2) {
        const len = varint();
        if (at + len > buf.length) throw new Error('truncated field');
        value = buf.slice(at, at + len);
        at += len;
      } else if (wire === 5) {
        if (at + 4 > buf.length) throw new Error('truncated field');
        value = new DataView(buf.buffer, buf.byteOffset + at, 4).getUint32(0, true);
        at += 4;
      } else if (wire === 1) {
        if (at + 8 > buf.length) throw new Error('truncated field');
        value = new DataView(buf.buffer, buf.byteOffset + at, 4).getUint32(0, true);
        at += 8;
      } else throw new Error(`unsupported wire type ${wire}`);
      const list = fields.get(field);
      if (list) list.push(value);
      else fields.set(field, [value]);
    }
    return new PbMessage(fields);
  }

  has(field: number): boolean {
    return this.fields.has(field);
  }

  /** uint32 / enum / bool; proto3 default 0 when absent. */
  uint(field: number): number {
    const v = this.fields.get(field)?.[0];
    return typeof v === 'number' ? v : 0;
  }

  /** int32 (e.g. RSSI). */
  int(field: number): number {
    return this.uint(field) | 0;
  }

  bytes(field: number): Uint8Array {
    const v = this.fields.get(field)?.[0];
    return v instanceof Uint8Array ? v : new Uint8Array(0);
  }

  message(field: number): PbMessage | null {
    const v = this.fields.get(field)?.[0];
    return v instanceof Uint8Array ? PbMessage.decode(v) : null;
  }

  messages(field: number): PbMessage[] {
    return (this.fields.get(field) ?? []).filter((v): v is Uint8Array => v instanceof Uint8Array).map((v) => PbMessage.decode(v));
  }
}
