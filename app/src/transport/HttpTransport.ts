import { RPC_PATH } from '../protocol/constants';
import { TransportError, type DeviceConnector, type RpcTransport } from './Transport';

/**
 * Why the page cannot talk to a controller, or null when it can.
 * The app is served by the controller itself over HTTPS, so the API is always
 * same-origin: no CORS, no mixed content, no public-to-private request.
 */
export function unsupportedReason(): 'insecure' | 'not-controller' | null {
  if (typeof window === 'undefined') return 'not-controller';
  // https:// from the controller (or http://localhost during development).
  if (!window.isSecureContext) return 'insecure';
  return null;
}

class HttpRpcTransport implements RpcTransport {
  constructor(private url: string) {}

  async send(body: string, token: string | null, timeoutMs: number): Promise<string> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetch(this.url, {
        method: 'POST',
        headers,
        body,
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: abort.signal,
      });
      // The controller answers every request it parsed with a JSON body,
      // errors included (401 for an expired session, 429 when locked out).
      const text = await res.text();
      if (!text.startsWith('{')) throw new TransportError('network', `HTTP ${res.status}`);
      return text;
    } catch (err) {
      if (err instanceof TransportError) throw err;
      throw new TransportError(abort.signal.aborted ? 'timeout' : 'network', String(err));
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The controller that served this page (HTTPS, same origin). */
export class LocalHttpsConnector implements DeviceConnector {
  readonly kind = 'wifi' as const;
  private rpc = new HttpRpcTransport(RPC_PATH);

  isSupported(): boolean {
    return unsupportedReason() === null;
  }

  address(): string {
    return typeof location === 'undefined' ? '' : location.host;
  }

  transport(): RpcTransport {
    return this.rpc;
  }
}
