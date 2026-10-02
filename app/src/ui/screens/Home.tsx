import { AutoStatus } from '../../protocol/constants';
import { unsupportedReason } from '../../transport/HttpTransport';
import { useActions } from '../actions';
import { Notice, statusChip } from '../components';
import { deviceView, systemName, useApp, useNow, zoneName } from '../ctx';
import { clockTime, countdown, hhmm, joinList, todayLabel, whenLabel } from '../format';
import { LANG_NAMES, type Lang } from '../i18n';
import { remainingNow, SensorsCard, sourceLabel } from './parts';

/** Shown when this page was not served by a controller over HTTPS. */
export function CompatNotice() {
  const { t } = useApp();
  const reason = unsupportedReason();
  if (!reason) return null;
  return (
    <Notice title={t.compat.title}>
      {reason === 'insecure' ? t.compat.insecure : t.compat.body} {t.compat.demoHint}
    </Notice>
  );
}

/** First screen when no controller is saved yet. */
export function Welcome() {
  const { t, go, lang, setLang } = useApp();
  const other: Lang = lang === 'he' ? 'en' : 'he';
  return (
    <div className="screen flow welcome">
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <button className="text-btn" onClick={() => setLang(other)}>
          {LANG_NAMES[other]}
        </button>
      </div>
      <div className="logo">
        <i />
      </div>
      <h1>{t.welcome.title}</h1>
      <p className="lead">{t.welcome.body}</p>
      <CompatNotice />
      <button className="btn primary mt" onClick={() => go({ name: 'pair' })}>
        {t.welcome.connect}
      </button>
      <button className="btn ghost mt-s" onClick={() => go({ name: 'pair', demo: true })}>
        {t.welcome.demo}
      </button>
      <p className="hint" style={{ marginTop: 14 }}>
        {t.welcome.setupHint}
      </p>
      <div className="grow" />
      <p className="foot-note">{t.welcome.foot}</p>
    </div>
  );
}

export function Home() {
  const { state, t, go, tab, currentId, setCurrentId } = useApp();
  const actions = useActions();
  const now = useNow();
  const view = deviceView(state, currentId);
  const data = view.data;
  const name = systemName(view.saved, t);
  const today = new Date(now);

  const active = view.live && data ? data.state.zones.map((z, i) => ({ z, i })).filter((x) => x.z.on) : [];
  const clockFault = view.live && !!data?.state.faults.includes('TIME');
  const autoFaults = view.live && data ? data.state.auto.map((a, i) => ({ a, i })).filter((x) => x.a === AutoStatus.SensorFault) : [];

  const next = view.live && data?.state.next ? data.state.next : null;
  const nextSchedule = next ? data!.schedules.find((s) => s.id === next.scheduleId) : undefined;

  return (
    <div className="screen with-nav">
      <div className="home-head">
        <div className="date">{todayLabel(today, t)}</div>
        <h1>{t.home.title}</h1>
      </div>

      <div className="tiles">
        <div className="tile">
          <div className="lab">
            <span className="dot ok" />
            {t.home.tileConnected}
          </div>
          <div className="val num">{state.conn.status === 'connected' ? 1 : 0}</div>
        </div>
        <div className="tile">
          <div className="lab">
            <span className="dot" />
            {t.home.tileSaved}
          </div>
          <div className="val num">{state.saved.length}</div>
        </div>
        <div className="tile">
          <div className="lab">
            <span className="dot pri" />
            {t.home.tileOpen}
          </div>
          <div className="val num">{view.live ? active.length : '—'}</div>
        </div>
      </div>

      <div className="stack mt">
        {state.conn.error && view.status === 'saved' && <Notice tone="err">{t.connError[state.conn.error]}</Notice>}
        {view.status === 'saved' && currentId && (
          <Notice title={t.home.warnOfflineTitle(name)} cta={t.common.connect} onCta={() => void actions.connect(currentId)}>
            {data ? t.status.noteSaved(clockTime(data.state.receivedAt)) : t.status.noteNoData}
          </Notice>
        )}
        {view.status === 'needs-pairing' && currentId && (
          <Notice tone="err" title={`${name} — ${t.status.needsPairing}`} cta={t.common.connect} onCta={() => void actions.connect(currentId)}>
            {t.status.noteNeedsPairing}
          </Notice>
        )}
        {(view.status === 'reconnecting' || view.status === 'connecting') && (
          <Notice title={view.status === 'reconnecting' ? t.home.warnReconnectTitle(name) : `${name} — ${t.status.connecting}`}>
            {view.status === 'reconnecting' ? t.status.noteReconnecting : t.status.noteConnecting}
          </Notice>
        )}
        {clockFault && (
          <Notice title={t.home.warnClockTitle} cta={t.home.warnClockCta} onCta={() => void actions.syncClock()}>
            {t.home.warnClockBody}
          </Notice>
        )}
        {autoFaults.map(({ i }) => (
          <Notice key={i} tone="err" title={t.home.warnAutoTitle(zoneName(data, i, t))} cta={t.home.warnAutoCta} onCta={() => go({ name: 'auto', zone: i })}>
            {t.home.warnAutoBody}
          </Notice>
        ))}
      </div>

      {view.live && data && active.length > 0 && (
        <div className="card pad mt">
          <div className="card-title">{t.home.wateringNow}</div>
          {active.map(({ z, i }) => {
            const pending = state.pendingZones[i] === 'stop' || state.stopAllPending;
            const left = remainingNow(data, i, now);
            return (
              <div className="active-row" key={i}>
                <span className="dot lg pri" />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="t1">{zoneName(data, i, t)}</div>
                  <div className="t2">
                    {sourceLabel(z.source, t)} · {left > 0 ? t.zone.left(countdown(left)) : t.zone.awaitingUpdate}
                  </div>
                </div>
                <button className="small-btn" disabled={pending} onClick={() => void actions.stopZone(i, zoneName(data, i, t))}>
                  {pending ? t.home.stopping : t.home.stop}
                </button>
              </div>
            );
          })}
          <button className="btn stop-all mt" disabled={state.stopAllPending} onClick={() => void actions.stopAll()}>
            {state.stopAllPending ? <span className="spinner lg" /> : <span className="sq" />}
            {state.stopAllPending ? t.home.stoppingAll : t.home.stopAll}
          </button>
        </div>
      )}

      <div className="card pad mt">
        <div className="card-title">{t.home.nextTitle}</div>
        {!view.live ? (
          <div className="plain-text">{t.home.nextUnknown}</div>
        ) : clockFault ? (
          <div className="plain-text">{t.home.nextSuspended}</div>
        ) : next && nextSchedule ? (
          <div className="next">
            <div className="time ltr num">{hhmm(nextSchedule.hour, nextSchedule.minute)}</div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="t1">{nextSchedule.name}</div>
              <div className="t2">
                {whenLabel(new Date(next.atMs), today, t)} · {zoneName(data, nextSchedule.zone, t)} ·{' '}
                {t.durationMin(Math.round(nextSchedule.durationS / 60))}
              </div>
            </div>
          </div>
        ) : (
          <div className="plain-text">{t.home.nextNone}</div>
        )}
        <button className="btn mt" style={{ borderRadius: 15 }} onClick={() => (view.live ? go({ name: 'schedule' }) : tab({ name: 'schedules' }))}>
          {t.home.addSchedule}
        </button>
      </div>

      <div className="mt">
        <SensorsCard view={view} now={now} />
      </div>

      <div className="section-head">
        <span>{t.home.systems}</span>
        <button className="text-btn" onClick={() => tab({ name: 'systems' })}>
          {t.home.allSystems}
        </button>
      </div>
      {state.saved.map((saved) => {
        const v = deviceView(state, saved.deviceId);
        const chip = statusChip(v, t);
        const on = v.live && v.data ? v.data.state.zones.map((z, i) => (z.on ? zoneName(v.data, i, t) : '')).filter(Boolean) : [];
        return (
          <button
            className="list-btn"
            key={saved.deviceId}
            onClick={() => {
              setCurrentId(saved.deviceId);
              go({ name: 'system', id: saved.deviceId });
            }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="t1">{systemName(saved, t)}</div>
              <div className="t2">
                <span className={`dot ${chip.tone === 'idle' ? '' : chip.tone}`} />
                <span>{chip.label}</span>
                <span>· {!v.live ? t.common.unknown : on.length ? t.systems.wateringNames(joinList(on, t)) : t.systems.allClosed}</span>
                {saved.demo && <span>· {t.common.demo}</span>}
              </div>
            </div>
            <span className="chev">‹</span>
          </button>
        );
      })}
    </div>
  );
}
