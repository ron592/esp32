// The UI and device logic only know these interfaces. HTTPS on the local
// network and the demo controller implement them.

/** Why a request got no answer. */
export type TransportFailure = 'timeout' | 'network';

export class TransportError extends Error {
  constructor(
    readonly kind: TransportFailure,
    detail?: string,
  ) {
    super(detail ? `${kind}: ${detail}` : kind);
    this.name = 'TransportError';
  }
}

/** Carries one JSON request to the controller and returns its JSON answer. */
export interface RpcTransport {
  /**
   * Rejects with TransportError when no answer arrived (the request may or may
   * not have been executed). Any answer from the controller resolves.
   */
  send(body: string, token: string | null, timeoutMs: number): Promise<string>;
}

export interface DeviceConnector {
  readonly kind: 'wifi' | 'demo';
  /** False when this page cannot reach a controller at all (see `unsupportedReason`). */
  isSupported(): boolean;
  /** Address shown to the user, e.g. "irrig-a1b2c3.local" or "192.168.1.57". */
  address(): string;
  transport(): RpcTransport;
}
