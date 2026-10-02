import { useEffect, useMemo, useRef, useState } from 'react';
import { buildTimeSync } from '../../domain/time';
import { ProvSecurityError } from '../../provisioning/sec1';
import {
  HttpProvLink,
  isSupportedAuth,
  ProvClient,
  ProvError,
  type SetupInfo,
  type SetupResult,
  type WifiNetwork,
} from '../../provisioning/ProvClient';
import { SimProvisioner } from '../../sim/SimProvisioner';
import { Notice } from '../components';
import { useApp } from '../ctx';
import { LANG_NAMES, type Lang } from '../i18n';

/**
 * Is this page served by a controller in Wi-Fi setup mode? That is a plain
 * HTTP page on the controller's own access point, answering the provisioning
 * manager's `proto-ver` endpoint with this project's capability.
 */
export async function detectSetupNetwork(): Promise<boolean> {
  // The provisioning manager's access point always uses this address.
  if (typeof location === 'undefined' || location.protocol !== 'http:' || location.hostname !== SETUP_AP_ADDRESS) return false;
  try {
    const info = await new ProvClient(new HttpProvLink()).version();
    return info.irrig !== null;
  } catch {
    return false;
  }
}

export const SETUP_AP_ADDRESS = '192.168.4.1';

type Step = 'intro' | 'networks' | 'password' | 'joining' | 'joined' | 'closed';
const ORDER: Step[] = ['intro', 'networks', 'password', 'joining', 'joined'];
const JOIN_TIMEOUT_MS = 30000;

function bars(rssi: number): number {
  if (rssi >= -55) return 3;
  if (rssi >= -67) return 2;
  if (rssi >= -78) return 1;
  return 0;
}

function fingerprint(hex: string): string {
  return (hex.toUpperCase().match(/.{1,2}/g) ?? []).join(':');
}

const isIos = typeof navigator !== 'undefined' && /iPhone|iPad|iPod/.test(navigator.userAgent);

/** First-time Wi-Fi setup over the controller's temporary, password-protected access point. */
export function Setup({ demo }: { demo?: boolean }) {
  const { t, lang, setLang, store, demo: demoConnector, back, go } = useApp();
  const client = useMemo(() => new ProvClient(demo ? new SimProvisioner(demoConnector.sim) : new HttpProvLink()), [demo, demoConnector]);
  const [step, setStep] = useState<Step>('intro');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState<SetupInfo | null>(null);
  const [networks, setNetworks] = useState<WifiNetwork[] | null>(null);
  const [ssid, setSsid] = useState('');
  const [hidden, setHidden] = useState(false);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [result, setResult] = useState<SetupResult | null>(null);
  const setupCode = useRef('');
  const other: Lang = lang === 'he' ? 'en' : 'he';

  // Never keep the Wi-Fi password longer than needed.
  useEffect(() => () => setPassword(''), []);

  const failText = (err: unknown): string => {
    if (err instanceof ProvSecurityError) return err.reason === 'bad-pop' ? t.setup.badCode : t.setup.unreachable;
    if (err instanceof ProvError && err.code === 'unreachable') return t.setup.unreachable;
    return t.setup.unreachable;
  };

  /** A broken encrypted session (timeout, controller restarted) is re-established with the same code. */
  const secured = async <T,>(run: () => Promise<T>): Promise<T> => {
    if (!client.secured) await client.connect(setupCode.current);
    try {
      return await run();
    } catch (err) {
      if (err instanceof ProvError && err.code === 'unreachable') {
        await client.connect(setupCode.current);
        return run();
      }
      throw err;
    }
  };

  const scan = async (): Promise<void> => {
    setBusy(true);
    setError('');
    setNetworks(null);
    try {
      setNetworks(await secured(() => client.scan()));
    } catch (err) {
      setError(failText(err));
      setNetworks([]);
    } finally {
      setBusy(false);
    }
  };

  const connect = async (): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      setupCode.current = code.replace(/[\s-]/g, '');
      await client.connect(setupCode.current);
      setInfo(await client.custom<SetupInfo>({ op: 'info' }).catch(() => null));
      setStep('networks');
      setBusy(false);
      await scan();
    } catch (err) {
      setError(failText(err));
      setBusy(false);
    }
  };

  const pick = (network: WifiNetwork | null): void => {
    setError('');
    setHidden(network === null);
    setSsid(network?.ssid ?? '');
    setPassword('');
    setStep('password');
  };

  const join = async (): Promise<void> => {
    setBusy(true);
    setError('');
    setStep('joining');
    try {
      await secured(() => client.join(new TextEncoder().encode(ssid), password));
      const until = Date.now() + JOIN_TIMEOUT_MS;
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        let status;
        try {
          status = await secured(() => client.status());
        } catch (err) {
          // When the controller joins the router its access point may move to
          // the router's channel; the phone reconnects to it within seconds.
          if (Date.now() > until) throw err;
          continue;
        }
        if (status.state === 'connected') break;
        if (status.state === 'failed') {
          setError(status.reason === 'auth' ? t.setup.failAuth : t.setup.failNotFound);
          setStep('password');
          return;
        }
        if (Date.now() > until) {
          setError(t.setup.failTimeout);
          setStep('password');
          return;
        }
      }
      setPassword('');
      // Hands the phone's time to the controller, which also issues its
      // certificate for the new address and opens the pairing window.
      const sync = buildTimeSync(Date.now());
      setResult(await secured(() => client.custom<SetupResult>({ op: 'finish', t: sync.epochS, off: sync.utcOffsetMin, tr: sync.transitions })));
      setStep('joined');
    } catch (err) {
      setError(failText(err));
      setStep('password');
    } finally {
      setBusy(false);
    }
  };

  const finish = async (): Promise<void> => {
    await secured(() => client.custom({ op: 'close' })).catch(() => undefined);
    setStep('closed');
  };

  const continueDemo = (): void => {
    if (!result) return;
    store.setClaimCode(result.tok);
    go({ name: 'pair', demo: true });
  };

  const index = Math.max(0, ORDER.indexOf(step === 'closed' ? 'joined' : step));
  const homeLink = result ? `https://${result.host}.local/#claim=${result.tok}` : '';
  const ipLink = result ? `https://${result.ip}/#claim=${result.tok}` : '';

  return (
    <div className="screen flow wiz">
      <div className="wiz-top">
        {demo ? (
          <button className="back" onClick={back} aria-label="back">
            <span>→</span>
          </button>
        ) : (
          <button className="text-btn" onClick={() => setLang(other)}>
            {LANG_NAMES[other]}
          </button>
        )}
        <span className="count">{t.setup.counter(index + 1, ORDER.length)}</span>
      </div>
      <div className="wiz-dots">
        {ORDER.map((s, i) => (
          <span key={s} className={i <= index ? 'on' : ''} />
        ))}
      </div>

      {step === 'intro' && (
        <>
          <h2>{t.setup.title}</h2>
          <p className="lead">{t.setup.introBody}</p>
          <div className="card flat">
            <label className="field-label" htmlFor="setup-pop">
              {t.setup.code}
            </label>
            <input
              id="setup-pop"
              className="input ltr"
              value={code}
              maxLength={20}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              placeholder={t.pair.codePh}
              onChange={(e) => setCode(e.target.value)}
            />
            <div className="hint">{t.setup.codeHint}</div>
            {demo && <div className="hint">{t.pair.demoCode(demoConnector.sim.hw.setupCode)}</div>}
          </div>
          <Notice tone="info">{t.setup.androidTip}</Notice>
          {!demo && (
            <div className="card pad flat mt">
              <div className="card-title">{t.setup.addPhoneTitle}</div>
              <div className="plain-text" style={{ fontSize: 14 }}>
                {t.setup.addPhoneBody}
              </div>
              <a className="btn mt" href="/ca.crt" download>
                {t.setup.certDownload}
              </a>
              <div className="hint">{isIos ? t.setup.certIos : t.setup.certAndroid}</div>
            </div>
          )}
        </>
      )}

      {step === 'networks' && (
        <>
          <h2>{t.setup.networksTitle}</h2>
          <p className="lead">{t.setup.networksBody}</p>
          {networks === null && (
            <div className="progress busy">
              <span className="g">·</span>
              <span>{t.setup.scanning}</span>
            </div>
          )}
          {networks?.length === 0 && !error && <Notice>{t.setup.noNetworks}</Notice>}
          {networks?.map((n) => {
            const ok = isSupportedAuth(n.auth);
            return (
              <button key={n.ssid} className="list-btn" disabled={!ok} onClick={() => pick(n)} style={ok ? undefined : { opacity: 0.55 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="t1">
                    <bdi>{n.ssid}</bdi>
                  </div>
                  <div className="t2">{ok ? t.setup.signal[bars(n.rssi)] : t.setup.weakAuth}</div>
                </div>
                <span className="chev">‹</span>
              </button>
            );
          })}
          {networks && (
            <button className="list-btn" onClick={() => pick(null)}>
              <div style={{ flex: 1 }}>
                <div className="t1">{t.setup.hidden}</div>
              </div>
              <span className="chev">‹</span>
            </button>
          )}
        </>
      )}

      {(step === 'password' || step === 'joining') && (
        <>
          <h2>{step === 'joining' ? t.setup.joiningTitle : t.setup.passwordTitle(ssid || '…')}</h2>
          <p className="lead">{step === 'joining' ? t.setup.joiningBody : t.setup.passwordBody}</p>
          {step === 'password' && (
            <div className="card flat">
              {hidden && (
                <>
                  <label className="field-label" htmlFor="setup-ssid">
                    {t.setup.ssid}
                  </label>
                  <input id="setup-ssid" className="input ltr" value={ssid} maxLength={32} autoCapitalize="none" autoCorrect="off" onChange={(e) => setSsid(e.target.value)} />
                </>
              )}
              <label className={`field-label ${hidden ? 'gap' : ''}`} htmlFor="setup-pass">
                {t.setup.password}
              </label>
              <div className="row" style={{ gap: 8 }}>
                <input
                  id="setup-pass"
                  className="input ltr fill"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  maxLength={63}
                  autoCapitalize="none"
                  autoCorrect="off"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setPassword(e.target.value)}
                />
                <button className="small-btn" onClick={() => setShowPassword(!showPassword)}>
                  {showPassword ? t.setup.hide : t.setup.show}
                </button>
              </div>
            </div>
          )}
          {step === 'joining' && (
            <div className="progress busy">
              <span className="g">·</span>
              <span>{t.setup.joiningTitle}</span>
            </div>
          )}
        </>
      )}

      {(step === 'joined' || step === 'closed') && result && (
        <>
          <h2>{t.setup.joinedTitle}</h2>
          <p className="lead">{t.setup.joinedBody(ssid)}</p>
          <div className="card pad flat">
            <div className="card-title">{t.setup.certTitle}</div>
            <div className="plain-text" style={{ fontSize: 14 }}>
              {t.setup.certBody}
            </div>
            {!demo && (
              <a className="btn mt" href="/ca.crt" download={`${result.host}-ca.crt`}>
                {t.setup.certDownload}
              </a>
            )}
            <div className="hint">{t.setup.certFingerprint}</div>
            <div className="hint ltr" style={{ fontFamily: 'monospace', wordBreak: 'break-all' }}>
              {fingerprint(result.ca)}
            </div>
            <div className="hint">{isIos ? t.setup.certIos : t.setup.certAndroid}</div>
            <div className="hint">{isIos ? t.setup.certAndroid : t.setup.certIos}</div>
          </div>
          <div className="card pad flat">
            <div className="card-title">{t.setup.backTitle}</div>
            <div className="plain-text" style={{ fontSize: 14 }}>
              {t.setup.backBody(ssid)}
            </div>
          </div>
          <div className="card pad flat">
            <div className="card-title">{t.setup.openTitle}</div>
            <div className="plain-text" style={{ fontSize: 14 }}>
              {t.setup.openBody}
            </div>
            {demo ? (
              <button className="btn primary mt" onClick={continueDemo}>
                {t.setup.openHost(`${result.host}.local`)}
              </button>
            ) : (
              <>
                <a className="btn primary mt ltr" href={homeLink}>
                  {t.setup.openHost(`${result.host}.local`)}
                </a>
                <a className="btn mt-s ltr" href={ipLink}>
                  {t.setup.openIp(result.ip)}
                </a>
              </>
            )}
            <div className="hint">{t.setup.openNote}</div>
          </div>
          {step === 'closed' && <Notice tone="info">{t.setup.finished}</Notice>}
        </>
      )}

      {info && step !== 'joined' && step !== 'closed' && (
        <div className="hint" style={{ marginTop: 10 }}>
          <bdi>
            {info.host} · {info.fw}
          </bdi>
          {info.lastIp && <> · {t.setup.lastIp(info.lastIp)}</>}
        </div>
      )}

      {error && (
        <div className="mt">
          <Notice tone="err">{error}</Notice>
        </div>
      )}

      <div className="grow" />
      {step === 'intro' && (
        <button className="btn primary" disabled={busy || code.replace(/[\s-]/g, '').length < 8} onClick={() => void connect()}>
          {busy ? t.setup.securing : t.setup.secure}
        </button>
      )}
      {step === 'networks' && (
        <button className="btn" disabled={busy} onClick={() => void scan()}>
          {busy ? t.setup.scanning : t.setup.rescan}
        </button>
      )}
      {step === 'password' && (
        <>
          <button className="btn primary" disabled={busy || !ssid || password.length < 8} onClick={() => void join()}>
            {t.setup.join}
          </button>
          <button className="btn plain mt-s" onClick={() => setStep('networks')}>
            {t.common.cancel}
          </button>
        </>
      )}
      {step === 'joining' && (
        <button className="btn primary" disabled>
          {t.pair.waiting}
        </button>
      )}
      {step === 'joined' && (
        <button className="btn" onClick={() => void finish()}>
          {t.setup.finish}
        </button>
      )}
    </div>
  );
}
