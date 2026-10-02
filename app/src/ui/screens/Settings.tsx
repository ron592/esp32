import { useState } from 'react';
import { timeZoneName, utcOffsetMin } from '../../domain/time';
import { PROTOCOL_VERSION } from '../../protocol/constants';
import { unsupportedReason } from '../../transport/HttpTransport';
import { useActions } from '../actions';
import { Chip, statusChip } from '../components';
import { deviceView, systemName, useApp, useNow } from '../ctx';
import { clockTime, uptimeLabel } from '../format';
import { LANG_NAMES, LANGS, type Lang } from '../i18n';

export const APP_VERSION = '2.0.0';

function offsetLabel(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  const mm = abs % 60;
  return `UTC${sign}${Math.floor(abs / 60)}${mm ? ':' + (mm < 10 ? '0' : '') + mm : ''}`;
}

export function Settings() {
  const { state, t, go, lang, setLang, toast, currentId, openDemoPanel } = useApp();
  const actions = useActions();
  const now = useNow();
  const [advanced, setAdvanced] = useState(false);
  const view = deviceView(state, currentId);
  const data = view.data;
  const reason = unsupportedReason();
  const secure = reason === null || view.saved?.demo === true;
  const net = state.net;
  const hasDemo = state.saved.some((d) => d.demo);

  // The controller clock keeps running between updates; show it advanced by the time since the last one.
  const clockMs = view.live && data?.state.clockMs != null ? data.state.clockMs + (now - data.state.receivedAt) : null;

  return (
    <div className="screen with-nav">
      <div className="page-head">
        <h1>{t.settings.title}</h1>
      </div>

      <div className="card pad flat">
        <div className="card-title">{t.settings.clock}</div>
        <div className="row">
          <span className="fill" style={{ fontSize: 15, color: 'var(--ink-2)' }}>
            {t.settings.controllerClock}
          </span>
          {!view.live ? (
            <Chip>{t.settings.clockUnknown}</Chip>
          ) : clockMs !== null ? (
            <Chip tone="ok">{t.settings.clockOk(clockTime(clockMs))}</Chip>
          ) : (
            <Chip tone="warn">{t.settings.clockInvalid}</Chip>
          )}
        </div>
        <hr className="rule" />
        <div className="kv lg">
          <span className="k">{t.settings.timezone}</span>
          <span className="v ltr">
            {timeZoneName()} · {offsetLabel(utcOffsetMin(now))}
          </span>
        </div>
        <button className="btn mt" disabled={!view.live} onClick={() => void actions.syncClock()}>
          {t.settings.syncNow}
        </button>
        <div className="hint">{t.settings.clockNote}</div>
      </div>

      <div className="card pad flat">
        <div className="card-title">{t.nav.systems}</div>
        {state.saved.map((saved) => {
          const chip = statusChip(deviceView(state, saved.deviceId), t);
          return (
            <div className="kv lg" key={saved.deviceId}>
              <span className="k">{systemName(saved, t)}</span>
              <span className="v row" style={{ gap: 6 }}>
                <span className={`dot ${chip.tone === 'idle' ? '' : chip.tone}`} />
                {chip.label}
              </span>
            </div>
          );
        })}
        <div className="kv lg">
          <span className="k">{t.settings.connection}</span>
          <span className="v" style={{ color: secure ? 'var(--ok-fg)' : 'var(--warn-fg)' }}>
            {secure ? t.settings.secureOk : t.settings.secureNo}
          </span>
        </div>
        {!secure && <div className="hint">{reason === 'insecure' ? t.compat.insecure : t.compat.body}</div>}
        <button className="btn mt" onClick={() => go({ name: 'pair' })}>
          {t.settings.addPhone}
        </button>
      </div>

      {view.live && net && (
        <div className="card pad flat">
          <div className="card-title">{t.settings.network}</div>
          <div className="kv lg">
            <span className="k">{t.settings.wifiName}</span>
            <span className="v ltr">{net.ssid || '—'}</span>
          </div>
          <div className="kv lg">
            <span className="k">{t.settings.signal}</span>
            <span className="v ltr num">{net.rssi ? `${net.rssi} dBm` : '—'}</span>
          </div>
          <div className="kv lg">
            <span className="k">{t.settings.hostName}</span>
            <span className="v ltr">{net.host ? `${net.host}.local` : '—'}</span>
          </div>
          <div className="kv lg">
            <span className="k">{t.settings.address}</span>
            <span className="v ltr">{net.ip || '—'}</span>
          </div>
          <div className="kv lg">
            <span className="k">{t.settings.certificate}</span>
            <span className="v">{net.exp ? t.settings.certValid(new Date(net.exp * 1000).toLocaleDateString(t.locale)) : '—'}</span>
          </div>
          <div className="kv lg">
            <span className="k">{t.settings.clockSourceLabel}</span>
            <span className="v">{t.settings.clockSource[net.ts] ?? '—'}</span>
          </div>
          <div className="hint">{t.settings.networkNote}</div>
        </div>
      )}

      <div className="card pad flat">
        <div className="card-title">{t.settings.language}</div>
        <div className="chips">
          {(Object.keys(LANGS) as Lang[]).map((code) => (
            <button
              key={code}
              className={`pick ${lang === code ? 'on' : ''}`}
              onClick={() => {
                setLang(code);
                toast('success', LANGS[code].toast.langChanged, 1800);
              }}
            >
              {LANG_NAMES[code]}
            </button>
          ))}
        </div>
      </div>

      <div className="card pad flat">
        <div className="card-title">{t.settings.demoTitle}</div>
        <div className="plain-text" style={{ fontSize: 14 }}>
          {t.settings.demoBody}
        </div>
        {hasDemo ? (
          <button className="btn mt" onClick={openDemoPanel}>
            {t.settings.demoOpen}
          </button>
        ) : (
          <button className="btn mt" onClick={() => go({ name: 'pair', demo: true })}>
            {t.settings.demoAdd}
          </button>
        )}
      </div>

      <div className="card pad flat">
        <button
          className="row"
          style={{ width: '100%', minHeight: 44, border: 0, background: 'transparent', padding: 0, textAlign: 'start' }}
          onClick={() => setAdvanced(!advanced)}
        >
          <span className="fill" style={{ fontSize: 15, fontWeight: 600, color: 'var(--ink-2)' }}>
            {t.settings.advanced}
          </span>
          <span style={{ fontSize: 14, color: 'var(--ink-3)' }}>{advanced ? t.settings.shut : t.settings.open}</span>
        </button>
        {advanced && (
          <>
            <hr className="rule" />
            <div className="kv lg">
              <span className="k">{t.settings.appVersion}</span>
              <span className="v ltr">{APP_VERSION}</span>
            </div>
            <div className="kv lg">
              <span className="k">{t.settings.protocol}</span>
              <span className="v ltr">{PROTOCOL_VERSION}</span>
            </div>
            {view.saved && (
              <>
                <div className="kv lg">
                  <span className="k">{t.sysEdit.model}</span>
                  <span className="v ltr">{view.saved.model || '—'}</span>
                </div>
                <div className="kv lg">
                  <span className="k">{t.sysEdit.firmware}</span>
                  <span className="v ltr">{view.saved.firmware || '—'}</span>
                </div>
              </>
            )}
            {data && (
              <div className="kv lg">
                <span className="k">{t.settings.schedulesUsed}</span>
                <span className="v ltr num">
                  {data.schedules.length} / {data.config.maxSchedules}
                </span>
              </div>
            )}
            {view.live && data && (
              <div className="kv lg">
                <span className="k">{t.settings.uptime}</span>
                <span className="v">{uptimeLabel(data.state.uptimeS + (now - data.state.receivedAt) / 1000, t)}</span>
              </div>
            )}
          </>
        )}
      </div>

      <div className="note sm" style={{ paddingTop: 16 }}>
        {t.settings.about}
      </div>
    </div>
  );
}
