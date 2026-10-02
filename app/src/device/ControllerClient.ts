import { MAX_MESSAGE_SIZE, type ErrorCode } from '../protocol/constants';
import type { WireResponse } from '../protocol/messages';
import { TransportError, type RpcTransport } from '../transport/Transport';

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
   * Extra attempts after a lost answer. A retry re-sends the SAME command id
   * with the same session, so the controller answers from its duplicate cache
   * instead of executing twice.
   */
  retries?: number;
}

const DEFAULT_TIMEOUT_MS = 6000;
const RETRY_PAUSE_MS = 300;

/**
 * Request/response layer over the local network API: command ids,
 * acknowledgements, timeouts and same-id retries. Knows nothing about the UI.
 */
export class ControllerClient {
  /** Session token from `auth` / `claim`; sent as `Authorization: Bearer`. */
  token: string | null = null;

  private nextId = 1 + Math.floor(Math.random() * 0x3fffffff);
  private closed = false;

  constructor(private transport: RpcTransport) {}

  get isOpen(): boolean {
    return !this.closed;
  }

  async request<T>(op: string, args?: Record<string, unknown>, options: RequestOptions = {}): Promise<T> {
    if (this.closed) throw new ControllerError('NOT_CONNECTED', false);
    const id = this.nextId++;
    if (this.nextId > 0xfffffff0) this.nextId = 1;
    const body = JSON.stringify(args ? { id, op, a: args } : { id, op });
    if (body.length > MAX_MESSAGE_SIZE) throw new ControllerError('TOO_LARGE', false);
    const token = this.token;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let attemptsLeft = 1 + (options.retries ?? 0);
    for (;;) {
      attemptsLeft--;
      let text: string;
      try {
        text = await this.transport.send(body, token, timeoutMs);
      } catch (err) {
        if (this.closed) throw new ControllerError('DISCONNECTED', true);
        const kind = err instanceof TransportError ? err.kind : 'network';
        if (attemptsLeft > 0) {
          await new Promise((resolve) => setTimeout(resolve, RETRY_PAUSE_MS));
          if (!this.closed) continue;
        }
        // Nothing came back: the command may or may not have been executed.
        throw new ControllerError(kind === 'timeout' ? 'TIMEOUT' : 'UNREACHABLE', true);
      }
      if (this.closed) throw new ControllerError('DISCONNECTED', true);
      return this.parse<T>(id, text);
    }
  }

  /** Stops using this client; requests still in flight settle as DISCONNECTED. */
  close(): void {
    this.closed = true;
  }

  private parse<T>(id: number, text: string): T {
    let response: WireResponse;
    try {
      response = JSON.parse(text) as WireResponse;
    } catch {
      throw new ControllerError('PROTOCOL', true);
    }
    // id 0 = the controller could not read the request at all (not executed).
    if (response.id !== id && response.id !== 0) throw new ControllerError('PROTOCOL', true);
    if (response.ok) return response.r as T;
    throw new ControllerError(response.e, false, response.m);
  }
}
