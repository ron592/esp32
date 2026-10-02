import '@fontsource/assistant/400.css';
import '@fontsource/assistant/500.css';
import '@fontsource/assistant/600.css';
import '@fontsource/assistant/700.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createDemoConnector } from './sim/demo';
import { AppStore, type KeyValueStore } from './store/AppStore';
import { WebBluetoothConnector } from './transport/WebBluetoothTransport';
import { App } from './ui/App';
import './ui/styles.css';

function browserStorage(): KeyValueStore | null {
  try {
    localStorage.getItem('irrigation.probe');
    return localStorage;
  } catch {
    return null;
  }
}

// The only place where concrete transports are chosen. A native BLE adapter
// would be plugged in here in place of WebBluetoothConnector.
const demo = createDemoConnector();
const store = new AppStore({ ble: new WebBluetoothConnector(), demo }, browserStorage());

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App store={store} demo={demo} />
  </StrictMode>,
);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => undefined);
  });
}
