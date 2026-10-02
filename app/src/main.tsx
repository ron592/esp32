import '@fontsource/assistant/400.css';
import '@fontsource/assistant/500.css';
import '@fontsource/assistant/600.css';
import '@fontsource/assistant/700.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createDemoConnector } from './sim/demo';
import { AppStore, type KeyValueStore } from './store/AppStore';
import { LocalHttpsConnector } from './transport/HttpTransport';
import { App } from './ui/App';
import { detectSetupNetwork } from './ui/screens/Setup';
import './ui/styles.css';

function browserStorage(): KeyValueStore | null {
  try {
    localStorage.getItem('irrigation.probe');
    return localStorage;
  } catch {
    return null;
  }
}

/**
 * Wi-Fi setup hands the phone a one-time claim token in the address
 * (#claim=…). It is read once and removed from the address bar and history.
 */
function takeClaimCode(): string | null {
  const match = /(?:^#|&)claim=([0-9a-z]+)/i.exec(location.hash);
  if (!match) return null;
  history.replaceState(null, '', location.pathname + location.search);
  return match[1];
}

// The only place where concrete transports are chosen.
const demo = createDemoConnector();
const store = new AppStore({ wifi: new LocalHttpsConnector(), demo }, browserStorage());
store.setClaimCode(takeClaimCode());
document.addEventListener('visibilitychange', () => store.setVisible(document.visibilityState === 'visible'));

const root = createRoot(document.getElementById('root')!);
// Served by a controller in setup mode (http://192.168.4.1)? Then only the
// setup wizard runs; the regular app needs the controller's HTTPS address.
void detectSetupNetwork().then((setup) => {
  root.render(
    <StrictMode>
      <App store={store} demo={demo} setup={setup} />
    </StrictMode>,
  );
  if (!setup) void store.autoConnect();
});

if ('serviceWorker' in navigator && import.meta.env.PROD && window.isSecureContext) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => undefined);
  });
}
