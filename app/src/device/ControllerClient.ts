import { DEFAULT_FRAME_SIZE, MAX_FRAME_SIZE, type ErrorCode } from '../protocol/constants';
import { chunkMessage, Reassembler } from '../protocol/framing';
import type { WireEvent, WireResponse } from '../protocol/messages';
import type { Transport } from '../transport/Transport';

export class ControllerError extends Error {
  constructor(
    readonly code: ErrorCode,
    /** True when the controller may or may not have executed the command. */
    readonly outcomeUnknown: boolean,
    detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'ControllerError';
  }

  get detail(): string {
    const at = this.message.indexOf(': ');
    return at < 0 ? '' : this.message.slice(at + 2);
  }
}

export interface RequestOptions {
  timeoutMs?: number;
  /**
   * Extra attempts after a timeout. A retry re-sends the SAME command id, so
   * the controller answers from its duplicate cache instead of executing twice.
   */
  retries?: number;
}

interface Pending {
  bytes: Uint8Array;
  attemptsLeft: number;
  timeoutMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  resolve: (value: unknown) => void;
  reject: (err: ControllerError) => void;
}

const DEFAULT_TIMEOUT_MS = 6000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Request/response layer over a frame transport: command ids, acknowledgements,
 * timeouts, same-id retries and chunking. Knows nothing about Bluetooth or UI.
 */
export class ControllerClient {
  onEvent: ((event: WireEvent) => void) | null = null;
  onClosed: (() => void) | null = null;

  private nextId = 1 + Math.floor(Math.random() * 0x3fffffff);
  private seq = 0;
  private frameSize = DEFAULT_FRAME_SIZE;
  private pending = new Map<number, Pending>();
  private reassembler = new Reassembler();
  private sendChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private transport: Transport) {
    transport.onFrame = (frame) => this.handleFrame(frame);
    transport.onDisconnect = () => this.handleDisconnect();
  }

  get isOpen(): boolean {
    return !this.closed && this.transport.isConnected();
  }

  /** Called after `hello` with the MTU the controller negotiated. */
  setMtu(mtu: number): void {
    this.frameSize = Math.max(DEFAULT_FRAME_SIZE, Math.min(mtu - 3, MAX_FRAME_SIZE));
  }

  request<T>(op: string, args?: Record<string, unknown>, options: RequestOptions = {}): Promise<T> {
    if (!this.isOpen) return Promise.reject(new ControllerError('NOT_CONNECTED', false));
    const id = this.nextId++;
    const bytes = encoder.encode(JSON.stringify(args ? { id, op, a: args } : { id, op }));
    return new Promise<T>((resolve, reject) => {
      const entry: Pending = {
        bytes,
        attemptsLeft: 1 + (options.retries ?? 0),
        timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        timer: null,
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      this.pending.set(id, entry);
      this.attempt(id, entry);
    });
  }

  close(): void {
    if (this.closed) return;
    this.transport.disconnect();
    this.handleDisconnect();
  }

  private attempt(id: number, entry: Pending): void {
    entry.attemptsLeft--;
    entry.timer = setTimeout(() => {
      if (!this.pending.has(id)) return;
      if (entry.attemptsLeft > 0 && this.isOpen) {
        this.attempt(id, entry);
        return;
      }
      this.pending.delete(id);
      entry.reject(new ControllerError('TIMEOUT', true));
    }, entry.timeoutMs);
    this.send(entry.bytes).catch(() => {
      // A failed write means the link is going down; the disconnect handler
      // (or the timeout) settles the request.
    });
  }

  /** Frames of different messages must not interleave, so sends are chained. */
  private send(bytes: Uint8Array): Promise<void> {
    const run = async (): Promise<void> => {
      const seq = this.seq;
      this.seq = (this.seq + 1) & 0xff;
      for (const frame of chunkMessage(seq, bytes, this.frameSize)) {
        await this.transport.write(frame);
      }
    };
    const result = this.sendChain.then(run, run);
    this.sendChain = result.catch(() => undefined);
    return result;
  }

  private handleFrame(frame: Uint8Array): void {
    const message = this.reassembler.push(frame);
    if (!message) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(decoder.decode(message));
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    if ('ev' in parsed) {
      this.onEvent?.(parsed as WireEvent);
      return;
    }
    const response = parsed as WireResponse;
    const entry = this.pending.get(response.id);
    if (!entry) return; // late duplicate answer — already settled
    this.pending.delete(response.id);
    if (entry.timer) clearTimeout(entry.timer);
    if (response.ok) entry.resolve(response.r);
    else entry.reject(new ControllerError(response.e, false, response.m));
  }

  private handleDisconnect(): void {
    if (this.closed) return;
    this.closed = true;
    this.transport.onFrame = null;
    this.transport.onDisconnect = null;
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const entry of waiting) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new ControllerError('DISCONNECTED', true));
    }
    this.onClosed?.();
  }
}
