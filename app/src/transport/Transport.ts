// The UI and device logic only know these interfaces. Web Bluetooth and the
// demo controller implement them today; a native BLE adapter can be added
// later by implementing the same two interfaces.

export interface Transport {
  /** Writes one frame and resolves once the peer has accepted it. */
  write(frame: Uint8Array): Promise<void>;
  onFrame: ((frame: Uint8Array) => void) | null;
  /** Fires once when the link drops, whether requested or not. */
  onDisconnect: (() => void) | null;
  isConnected(): boolean;
  disconnect(): void;
}

/** A controller the user picked; kept in memory so it can be reconnected. */
export interface PickedDevice {
  /** Advertised Bluetooth name. */
  readonly bleName: string;
  connect(): Promise<Transport>;
}

export interface DeviceConnector {
  readonly kind: 'ble' | 'demo';
  isSupported(): boolean;
  /**
   * Opens the device chooser. Must be called from a user gesture.
   * Rejects with ChooserCancelledError when the user closes the chooser.
   */
  pick(preferredName?: string): Promise<PickedDevice>;
}

export class ChooserCancelledError extends Error {
  constructor() {
    super('device chooser cancelled');
    this.name = 'ChooserCancelledError';
  }
}
