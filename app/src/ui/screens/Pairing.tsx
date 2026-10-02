import { useEffect, useState } from 'react';
import { Chip, Notice } from '../components';
import { errorText, fitBytes, useApp } from '../ctx';
import { CompatNotice } from './Home';

type Step = 'intro' | 'progress' | 'claim' | 'details' | 'done';
const ORDER: Step[] = ['intro', 'progress', 'claim', 'details', 'done'];

function phoneLabel(): string {
  const ua = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  const match = /Android [\d.]+; ([^)]+)\)/.exec(ua);
  return (match ? match[1] : 'web').slice(0, 24);
}

/** Add-device flow: choose a controller, connect, confirm ownership, name it. */
export function Pairing({ demo }: { demo?: boolean }) {
  const { store, state, t, back, tab, demo: demoConnector, setCurrentId } = useApp();
  const status = state.conn.status;
  const [step, setStep] = useState<Step>(status === 'needs-claim' ? 'claim' : 'intro');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [location, setLocation] = useState('');
  const [zones, setZones] = useState<string[]>([]);
  const [nameError, setNameError] = useState(false);
  const isDemo = demo || state.conn.demo;

  // The connection status drives the automatic steps.
  useEffect(() => {
    if (step === 'progress' && status === 'needs-claim') setStep('claim');
    if ((step === 'progress' || step === 'claim') && status === 'connected') {
      const saved = store.savedDevice(store.getState().conn.deviceId);
      const live = store.getState().live;
      setName(saved?.name ?? '');
      setLocation(saved?.location ?? '');
      setZones(live?.config.zoneNames ?? []);
      if (saved) setCurrentId(saved.deviceId);
      // A controller that was already set up on this phone needs no naming step.
      setStep(saved?.name ? 'done' : 'details');
    }
    // The link dropped while waiting for the pairing button. (A failure during
    // 'progress' is reported by search() itself.)
    if (step === 'claim' && status === 'idle') setStep('intro');
  }, [step, status, store, setCurrentId]);

  // While waiting for the pairing button, keep asking whether the window is open.
  useEffect(() => {
    if (step !== 'claim') return;
    const timer = setInterval(() => void store.refreshPairing().catch(() => undefined), 2000);
    return () => clearInterval(timer);
  }, [step, store]);

  const search = async (): Promise<void> => {
    setError('');
    setStep('progress');
    try {
      await store.pair(isDemo ? 'demo' : 'ble');
    } catch (err) {
      setError(errorText(err, t));
      setStep('intro');
    }
  };

  const claim = async (): Promise<void> => {
    setError('');
    setBusy(true);
    try {
      await store.claim(phoneLabel());
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setBusy(false);
    }
  };

  const saveDetails = async (): Promise<void> => {
    const deviceId = store.getState().conn.deviceId;
    if (!name.trim()) {
      setNameError(true);
      return;
    }
    if (!deviceId) return;
    setBusy(true);
    setError('');
    try {
      store.renameDevice(deviceId, name.trim(), location.trim());
      const current = store.getState().live?.config.zoneNames ?? [];
      for (let i = 0; i < zones.length; i++) {
        if (zones[i].trim() !== (current[i] ?? '')) await store.renameZone(i, zones[i].trim());
      }
      setStep('done');
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setBusy(false);
    }
  };

  const goBack = (): void => {
    if (step === 'progress' || step === 'claim') {
      store.disconnect();
      setStep('intro');
    } else {
      back();
    }
  };

  const index = ORDER.indexOf(step);
  const progress = [
    { label: t.pair.stepPicked, done: status !== 'idle', busy: status === 'idle' },
    { label: t.pair.stepLink, done: status === 'handshake' || status === 'needs-claim' || status === 'connected', busy: status === 'connecting' },
    { label: t.pair.stepHello, done: status === 'needs-claim' || status === 'connected', busy: status === 'handshake' && !state.conn.deviceId },
    { label: t.pair.stepAuth, done: status === 'connected', busy: status === 'handshake' && !!state.conn.deviceId },
  ];

  return (
    <div className="screen flow wiz">
      <div className="wiz-top">
        <button className="back" onClick={goBack} aria-label="back">
          <span>→</span>
        </button>
        <span className="count">{t.pair.counter(index + 1, ORDER.length)}</span>
      </div>
      <div className="wiz-dots">
        {ORDER.map((s, i) => (
          <span key={s} className={i <= index ? 'on' : ''} />
        ))}
      </div>

      {step === 'intro' && (
        <>
          <h2>{t.pair.introTitle}</h2>
          <p className="lead">{t.pair.introBody}</p>
          <div className="card flat steps">
            <div className="step">
              <span className="n">1</span>
              <span>{t.pair.intro1}</span>
            </div>
            <div className="step">
              <span className="n">2</span>
              <span>{t.pair.intro2}</span>
            </div>
            <div className="step">
              <span className="n">3</span>
              <span>
                {t.pair.intro3('')}
                <b className="ltr">Irrig-</b>
              </span>
            </div>
          </div>
          {!isDemo && (
            <div className="mt">
              <CompatNotice />
            </div>
          )}
          {isDemo && (
            <div className="mt">
              <Notice tone="info">{t.settings.demoBody}</Notice>
            </div>
          )}
        </>
      )}

      {step === 'progress' && (
        <>
          <h2>{t.pair.progressTitle}</h2>
          <p className="lead">{t.pair.progressBody}</p>
          <div>
            {progress.map((p) => (
              <div key={p.label} className={`progress ${p.done ? 'done' : p.busy ? 'busy' : ''}`}>
                <span className="g">{p.done ? '✓' : '·'}</span>
                <span>{p.label}</span>
              </div>
            ))}
          </div>
        </>
      )}

      {step === 'claim' && (
        <>
          <h2>{t.pair.claimTitle}</h2>
          <p className="lead">{t.pair.claimBody}</p>
          {state.conn.keyRejected && (
            <div style={{ marginBottom: 12 }}>
              <Notice>{t.pair.claimRejected}</Notice>
            </div>
          )}
          <div className="card flat">
            <Chip tone={state.conn.pairingOpen ? 'ok' : 'warn'} busy={!state.conn.pairingOpen}>
              {state.conn.pairingOpen ? t.pair.windowOpen : t.pair.windowClosed}
            </Chip>
            {isDemo && (
              <button
                className="btn mt"
                onClick={() => {
                  demoConnector.sim.pressPairButton();
                  void store.refreshPairing().catch(() => undefined);
                }}
              >
                {t.pair.demoPress}
              </button>
            )}
          </div>
        </>
      )}

      {step === 'details' && (
        <>
          <h2>{t.pair.detailsTitle}</h2>
          <p className="lead">{t.pair.detailsBody}</p>
          <div className="card flat">
            <label className="field-label">{t.pair.name}</label>
            <input
              className={`input ${nameError ? 'bad' : ''}`}
              value={name}
              maxLength={40}
              placeholder={t.pair.namePh}
              onChange={(e) => {
                setName(e.target.value);
                setNameError(false);
              }}
            />
            {nameError && <div className="field-err">{t.pair.nameRequired}</div>}
            <label className="field-label gap">{t.pair.location}</label>
            <input className="input" value={location} maxLength={40} placeholder={t.pair.locationPh} onChange={(e) => setLocation(e.target.value)} />
          </div>
          {zones.length > 0 && (
            <div className="card flat">
              <div className="field-label">{t.pair.zoneNames}</div>
              {zones.map((zone, i) => (
                <input
                  key={i}
                  className="input"
                  value={zone}
                  placeholder={t.zoneDefault(i + 1)}
                  onChange={(e) => setZones(zones.map((z, j) => (j === i ? fitBytes(e.target.value) : z)))}
                />
              ))}
              <div className="hint">{t.pair.zoneNamesNote(zones.length)}</div>
            </div>
          )}
        </>
      )}

      {step === 'done' && (
        <div className="done-art">
          <div className="ok">✓</div>
          <span className="h">{t.pair.doneTitle}</span>
          <span className="b">{t.pair.doneBody}</span>
        </div>
      )}

      {error && (
        <div className="mt">
          <Notice tone="err">{error}</Notice>
        </div>
      )}

      <div className="grow" />
      {step === 'intro' && (
        <button className="btn primary" onClick={() => void search()}>
          {isDemo ? t.pair.searchDemo : t.pair.search}
        </button>
      )}
      {step === 'progress' && (
        <button className="btn primary" disabled>
          {t.pair.waiting}
        </button>
      )}
      {step === 'claim' && (
        <button className="btn primary" disabled={busy} onClick={() => void claim()}>
          {t.pair.claim}
        </button>
      )}
      {step === 'details' && (
        <button className="btn primary" disabled={busy} onClick={() => void saveDetails()}>
          {t.pair.saveSystem}
        </button>
      )}
      {step === 'done' && (
        <button className="btn primary" onClick={() => tab({ name: 'home' })}>
          {t.pair.enter}
        </button>
      )}
    </div>
  );
}
