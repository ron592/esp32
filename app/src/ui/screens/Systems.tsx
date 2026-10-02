import { useState } from 'react';
import { useActions } from '../actions';
import { Chip, Notice, statusChip, SubHead } from '../components';
import { deviceView, errorText, fitBytes, systemName, useApp, useNow, zoneName } from '../ctx';
import { joinList, whenLabel } from '../format';
import { upcoming } from './parts';

export function Systems() {
  const { state, t, go, store, toast, confirm, setCurrentId } = useApp();
  const actions = useActions();
  const now = new Date(useNow(30000));

  const forget = async (deviceId: string, name: string): Promise<void> => {
    const ok = await confirm({ title: t.systems.forgetTitle(name), body: t.systems.forgetBody, ok: t.common.remove, tone: 'danger' });
    if (!ok) return;
    store.forgetDevice(deviceId);
    toast('success', t.toast.forgotten, 2600);
  };

  return (
    <div className="screen with-nav">
      <div className="page-head">
        <h1>{t.systems.title}</h1>
        <button className="small-btn solid" onClick={() => go({ name: 'pair' })}>
          {t.systems.add}
        </button>
      </div>

      {state.saved.length === 0 && (
        <div className="empty">
          <div className="art">
            <i />
          </div>
          <div className="h">{t.systems.emptyTitle}</div>
          <div className="b">{t.systems.emptyBody}</div>
          <button className="btn primary" onClick={() => go({ name: 'pair' })}>
            {t.systems.emptyCta}
          </button>
        </div>
      )}

      {state.saved.map((saved) => {
        const view = deviceView(state, saved.deviceId);
        const chip = statusChip(view, t);
        const data = view.data;
        const name = systemName(saved, t);
        const on = view.live && data ? data.state.zones.map((z, i) => (z.on ? zoneName(data, i, t) : '')).filter(Boolean) : [];
        const first = view.live && data ? upcoming(data.schedules.filter((s) => s.enabled), now)[0] : undefined;
        const open = (): void => {
          setCurrentId(saved.deviceId);
          go({ name: 'system', id: saved.deviceId });
        };
        return (
          <div className="card" key={saved.deviceId}>
            <div className="row top">
              <div className="fill">
                <div className="sys-name">{name}</div>
                <div className="sys-loc">
                  {saved.location.trim() || t.noLocation}
                  {saved.demo ? ` · ${t.common.demo}` : ''}
                </div>
              </div>
              <Chip tone={chip.tone} busy={chip.busy}>
                {chip.label}
              </Chip>
            </div>
            <hr className="rule" />
            <div className="kv">
              <span className="k">{t.systems.zones}</span>
              <span className="v num">{data ? data.config.zoneNames.length : '—'}</span>
            </div>
            <div className="kv">
              <span className="k">{t.systems.activity}</span>
              <span className="v">{!view.live ? t.common.unknown : on.length ? t.systems.wateringNames(joinList(on, t)) : t.systems.allClosed}</span>
            </div>
            <div className="kv">
              <span className="k">{t.systems.next}</span>
              <span className="v">
                {!view.live || !data
                  ? t.common.unknown
                  : data.state.faults.includes('TIME')
                    ? t.sched.suspended
                    : first?.at
                      ? whenLabel(first.at, now, t)
                      : t.systems.noActive}
              </span>
            </div>
            <hr className="rule" />
            <div className="row">
              {view.status === 'connected' || view.status === 'connecting' || view.status === 'reconnecting' ? (
                <button className="small-btn solid fill" style={{ height: 48 }} onClick={open}>
                  {t.systems.open}
                </button>
              ) : (
                <button className="small-btn solid fill" style={{ height: 48 }} onClick={() => void actions.connect(saved.deviceId)}>
                  {t.common.connect}
                </button>
              )}
              <button className="small-btn" style={{ height: 48 }} onClick={() => go({ name: 'sysedit', id: saved.deviceId })}>
                {t.common.edit}
              </button>
              <button className="small-btn red" style={{ height: 48 }} onClick={() => void forget(saved.deviceId, name)}>
                {t.common.remove}
              </button>
            </div>
            {view.status !== 'connected' && data && (
              <button className="btn ghost" style={{ height: 40, marginTop: 6 }} onClick={open}>
                {t.systems.open}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function SystemEdit({ id }: { id: string }) {
  const { state, t, store, toast, confirm, back, tab } = useApp();
  const actions = useActions();
  const view = deviceView(state, id);
  const saved = view.saved;
  const [name, setName] = useState(saved?.name ?? '');
  const [location, setLocation] = useState(saved?.location ?? '');
  const [zones, setZones] = useState<string[]>(view.data?.config.zoneNames ?? []);
  const [busy, setBusy] = useState(false);
  if (!saved) return null;

  const save = async (): Promise<void> => {
    setBusy(true);
    try {
      store.renameDevice(id, name.trim(), location.trim());
      if (view.live && view.data) {
        for (let i = 0; i < zones.length; i++) {
          const next = zones[i].trim();
          if (next !== view.data.config.zoneNames[i]) await store.renameZone(i, next);
        }
      }
      toast('success', t.sysEdit.saved, 2400);
      back();
    } catch (err) {
      toast('error', errorText(err, t), 4200);
    } finally {
      setBusy(false);
    }
  };

  const reset = async (): Promise<void> => {
    if (!view.live) {
      toast('error', t.sysEdit.resetNeedsConn, 3200);
      return;
    }
    if (!(await confirm({ title: t.sysEdit.resetTitle, body: t.sysEdit.resetBody, ok: t.common.next, tone: 'danger' }))) return;
    if (!(await confirm({ title: t.sysEdit.resetConfirmTitle, body: t.sysEdit.resetConfirmBody, ok: t.sysEdit.reset, tone: 'danger' }))) return;
    try {
      await store.factoryReset();
      toast('warn', t.sysEdit.resetDone, 3400);
      tab({ name: 'systems' });
    } catch (err) {
      toast('error', errorText(err, t), 4200);
    }
  };

  const forget = async (): Promise<void> => {
    const ok = await confirm({ title: t.systems.forgetTitle(systemName(saved, t)), body: t.systems.forgetBody, ok: t.common.remove, tone: 'danger' });
    if (!ok) return;
    store.forgetDevice(id);
    toast('success', t.toast.forgotten, 2600);
    tab({ name: 'systems' });
  };

  return (
    <div className="screen">
      <SubHead title={t.sysEdit.title} />
      <div className="card pad flat">
        <label className="field-label">{t.sysEdit.name}</label>
        <input className="input" value={name} maxLength={40} placeholder={t.pair.namePh} onChange={(e) => setName(e.target.value)} />
        <label className="field-label gap">{t.sysEdit.location}</label>
        <input className="input" value={location} maxLength={40} placeholder={t.sysEdit.optional} onChange={(e) => setLocation(e.target.value)} />
      </div>

      {zones.length > 0 && (
        <div className="card pad flat">
          <div className="field-label">{t.sysEdit.zoneNames}</div>
          {zones.map((zone, i) => (
            <input
              key={i}
              className="input"
              value={zone}
              disabled={!view.live}
              placeholder={t.zoneDefault(i + 1)}
              onChange={(e) => setZones(zones.map((z, j) => (j === i ? fitBytes(e.target.value) : z)))}
            />
          ))}
          {!view.live && <div className="hint">{t.sysEdit.zoneNamesOffline}</div>}
        </div>
      )}

      <div className="card pad flat">
        <div className="kv lg">
          <span className="k">{t.sysEdit.address}</span>
          <span className="v ltr">{saved.address || '—'}</span>
        </div>
        <div className="kv lg">
          <span className="k">{t.sysEdit.deviceId}</span>
          <span className="v ltr">{saved.deviceId}</span>
        </div>
        <div className="kv lg">
          <span className="k">{t.sysEdit.model}</span>
          <span className="v ltr">{saved.model || '—'}</span>
        </div>
        <div className="kv lg">
          <span className="k">{t.sysEdit.firmware}</span>
          <span className="v ltr">{saved.firmware || '—'}</span>
        </div>
        {view.status === 'connected' || view.status === 'reconnecting' || view.status === 'connecting' ? (
          <button className="btn mt" onClick={() => actions.disconnect()}>
            {t.common.disconnect}
          </button>
        ) : (
          <button className="btn mt" onClick={() => void actions.connect(id)}>
            {t.common.connect}
          </button>
        )}
      </div>

      <button className="btn primary mt" disabled={busy} onClick={() => void save()}>
        {t.sysEdit.saveChanges}
      </button>

      <div className="danger-zone">
        <div className="h">{t.sysEdit.danger}</div>
        <div className="b">{t.sysEdit.dangerBody}</div>
        <button className="btn danger-line" onClick={() => void reset()}>
          {t.sysEdit.reset}
        </button>
        <button className="btn danger mt-s" onClick={() => void forget()}>
          {t.sysEdit.forget}
        </button>
      </div>
      {state.conn.error && view.status === 'saved' && (
        <div className="mt">
          <Notice tone="err">{t.connError[state.conn.error]}</Notice>
        </div>
      )}
    </div>
  );
}
