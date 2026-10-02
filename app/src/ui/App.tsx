import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { DemoConnector } from '../sim/demo';
import type { AppStore } from '../store/AppStore';
import { NavBar, Sheet } from './components';
import { Ctx, TAB_ROUTES, useApp, type AppCtx, type ConfirmOptions, type Route, type ToastKind } from './ctx';
import { LANGS, type Lang } from './i18n';
import { AutoForm } from './screens/AutoForm';
import { Home, Welcome } from './screens/Home';
import { Pairing } from './screens/Pairing';
import { ScheduleForm, Schedules } from './screens/Schedules';
import { Settings } from './screens/Settings';
import { Setup } from './screens/Setup';
import { SystemDetail } from './screens/SystemDetail';
import { SystemEdit, Systems } from './screens/Systems';

const LANG_KEY = 'irrigation.lang';
const CURRENT_KEY = 'irrigation.current';

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Preference just won't persist.
  }
}

interface Toast {
  kind: ToastKind;
  text: string;
}

interface Dialog extends ConfirmOptions {
  resolve: (value: boolean | string | null) => void;
}

/**
 * `setup`: the page is served by a controller in Wi-Fi setup mode (plain HTTP
 * on its temporary access point); only the setup wizard is shown then.
 */
export function App({ store, demo, setup = false }: { store: AppStore; demo: DemoConnector; setup?: boolean }) {
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const [lang, setLangState] = useState<Lang>(() => (readStored(LANG_KEY) === 'en' ? 'en' : 'he'));
  // Arriving from Wi-Fi setup with a claim token opens the registration flow directly.
  const [stack, setStack] = useState<Route[]>(() => (state.conn.claimCode ? [{ name: 'home' }, { name: 'pair' }] : [{ name: 'home' }]));
  const [toast, setToast] = useState<Toast | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [dialogInput, setDialogInput] = useState('');
  const [demoPanel, setDemoPanel] = useState(false);
  const [storedCurrent, setStoredCurrent] = useState<string | null>(() => readStored(CURRENT_KEY));
  const depth = useRef(0);
  const skipPop = useRef(false);
  const toastTimer = useRef<ReturnType<typeof setTimeout>>();
  const t = LANGS[lang];

  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = t.dir;
    document.title = t.appName;
  }, [lang, t]);

  // Android back button / browser back closes the top screen.
  useEffect(() => {
    const onPop = (): void => {
      if (skipPop.current) {
        skipPop.current = false;
        return;
      }
      depth.current = Math.max(0, depth.current - 1);
      setStack((s) => (s.length > 1 ? s.slice(0, -1) : s));
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const go = useCallback((route: Route) => {
    history.pushState({ depth: depth.current + 1 }, '');
    depth.current++;
    setStack((s) => [...s, route]);
  }, []);

  const back = useCallback(() => {
    if (depth.current > 0) history.back();
    else setStack((s) => (s.length > 1 ? s.slice(0, -1) : s));
  }, []);

  const tab = useCallback((route: Route) => {
    if (depth.current > 0) {
      skipPop.current = true;
      history.go(-depth.current);
      depth.current = 0;
    }
    setStack([route]);
  }, []);

  const showToast = useCallback((kind: ToastKind, text: string, ms?: number) => {
    clearTimeout(toastTimer.current);
    setToast(text ? { kind, text } : null);
    if (ms) toastTimer.current = setTimeout(() => setToast(null), ms);
  }, []);

  const confirm = useCallback((options: ConfirmOptions) => {
    setDialogInput(options.input ?? '');
    return new Promise<boolean | string | null>((resolve) => setDialog({ ...options, resolve }));
  }, []);

  const setLang = useCallback((next: Lang) => {
    setLangState(next);
    writeStored(LANG_KEY, next);
  }, []);

  const setCurrentId = useCallback((id: string) => {
    setStoredCurrent(id);
    writeStored(CURRENT_KEY, id);
  }, []);

  // Which controller the screens show: the connected one, else the last one used.
  const saved = state.saved;
  const currentId =
    (state.conn.status !== 'idle' && state.conn.deviceId && saved.some((d) => d.deviceId === state.conn.deviceId) && state.conn.deviceId) ||
    (saved.some((d) => d.deviceId === storedCurrent) ? storedCurrent : (saved[0]?.deviceId ?? null));

  const route = stack[stack.length - 1];
  const ctx = useMemo<AppCtx>(
    () => ({
      store,
      state,
      demo,
      t,
      lang,
      setLang,
      route,
      go,
      tab,
      back,
      toast: showToast,
      confirm,
      openDemoPanel: () => setDemoPanel(true),
      currentId,
      setCurrentId,
    }),
    [store, state, demo, t, lang, setLang, route, go, tab, back, showToast, confirm, currentId, setCurrentId],
  );

  const isTab = (TAB_ROUTES as readonly string[]).includes(route.name);
  const welcome = route.name === 'home' && saved.length === 0;
  const showNav = isTab && !welcome;
  const current = saved.find((d) => d.deviceId === currentId);
  const demoActive =
    route.name === 'setup' || (state.conn.demo && state.conn.status !== 'idle') ? true : !!current?.demo && route.name !== 'pair';

  const closeDialog = (value: boolean | string | null): void => {
    dialog?.resolve(value);
    setDialog(null);
  };

  let screen: JSX.Element;
  if (setup) {
    return (
      <Ctx.Provider value={ctx}>
        <div className="app" dir={t.dir}>
          <Setup />
        </div>
      </Ctx.Provider>
    );
  }
  switch (route.name) {
    case 'home':
      screen = welcome ? <Welcome /> : <Home />;
      break;
    case 'systems':
      screen = <Systems />;
      break;
    case 'schedules':
      screen = <Schedules />;
      break;
    case 'settings':
      screen = <Settings />;
      break;
    case 'pair':
      screen = <Pairing demo={route.demo} />;
      break;
    case 'setup':
      screen = <Setup demo={route.demo} />;
      break;
    case 'system':
      screen = <SystemDetail id={route.id} />;
      break;
    case 'sysedit':
      screen = <SystemEdit id={route.id} />;
      break;
    case 'schedule':
      screen = <ScheduleForm scheduleId={route.scheduleId} zone={route.zone} />;
      break;
    case 'auto':
      screen = <AutoForm zone={route.zone} />;
      break;
  }

  return (
    <Ctx.Provider value={ctx}>
      <div className="app" dir={t.dir}>
        {demoActive && (
          <div className="demo-bar" role="status">
            <span>{t.demo.banner}</span>
            <button onClick={() => setDemoPanel(true)}>{t.demo.scenarios}</button>
          </div>
        )}
        {screen}
        {showNav && <NavBar />}

        {toast && (
          <div className={`toast ${showNav ? 'above-nav' : ''}`} role="status" aria-live="polite">
            <div className={`box ${toast.kind}`}>
              {toast.kind === 'loading' ? <span className="spinner lg" /> : <span className="glyph">{toast.kind === 'success' ? '✓' : '!'}</span>}
              <span className="text">{toast.text}</span>
            </div>
          </div>
        )}

        {demoPanel && (
          <DemoPanel
            demo={demo}
            onClose={() => setDemoPanel(false)}
            onSetup={() => {
              setDemoPanel(false);
              go({ name: 'setup', demo: true });
            }}
          />
        )}

        {dialog && (
          <div className="overlay center">
            <button className="scrim" aria-label="close" onClick={() => closeDialog(dialog.input !== undefined ? null : false)} />
            <div className="dialog" role="alertdialog" aria-modal="true">
              <div className="h">{dialog.title}</div>
              <div className="b">{dialog.body}</div>
              {dialog.input !== undefined && (
                <input className="input" autoFocus value={dialogInput} maxLength={40} onChange={(e) => setDialogInput(e.target.value)} />
              )}
              <div className="actions">
                {dialog.cancel !== '' && (
                  <button onClick={() => closeDialog(dialog.input !== undefined ? null : false)}>{dialog.cancel ?? t.common.cancel}</button>
                )}
                <button
                  className={`ok ${dialog.tone === 'danger' ? 'red' : dialog.tone === 'warn' ? 'amber' : ''}`}
                  onClick={() => closeDialog(dialog.input !== undefined ? dialogInput : true)}
                >
                  {dialog.ok}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </Ctx.Provider>
  );
}

/** Fault scenarios for the simulated controller (demo mode only). */
function DemoPanel({ demo, onClose, onSetup }: { demo: DemoConnector; onClose: () => void; onSetup: () => void }) {
  const { t, toast } = useApp();
  const [unreachable, setUnreachable] = useState(demo.unreachable);
  const armed = (action: () => void) => () => {
    action();
    toast('warn', t.demo.armed, 1800);
    onClose();
  };
  return (
    <Sheet title={t.demo.title} onClose={onClose}>
      <div className="hint" style={{ padding: '0 4px 8px', marginTop: 0 }}>
        {t.demo.body}
      </div>
      <button className="item" onClick={armed(() => demo.routerOutage())}>
        {t.demo.dropLink}
      </button>
      <button
        className="item"
        onClick={() => {
          demo.unreachable = !demo.unreachable;
          setUnreachable(demo.unreachable);
        }}
      >
        {t.demo.unreachable}: {unreachable ? t.common.on : t.common.off}
      </button>
      <button className="item" onClick={armed(() => (demo.sim.dropResponses = 1))}>
        {t.demo.loseAnswer}
      </button>
      <button className="item" onClick={armed(() => (demo.sim.ignoreRequests = 1))}>
        {t.demo.loseCommand}
      </button>
      <button className="item" onClick={armed(() => demo.sim.setSensor(0, null))}>
        {t.demo.sensorUnplug}
      </button>
      <button className="item" onClick={armed(() => demo.sim.setSensor(0, 20))}>
        {t.demo.sensorDry}
      </button>
      <button className="item" onClick={armed(() => demo.sim.setSensor(0, 60))}>
        {t.demo.sensorWet}
      </button>
      <button className="item" onClick={armed(() => demo.sim.powerCycle())}>
        {t.demo.powerCycle}
      </button>
      <button className="item" onClick={armed(() => demo.sim.pressPairButton())}>
        {t.demo.pairButton}
      </button>
      <button className="item" onClick={armed(() => demo.sim.expireSessions())}>
        {t.demo.sessionExpire}
      </button>
      <button className="item" onClick={onSetup}>
        {t.demo.setupDemo}
      </button>
      <button className="btn plain mt-s" onClick={onClose}>
        {t.common.close}
      </button>
    </Sheet>
  );
}
