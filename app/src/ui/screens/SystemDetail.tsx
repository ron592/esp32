import { useState } from 'react';
import { AutoStatus } from '../../protocol/constants';
import { useActions } from '../actions';
import { Chip, Notice, SubHead } from '../components';
import { codeText, deviceView, errorText, fitBytes, systemName, useApp, useNow, zoneName } from '../ctx';
import { clockTime, countdown } from '../format';
import { DurationSheet, nextScheduleLine, remainingNow, SensorsCard, sourceLabel } from './parts';

export function SystemDetail({ id }: { id: string }) {
  const { state, t, go, store, toast, confirm } = useApp();
  const actions = useActions();
  const now = useNow();
  const [durationFor, setDurationFor] = useState<number | null>(null);
  const view = deviceView(state, id);
  const data = view.data;
  const live = view.live;

  const banner =
    view.status === 'connected'
      ? { tone: 'ok', label: t.status.connected, note: t.status.noteConnected }
      : view.status === 'connecting'
        ? { tone: 'warn', label: t.status.connecting, note: t.status.noteConnecting }
        : view.status === 'reconnecting'
          ? { tone: 'warn', label: t.status.reconnecting, note: t.status.noteReconnecting }
          : view.status === 'needs-pairing'
            ? { tone: 'err', label: t.status.needsPairing, note: t.status.noteNeedsPairing }
            : { tone: '', label: t.status.saved, note: data ? t.status.noteSaved(clockTime(data.state.receivedAt)) : t.status.noteNoData };

  const rename = async (zone: number): Promise<void> => {
    const value = await confirm({ title: t.zone.renameTitle, body: t.zone.renameBody, ok: t.common.save, input: zoneName(data, zone, t) });
    if (typeof value !== 'string' || !value.trim()) return;
    try {
      await store.renameZone(zone, fitBytes(value.trim()));
      toast('success', t.toast.renamed, 2200);
    } catch (err) {
      toast('error', errorText(err, t), 4200);
    }
  };

  const soilSensors = data?.config.sensors.length ?? 0;

  return (
    <div className="screen">
      <SubHead
        title={systemName(view.saved, t)}
        sub={view.saved?.location.trim() || t.noLocation}
        action={
          <button className="text-btn" onClick={() => go({ name: 'sysedit', id })}>
            {t.common.edit}
          </button>
        }
      />

      <div className={`banner ${banner.tone}`}>
        <span className="dot" />
        <span className="label">{banner.label}</span>
        {(view.status === 'saved' || view.status === 'needs-pairing') && <button onClick={() => void actions.connect(id)}>{t.common.connect}</button>}
      </div>
      <div className="note">{banner.note}</div>
      {state.conn.error && view.status === 'saved' && (
        <div className="mt">
          <Notice tone="err">{t.connError[state.conn.error]}</Notice>
        </div>
      )}

      {live && (
        <button className="btn stop-all mt" disabled={state.stopAllPending} onClick={() => void actions.stopAll()}>
          {state.stopAllPending ? <span className="spinner lg" /> : <span className="sq" />}
          {state.stopAllPending ? t.home.stoppingAll : t.home.stopAll}
        </button>
      )}

      <div className="stack mt">
        {data?.state.zones.map((zone, i) => {
          const name = zoneName(data, i, t);
          const pending = live ? state.pendingZones[i] : undefined;
          const error = live ? state.zoneErrors[i] : undefined;
          const left = remainingNow(data, i, now);
          const rule = data.autos.find((a) => a.zone === i);
          const autoStatus = data.state.auto[i] ?? AutoStatus.Off;
          let chip = <Chip>{t.zone.off}</Chip>;
          if (!live) chip = <Chip>{t.zone.offline}</Chip>;
          else if (pending === 'start') chip = <Chip tone="pri" busy>{t.zone.starting}</Chip>;
          else if (pending === 'stop' || (state.stopAllPending && zone.on)) chip = <Chip busy>{t.zone.stopping}</Chip>;
          else if (zone.on) chip = <Chip tone="pri">{left > 0 ? t.zone.watering(countdown(left)) : t.zone.wateringEnding}</Chip>;
          const busy = !!pending || state.stopAllPending;
          return (
            <div className={`card ${live ? '' : 'dim'}`} key={i}>
              <div className="row top">
                <div className="fill">
                  <div className="zone-name">{name}</div>
                  {chip}
                </div>
                <button className="small-btn" style={{ height: 40, fontSize: 13, color: 'var(--ink-3)' }} disabled={!live} onClick={() => void rename(i)}>
                  {t.zone.rename}
                </button>
              </div>

              <div className="btn-row">
                <button className={`zone-btn ${pending === 'start' ? 'busy' : ''}`} disabled={!live || busy || zone.on} onClick={() => setDurationFor(i)}>
                  <span className="ring" />
                  {t.zone.start}
                </button>
                <button className="zone-btn stop" disabled={!live || busy || (!zone.on && !error)} onClick={() => void actions.stopZone(i, name)}>
                  <span className="sq" />
                  {t.zone.stop}
                </button>
              </div>

              <div className="meta">
                {!live && <div>{zone.on ? t.zone.lastKnownOn : t.zone.lastKnownOff}</div>}
                {live && zone.on && <div>{sourceLabel(zone.source, t)}</div>}
                {live && !zone.on && zone.lastStop > 0 && <div>{t.zone.stopReason[zone.lastStop]}</div>}
                <div>{nextScheduleLine(data, i, new Date(now), t)}</div>
                {data.config.automation && soilSensors > 0 && (
                  <>
                    <div className={live && autoStatus === AutoStatus.SensorFault ? '' : 'faint'} style={live && autoStatus === AutoStatus.SensorFault ? { color: 'var(--err)', fontWeight: 600 } : undefined}>
                      {rule?.enabled ? `${t.auto.line(rule.startBelow, rule.stopAbove)}${live ? ' · ' + t.auto.status[autoStatus] : ''}` : t.auto.lineOff}
                    </div>
                    <button className="link" onClick={() => go({ name: 'auto', zone: i })}>
                      {t.auto.settings} ‹
                    </button>
                  </>
                )}
              </div>

              {error && (
                <div className="mt-s">
                  {error.outcomeUnknown ? (
                    <Notice tone="err" compact cta={t.zone.checkState} onCta={() => void actions.refreshState()}>
                      {t.zone.errUnknown}
                    </Notice>
                  ) : (
                    <Notice tone="err" compact cta={t.common.gotIt} onCta={() => store.dismissZoneError(i)}>
                      {error.code === 'TIMEOUT' || error.code === 'DISCONNECTED' ? t.zone.errReread : codeText(error.code, t, data.config.maxConcurrent)}
                    </Notice>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="mt">
        <SensorsCard view={view} now={now} />
      </div>

      {data && (
        <>
          <button className="btn mt" style={{ height: 52, borderRadius: 16 }} disabled={!live} onClick={() => go({ name: 'schedule' })}>
            {t.zone.newScheduleFor}
          </button>
          <div className="note sm">{t.zone.footer(Math.round(data.config.maxRunS / 60))}</div>
        </>
      )}

      {durationFor !== null && data && (
        <DurationSheet
          zone={zoneName(data, durationFor, t)}
          maxMinutes={Math.floor(data.config.maxRunS / 60)}
          onClose={() => setDurationFor(null)}
          onStart={(minutes) => {
            const zone = durationFor;
            setDurationFor(null);
            void actions.startZone(zone, zoneName(data, zone, t), minutes);
          }}
        />
      )}
    </div>
  );
}
