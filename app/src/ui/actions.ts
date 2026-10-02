import { ControllerError } from '../device/ControllerClient';
import { deviceView, errorText, systemName, useApp } from './ctx';

/** Device actions with their user feedback, shared by several screens. */
export function useActions() {
  const { store, t, toast, go, setCurrentId } = useApp();
  const maxConcurrent = (): number => store.getState().live?.config.maxConcurrent ?? 1;

  return {
    async connect(deviceId: string): Promise<void> {
      setCurrentId(deviceId);
      toast('loading', t.status.connecting + '…');
      try {
        await store.connectSaved(deviceId);
        const state = store.getState();
        if (state.conn.status === 'needs-claim') {
          toast('warn', t.status.noteNeedsPairing, 4200);
          go({ name: 'pair', demo: state.conn.demo });
        } else {
          toast('success', t.toast.connected(systemName(deviceView(state, deviceId).saved, t)), 2400);
        }
      } catch (err) {
        const text = errorText(err, t);
        if (text) toast('error', text, 4600);
        else toast('warn', '', 1);
      }
    },

    disconnect(): void {
      store.disconnect();
      toast('warn', t.toast.disconnected, 3000);
    },

    async startZone(zone: number, name: string, minutes: number): Promise<void> {
      try {
        await store.startZone(zone, minutes * 60);
        toast('success', t.toast.started(name, minutes), 2800);
      } catch (err) {
        toast('error', errorText(err, t, maxConcurrent()), 4600);
      }
    },

    async stopZone(zone: number, name: string): Promise<void> {
      try {
        await store.stopZone(zone);
        toast('success', t.toast.stopped(name), 2600);
      } catch (err) {
        toast('error', errorText(err, t, maxConcurrent()), 4600);
      }
    },

    async stopAll(): Promise<void> {
      try {
        await store.stopAll();
        toast('success', t.toast.stoppedAll, 2600);
      } catch (err) {
        const notSent = err instanceof ControllerError && err.code === 'NOT_CONNECTED';
        toast('error', notSent ? t.cmdError.NOT_CONNECTED : t.toast.stopAllFailed, 6000);
      }
    },

    async syncClock(): Promise<void> {
      toast('loading', t.settings.syncing);
      try {
        await store.syncClock();
        toast('success', t.settings.synced, 2600);
      } catch (err) {
        toast('error', errorText(err, t), 4200);
      }
    },

    async refreshState(): Promise<void> {
      try {
        await store.refreshState();
        toast('success', t.toast.stateRead, 2200);
      } catch (err) {
        toast('error', errorText(err, t), 4200);
      }
    },
  };
}
