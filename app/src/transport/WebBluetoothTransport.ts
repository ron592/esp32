import { RX_UUID, SERVICE_UUID, TX_UUID } from '../protocol/constants';
import {
  ChooserCancelledError,
  type DeviceConnector,
  type PickedDevice,
  type Transport,
} from './Transport';

const CONNECT_TIMEOUT_MS = 15000;

export function isWebBluetoothAvailable(): boolean {
  return typeof navigator !== 'undefined' && !!navigator.bluetooth && window.isSecureContext;
}

class WebBluetoothTransport implements Transport {
  onFrame: ((frame: Uint8Array) => void) | null = null;
  onDisconnect: (() => void) | null = null;
  private open = true;

  constructor(
    private device: BluetoothDevice,
    private rx: BluetoothRemoteGATTCharacteristic,
    private tx: BluetoothRemoteGATTCharacteristic,
  ) {
    tx.addEventListener('characteristicvaluechanged', this.handleNotify);
    device.addEventListener('gattserverdisconnected', this.handleDisconnect);
  }

  private handleNotify = (): void => {
    const value = this.tx.value;
    if (!value) return;
    // Copy: the browser may reuse the underlying buffer for the next notification.
    const frame = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    this.onFrame?.(frame);
  };

  private handleDisconnect = (): void => {
    if (!this.open) return;
    this.open = false;
    this.tx.removeEventListener('characteristicvaluechanged', this.handleNotify);
    this.device.removeEventListener('gattserverdisconnected', this.handleDisconnect);
    this.onDisconnect?.();
  };

  async write(frame: Uint8Array): Promise<void> {
    if (!this.open) throw new Error('not connected');
    await this.rx.writeValueWithResponse(frame as unknown as BufferSource);
  }

  isConnected(): boolean {
    return this.open && !!this.device.gatt?.connected;
  }

  disconnect(): void {
    if (this.device.gatt?.connected) this.device.gatt.disconnect();
    else this.handleDisconnect();
  }
}

class BlePickedDevice implements PickedDevice {
  constructor(private device: BluetoothDevice) {}

  get bleName(): string {
    return this.device.name ?? '';
  }

  async connect(): Promise<Transport> {
    const gatt = this.device.gatt;
    if (!gatt) throw new Error('GATT is not available on this device');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        gatt.disconnect();
        reject(new Error('connect timeout'));
      }, CONNECT_TIMEOUT_MS);
    });
    try {
      return await Promise.race([this.open(gatt), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async open(gatt: BluetoothRemoteGATTServer): Promise<Transport> {
    const server = await gatt.connect();
    try {
      const service = await server.getPrimaryService(SERVICE_UUID);
      const rx = await service.getCharacteristic(RX_UUID);
      const tx = await service.getCharacteristic(TX_UUID);
      await tx.startNotifications();
      return new WebBluetoothTransport(this.device, rx, tx);
    } catch (err) {
      gatt.disconnect();
      throw err;
    }
  }
}

export class WebBluetoothConnector implements DeviceConnector {
  readonly kind = 'ble' as const;

  isSupported(): boolean {
    return isWebBluetoothAvailable();
  }

  async pick(preferredName?: string): Promise<PickedDevice> {
    const filter: BluetoothLEScanFilter = preferredName
      ? { services: [SERVICE_UUID], name: preferredName }
      : { services: [SERVICE_UUID] };
    try {
      const device = await navigator.bluetooth.requestDevice({ filters: [filter] });
      return new BlePickedDevice(device);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'NotFoundError') throw new ChooserCancelledError();
      throw err;
    }
  }
}
