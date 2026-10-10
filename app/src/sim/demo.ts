import { TransportError, type DeviceConnector, type RpcTransport } from '../transport/Transport';
import { SimController, type SimNv, type SimStorage } from './SimController';

const NVS_KEY = 'irrigation.demo.nvs.v2';

/** Stands in for HTTPS over the home network, backed by a SimController. */
export class DemoConnector implements DeviceConnector, RpcTransport {
  readonly kind = 'demo' as const;
  /** Simulates a controller that is switched off or not on the network. */
  unreachable = false;
  private outageUntil = 0;

  constructor(
    readonly sim: SimController,
    private latencyMs = 70,
    private now: () => number = Date.now,
  ) {}

  isSupported(): boolean {
    return true;
  }

  address(): string {
    return `${this.sim.hw.host}.local`;
  }

  transport(): RpcTransport {
    return this;
  }

  /** The home router restarts: nothing reaches the controller for a while. */
  routerOutage(ms = 20000): void {
    this.outageUntil = this.now() + ms;
  }

  private reachable(): boolean {
    return !this.unreachable && this.now() >= this.outageUntil;
  }

  send(body: string, token: string | null, timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const lost = (): void => {
        // Nothing comes back: the browser gives up after its timeout.
        setTimeout(() => reject(new TransportError('timeout')), Math.max(0, timeoutMs - this.latencyMs));
      };
      this.later(() => {
        if (!this.reachable()) {
          lost();
          return;
        }
        const answer = this.sim.handleRpc(body, token);
        if (answer === null) {
          lost();
          return;
        }
        this.later(() => (this.reachable() ? resolve(answer) : lost()));
      });
    });
  }

  private later(fn: () => void): void {
    if (this.latencyMs > 0) setTimeout(fn, this.latencyMs);
    else queueMicrotask(fn);
  }
}

class LocalStorageNvs implements SimStorage {
  load(): SimNv | null {
    try {
      const raw = localStorage.getItem(NVS_KEY);
      return raw ? (JSON.parse(raw) as SimNv) : null;
    } catch {
      return null;
    }
  }
  save(nv: SimNv): void {
    try {
      localStorage.setItem(NVS_KEY, JSON.stringify(nv));
    } catch {
      // Demo data simply does not persist when storage is unavailable.
    }
  }
}

/** The demo controller: 3 zones, one valve at a time, two soil-moisture sensors. */
export function createDemoConnector(): DemoConnector {
  const storage = new LocalStorageNvs();
  const fresh = storage.load() === null;
  const sim = new SimController(
    {
      deviceId: 'DEMO01',
      host: 'irrig-demo01',
      setupCode: 'demo4demo4de',
      model: 'demo',
      fw: '2.0.0-demo',
      zones: 3,
      maxConcurrent: 1,
      maxSchedules: 8,
      maxRunS: 3600,
      valvePulseMs: 60,
      sensors: [
        { name: '', zone: 0 },
        { name: '', zone: 2 },
      ],
    },
    storage,
  );
  if (fresh) {
    sim.seed({
      zoneNames: ['ערוגות ורדים', 'עצי פרי', 'דשא קדמי'],
      schedules: [
        { id: 1, en: 1, z: 0, d: 0x7f, h: 6, m: 30, dur: 1200, n: 'השקיית בוקר' },
        { id: 2, en: 1, z: 1, d: 0b0010101, h: 17, m: 45, dur: 900, n: 'עצי פרי' },
      ],
      nextScheduleId: 3,
    });
  }
  sim.sensorModel = true;
  sim.start();
  return new DemoConnector(sim);
}
