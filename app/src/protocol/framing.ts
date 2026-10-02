import { FRAME_FLAG_LAST, FRAME_HEADER_SIZE, MAX_MESSAGE_SIZE } from './constants';

/**
 * Splits one message into BLE-sized frames.
 * Frame layout: [seq, chunkIndex, flags, ...payload]; the last frame has FRAME_FLAG_LAST.
 */
export function chunkMessage(seq: number, message: Uint8Array, frameSize: number): Uint8Array[] {
  const room = frameSize - FRAME_HEADER_SIZE;
  if (room < 1) throw new Error('frame size too small');
  if (message.length > MAX_MESSAGE_SIZE) throw new Error('message too large');
  const count = Math.max(1, Math.ceil(message.length / room));
  if (count > 256) throw new Error('message needs too many frames');
  const frames: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const part = message.subarray(i * room, (i + 1) * room);
    const frame = new Uint8Array(FRAME_HEADER_SIZE + part.length);
    frame[0] = seq & 0xff;
    frame[1] = i;
    frame[2] = i === count - 1 ? FRAME_FLAG_LAST : 0;
    frame.set(part, FRAME_HEADER_SIZE);
    frames.push(frame);
  }
  return frames;
}

/**
 * Rebuilds messages from frames. A frame with index 0 always starts a new
 * message; anything out of order discards the partial message.
 */
export class Reassembler {
  private seq = -1;
  private nextIndex = 0;
  private parts: Uint8Array[] = [];
  private size = 0;
  dropped = 0;

  push(frame: Uint8Array): Uint8Array | null {
    if (frame.length < FRAME_HEADER_SIZE) {
      this.reset(true);
      return null;
    }
    const seq = frame[0];
    const index = frame[1];
    const last = (frame[2] & FRAME_FLAG_LAST) !== 0;
    if (index === 0) {
      if (this.parts.length) this.dropped++;
      this.seq = seq;
      this.nextIndex = 0;
      this.parts = [];
      this.size = 0;
    } else if (seq !== this.seq || index !== this.nextIndex) {
      this.reset(true);
      return null;
    }
    const part = frame.subarray(FRAME_HEADER_SIZE);
    this.size += part.length;
    if (this.size > MAX_MESSAGE_SIZE) {
      this.reset(true);
      return null;
    }
    this.parts.push(part);
    this.nextIndex = index + 1;
    if (!last) return null;
    const out = new Uint8Array(this.size);
    let at = 0;
    for (const p of this.parts) {
      out.set(p, at);
      at += p.length;
    }
    this.reset(false);
    return out;
  }

  reset(countAsDrop = false): void {
    if (countAsDrop) this.dropped++;
    this.seq = -1;
    this.nextIndex = 0;
    this.parts = [];
    this.size = 0;
  }
}
