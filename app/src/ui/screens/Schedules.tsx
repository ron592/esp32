import { useState } from 'react';
import { ALL_DAYS, findConflict, nextRun, validateSchedule } from '../../domain/schedule';
import { timeZoneName } from '../../domain/time';
import type { Schedule } from '../../domain/types';
import { useActions } from '../actions';
import { Notice, Sheet, Stepper, SubHead, Switch } from '../components';
import { deviceView, errorText, fitBytes, useApp, useNow, zoneName } from '../ctx';
import { daysLabel, hhmm, whenLabel } from '../format';
import { upcoming } from './parts';

export function Schedules() {
  const { state, t, go, store, toast, confirm, currentId } = useApp();
  const actions = useActions();
  const now = new Date(useNow(30000));
  const [menuFor, setMenuFor] = useState<Schedule | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const view = deviceView(state, currentId);
  const data = view.data;
  const live = view.live;
  const suspended = live && !!data?.state.faults.includes('TIME');
  const items = data ? upcoming(data.schedules, now) : [];
  const full = !!data && data.schedules.length >= data.config.maxSchedules;

  const add = (): void => {
    if (!live || !data) toast('error', t.sched.needConnection, 3200);
    else if (full) toast('error', t.sched.full(data.config.maxSchedules), 4200);
    else go({ name: 'schedule' });
  };

  const run = async (id: number, work: () => Promise<void>, done: string): Promise<void> => {
    setBusyId(id);
    try {
      await work();
      toast('success', done, 2600);
    } catch (err) {
      toast('error', errorText(err, t, data?.config.maxConcurrent), 4600);
    } finally {
      setBusyId(null);
    }
  };

  const toggle = (s: Schedule): Promise<void> =>
    run(s.id, () => store.saveSchedule({ ...s, enabled: !s.enabled }), s.enabled ? t.sched.disabled : t.sched.enabled);

  const duplicate = (s: Schedule): void => {
    setMenuFor(null);
    if (full && data) {
      toast('error', t.sched.full(data.config.maxSchedules), 4200);
      return;
    }
    void run(s.id, () => store.saveSchedule({ ...s, id: 0, enabled: false, name: fitBytes(s.name + t.sched.copy) }), t.sched.duplicated);
  };

  const remove = async (s: Schedule): Promise<void> => {
    setMenuFor(null);
    if (!(await confirm({ title: t.sched.deleteTitle, body: t.sched.deleteBody, ok: t.common.remove, tone: 'danger' }))) return;
    await run(s.id, () => store.deleteSchedule(s.id), t.sched.deleted(s.name));
  };

  return (
    <div className="screen with-nav">
      <div className="page-head">
        <h1>{t.sched.title}</h1>
        <button className="small-btn solid" onClick={add}>
          {t.sched.add}
        </button>
      </div>

      {!data && <Notice>{state.saved.length ? t.status.noteNoData : t.sched.noSystem}</Notice>}
      {data && !live && (
        <Notice cta={currentId && view.status === 'saved' ? t.common.connect : undefined} onCta={() => currentId && void actions.connect(currentId)}>
          {t.sched.offline}
        </Notice>
      )}
      {suspended && (
        <Notice title={t.home.warnClockTitle} cta={t.home.warnClockCta} onCta={() => void actions.syncClock()}>
          {t.home.warnClockBody}
        </Notice>
      )}

      {data && items.length === 0 && (
        <div className="empty">
          <div className="art">
            <i className="round" />
          </div>
          <div className="h">{t.sched.emptyTitle}</div>
          <div className="b">{t.sched.emptyBody}</div>
          <button className="btn primary" onClick={add}>
            {t.sched.emptyCta}
          </button>
        </div>
      )}

      {data && items.length > 0 && (
        <>
          <div className="note" style={{ padding: '10px 4px' }}>
            {t.sched.sorted(items.length)}
          </div>
          <div className="stack">
            {items.map(({ schedule: s, at }) => (
              <div className="card" key={s.id} style={{ opacity: s.enabled ? 1 : 0.62 }}>
                <div className="row top">
                  <div className="fill">
                    <div className="row" style={{ flexWrap: 'wrap', gap: 8, marginBottom: 5 }}>
                      <span className="sched-name">{s.name}</span>
                      <span className="pill">{t.durationMin(Math.round(s.durationS / 60))}</span>
                    </div>
                    <div className="sched-sub" style={{ marginBottom: 6 }}>
                      {zoneName(data, s.zone, t)}
                    </div>
                    <div className="row" style={{ alignItems: 'baseline', gap: 8, marginBottom: 5 }}>
                      <span className="sched-time ltr num">{hhmm(s.hour, s.minute)}</span>
                      <span className="sched-sub" style={{ fontSize: 13.5 }}>
                        {daysLabel(s.days, t)}
                      </span>
                    </div>
                    <div className="sched-sub" style={{ color: 'var(--ink-4)' }}>
                      {!s.enabled ? t.sched.disabledNote : suspended ? t.sched.suspended : at ? t.sched.nextRun(whenLabel(at, now, t)) : ''}
                    </div>
                  </div>
                  <Switch on={s.enabled} disabled={!live || busyId === s.id} label={s.name} onChange={() => void toggle(s)} />
                </div>
                <div className="sched-foot">
                  <span className={`state ${!s.enabled ? '' : suspended ? 'warn' : 'on'}`}>
                    {!s.enabled ? t.sched.paused : suspended ? t.sched.suspended : t.sched.active}
                  </span>
                  <button className="small-btn" disabled={!live} onClick={() => go({ name: 'schedule', scheduleId: s.id })}>
                    {t.common.edit}
                  </button>
                  <button className="small-btn dots" disabled={!live} aria-label="menu" onClick={() => setMenuFor(s)}>
                    ···
                  </button>
                </div>
              </div>
            ))}
          </div>
          <div className="note sm" style={{ paddingTop: 16 }}>
            {t.sched.footer(data.config.maxSchedules)}
          </div>
        </>
      )}

      {menuFor && (
        <Sheet title={menuFor.name} onClose={() => setMenuFor(null)}>
          <button className="item" onClick={() => duplicate(menuFor)}>
            {t.sched.duplicate}
          </button>
          <button className="item red" onClick={() => void remove(menuFor)}>
            {t.sched.remove}
          </button>
          <button className="btn plain mt-s" onClick={() => setMenuFor(null)}>
            {t.common.cancel}
          </button>
        </Sheet>
      )}
    </div>
  );
}

export function ScheduleForm({ scheduleId, zone }: { scheduleId?: number; zone?: number }) {
  const { state, t, store, toast, confirm, back, currentId } = useApp();
  const now = new Date(useNow(30000));
  const view = deviceView(state, currentId);
  const data = view.data;
  const existing = data?.schedules.find((s) => s.id === scheduleId);
  const [initial] = useState<Schedule>(
    () => existing ?? { id: 0, enabled: true, zone: zone ?? 0, days: ALL_DAYS, hour: 6, minute: 0, durationS: 1200, name: '' },
  );
  const [form, setForm] = useState<Schedule>(initial);
  const [showErrors, setShowErrors] = useState(false);
  const [saving, setSaving] = useState(false);
  if (!data) return null;

  const patch = (p: Partial<Schedule>): void => setForm({ ...form, ...p });
  const maxMinutes = Math.floor(data.config.maxRunS / 60);
  const minutes = Math.round(form.durationS / 60);
  const problems = validateSchedule(form, data.config.zoneNames.length, data.config.maxRunS);
  const dirty = JSON.stringify(form) !== JSON.stringify(initial);
  const next = nextRun(form, now);

  const leave = async (): Promise<void> => {
    if (dirty && !(await confirm({ title: t.form.unsavedTitle, body: t.form.unsavedBody, ok: t.form.leave, cancel: t.form.stay, tone: 'danger' }))) return;
    back();
  };

  const save = async (): Promise<void> => {
    if (Object.keys(problems).length) {
      setShowErrors(true);
      toast('error', t.form.incomplete, 2800);
      return;
    }
    const candidate = { ...form, name: form.name.trim() };
    // Checked here for a clear explanation; the controller checks again and has the last word.
    const clash = findConflict(candidate, data.schedules, data.config.maxConcurrent);
    if (clash) {
      await confirm({
        title: t.form.conflictTitle,
        body: t.form.conflictBody(clash.name, hhmm(clash.hour, clash.minute), data.config.maxConcurrent),
        ok: t.common.gotIt,
        cancel: '',
        tone: 'warn',
      });
      return;
    }
    setSaving(true);
    toast('loading', t.form.saving);
    try {
      await store.saveSchedule(candidate);
      toast('success', form.id ? t.form.savedEdit : t.form.saved, 2600);
      back();
    } catch (err) {
      toast('error', errorText(err, t, data.config.maxConcurrent), 4600);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="screen">
      <SubHead title={form.id ? t.form.titleEdit : t.form.titleNew} onBack={() => void leave()} />

      <div className="card pad flat">
        <div className="card-title">{t.form.secZone}</div>
        <div className="field-label">{t.form.zone}</div>
        {data.config.zoneNames.map((_, i) => (
          <button key={i} className={`opt ${form.zone === i ? 'on' : ''}`} onClick={() => patch({ zone: i })}>
            <span className="radio" />
            <span style={{ flex: 1 }}>{zoneName(data, i, t)}</span>
          </button>
        ))}
        <label className="field-label gap">{t.form.name}</label>
        <input
          className={`input ${showErrors && problems.name ? 'bad' : ''}`}
          value={form.name}
          placeholder={t.form.namePh}
          onChange={(e) => patch({ name: fitBytes(e.target.value) })}
        />
        {showErrors && problems.name && <div className="field-err">{t.form.errName}</div>}
      </div>

      <div className="card pad flat">
        <div className="card-title">{t.form.secDuration}</div>
        <div className="tint-box">
          <Stepper value={minutes} min={1} max={maxMinutes} step={minutes < 10 ? 1 : 5} unit={t.common.minutes} onChange={(m) => patch({ durationS: m * 60 })} />
          <div className="hint">{t.form.durationNote}</div>
        </div>
      </div>

      <div className="card pad flat">
        <div className="card-title">{t.form.secWhen}</div>
        <label className="field-label">{t.form.time}</label>
        <input
          className="input time"
          type="time"
          value={hhmm(form.hour, form.minute)}
          onChange={(e) => {
            const [h, m] = e.target.value.split(':').map(Number);
            if (Number.isInteger(h) && Number.isInteger(m)) patch({ hour: h, minute: m });
          }}
        />
        <div className="field-label gap">{t.form.days}</div>
        <div className="days">
          {t.daysShort.map((label, i) => (
            <button
              key={i}
              className={`pick ${form.days & (1 << i) ? 'on' : ''}`}
              aria-label={t.days[i]}
              aria-pressed={!!(form.days & (1 << i))}
              onClick={() => patch({ days: form.days ^ (1 << i) })}
            >
              {label}
            </button>
          ))}
        </div>
        <button className="btn ghost" style={{ height: 40, marginTop: 6 }} onClick={() => patch({ days: ALL_DAYS })}>
          {t.form.everyDay}
        </button>
        {showErrors && problems.days && <div className="field-err">{t.form.errDays}</div>}
        <div className="hint">{t.form.timezone(timeZoneName())}</div>
      </div>

      <div className="preview mt">
        <div className="h">{t.form.previewTitle}</div>
        <div className="b">
          {t.form.preview(zoneName(data, form.zone, t), daysLabel(form.days, t), hhmm(form.hour, form.minute), minutes)}
          {next && form.enabled ? t.form.previewNext(whenLabel(next, now, t)) : ''}
        </div>
      </div>

      {!view.live && (
        <div className="mt">
          <Notice>{t.sched.needConnection}</Notice>
        </div>
      )}

      <button className="btn primary mt" disabled={saving || !view.live} onClick={() => void save()}>
        {t.form.saveCta}
      </button>
      <button className="btn plain mt-s" onClick={() => void leave()}>
        {t.common.cancel}
      </button>
    </div>
  );
}
