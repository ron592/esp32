import { useState } from 'react';
import type { AutoRule } from '../../domain/types';
import { AutoStatus, SensorStatus } from '../../protocol/constants';
import { Chip, Notice, Stepper, SubHead, Switch } from '../components';
import { deviceView, errorText, useApp, zoneName } from '../ctx';

export function AutoForm({ zone }: { zone: number }) {
  const { state, t, store, toast, back, currentId } = useApp();
  const view = deviceView(state, currentId);
  const data = view.data;
  const [form, setForm] = useState<AutoRule>(
    () =>
      data?.autos.find((a) => a.zone === zone) ?? {
        zone,
        enabled: false,
        sensor: 0,
        startBelow: 30,
        stopAbove: 45,
        maxRunS: 900,
        minIntervalS: 3600,
      },
  );
  const [saving, setSaving] = useState(false);
  // Only shown for hardware that reports soil-moisture sensors.
  if (!data || !data.config.automation || data.config.sensors.length === 0) return null;

  const patch = (p: Partial<AutoRule>): void => setForm({ ...form, ...p });
  const reading = data.state.sensors[form.sensor];
  const status = data.state.auto[zone] ?? AutoStatus.Off;
  const gapBad = form.stopAbove - form.startBelow < 5;
  const maxMinutes = Math.floor(data.config.maxRunS / 60);

  const save = async (): Promise<void> => {
    if (gapBad) {
      toast('error', t.auto.gapError, 3200);
      return;
    }
    setSaving(true);
    try {
      await store.saveAuto(form);
      toast('success', t.auto.saved, 2600);
      back();
    } catch (err) {
      toast('error', errorText(err, t), 4600);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="screen">
      <SubHead title={t.auto.title} sub={zoneName(data, zone, t)} />

      {view.live && status === AutoStatus.SensorFault && (
        <div style={{ marginBottom: 12 }}>
          <Notice tone="err" title={t.auto.status[AutoStatus.SensorFault]}>
            {t.home.warnAutoBody}
          </Notice>
        </div>
      )}

      <div className="card pad flat">
        <div className="row">
          <span className="fill" style={{ fontSize: 15, fontWeight: 600, color: 'var(--ink-2)' }}>
            {t.auto.enable}
          </span>
          <Switch on={form.enabled} label={t.auto.enable} onChange={() => patch({ enabled: !form.enabled })} />
        </div>
        {view.live && (
          <div className="hint">
            {t.auto.status[form.enabled ? status || AutoStatus.Monitoring : AutoStatus.Off]}
          </div>
        )}
      </div>

      <div className="card pad flat">
        <div className="field-label">{t.auto.sensor}</div>
        {data.config.sensors.map((def, i) => (
          <button key={i} className={`opt ${form.sensor === i ? 'on' : ''}`} onClick={() => patch({ sensor: i })}>
            <span className="radio" />
            <span style={{ flex: 1 }}>{def.name.trim() || (def.zone >= 0 ? t.sensor.linked(zoneName(data, def.zone, t)) : t.sensorSoil)}</span>
          </button>
        ))}
        <hr className="rule" />
        <div className="kv lg">
          <span className="k">{t.auto.current}</span>
          {!view.live || !reading ? (
            <Chip>{t.sensor.notCurrent}</Chip>
          ) : reading.status === SensorStatus.Ok ? (
            <span className="v ltr num">{Math.round(reading.value)}%</span>
          ) : (
            <Chip tone={reading.status === SensorStatus.Invalid ? 'err' : 'warn'}>
              {reading.status === SensorStatus.Invalid ? t.sensor.invalid : t.sensor.stale}
            </Chip>
          )}
        </div>
      </div>

      <div className="card pad flat">
        <div className="field-label">{t.auto.startBelow}</div>
        <div className="tint-box">
          <Stepper value={form.startBelow} min={0} max={95} step={5} unit="%" onChange={(v) => patch({ startBelow: v })} />
        </div>
        <div className="field-label gap">{t.auto.stopAbove}</div>
        <div className="tint-box">
          <Stepper value={form.stopAbove} min={5} max={100} step={5} unit="%" onChange={(v) => patch({ stopAbove: v })} />
        </div>
        {gapBad && <div className="field-err">{t.auto.gapError}</div>}
        <div className="hint">{t.auto.hysteresis}</div>
      </div>

      <div className="card pad flat">
        <div className="field-label">{t.auto.maxRun}</div>
        <div className="tint-box">
          <Stepper
            value={Math.round(form.maxRunS / 60)}
            min={1}
            max={maxMinutes}
            step={5}
            unit={t.common.minutes}
            onChange={(m) => patch({ maxRunS: m * 60 })}
          />
        </div>
        <div className="field-label gap">{t.auto.minInterval}</div>
        <div className="tint-box">
          <Stepper
            value={Math.round(form.minIntervalS / 60)}
            min={5}
            max={24 * 60}
            step={form.minIntervalS < 3600 ? 5 : 30}
            unit={t.common.minutes}
            onChange={(m) => patch({ minIntervalS: m * 60 })}
          />
        </div>
        <div className="hint">{t.auto.safety}</div>
      </div>

      {!view.live && (
        <div className="mt">
          <Notice>{t.common.needConnection}</Notice>
        </div>
      )}
      <button className="btn primary mt" disabled={saving || !view.live} onClick={() => void save()}>
        {t.auto.save}
      </button>
    </div>
  );
}
