import type { DeviceConnector, PickedDevice, Transport } from '../transport/Transport';
import { SimController, type SimNv, type SimStorage } from './SimController';

const NVS_KEY = 'irrigation.demo.nvs.v1';

class SimTransport implements Transport {
  onFrame: ((frame: Uint8Array) => void) | null = null;
  onDisconnect: (() => void) | null = null;
  private open = true;

  constructor(
    private sim: SimController,
    private latencyMs: number,
  ) {
    sim.connect();
    sim.onNotify = (frame) => this.later(() => this.open && this.onFrame?.(frame));
    sim.onLinkDrop = () => this.closed();
  }

  private later(fn: () => void): void {
    if (this.latencyMs > 0) setTimeout(fn, this.latencyMs);
    else queueMicrotask(fn);
  }

  write(frame: Uint8Array): Promise<void> {
    if (!this.open) return Promise.reject(new Error('not connected'));
    const copy = frame.slice();
    return new Promise((resolve) => {
      this.later(() => {
        if (this.open) this.sim.receiveFrame(copy);
        resolve();
      });
    });
  }

  isConnected(): boolean {
    return this.open;
  }

  disconnect(): void {
    if (!this.open) return;
    this.sim.disconnect();
    this.closed();
  }

  /** Link loss that neither side asked for (out of range). */
  dropLink(): void {
    this.disconnect();
  }

  private closed(): void {
    if (!this.open) return;
    this.open = false;
    this.sim.onNotify = null;
    this.sim.onLinkDrop = null;
    this.onDisconnect?.();
  }
}

/** Stands in for the Bluetooth chooser + GATT link, backed by a SimController. */
export class DemoConnector implements DeviceConnector {
  readonly kind = 'demo' as const;
  /** Simulates a controller that is switched off or out of range. */
  unreachable = false;
  private transport: SimTransport | null = null;

  constructor(
    readonly sim: SimController,
    private latencyMs = 70,
  ) {}

  isSupported(): boolean {
    return true;
  }

  async pick(): Promise<PickedDevice> {
    return {
      bleName: this.sim.hw.bleName,
      connect: () => this.connect(),
    };
  }

  private connect(): Promise<Transport> {
    return new Promise((resolve, reject) => {
      const finish = (): void => {
        if (this.unreachable) {
          reject(new Error('demo controller unreachable'));
          return;
        }
        this.transport?.disconnect();
        this.transport = new SimTransport(this.sim, this.latencyMs);
        resolve(this.transport);
      };
      if (this.latencyMs > 0) setTimeout(finish, this.latencyMs * 6);
      else queueMicrotask(finish);
    });
  }

  dropLink(): void {
    this.transport?.dropLink();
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
      bleName: 'Irrig-DEMO',
      model: 'demo',
      fw: '1.0.0-demo',
      zones: 3,
      maxConcurrent: 1,
      maxSchedules: 8,
      maxRunS: 3600,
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
