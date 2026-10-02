import { useState } from 'react';
import { nextRun } from '../../domain/schedule';
import type { Schedule } from '../../domain/types';
import { SensorStatus } from '../../protocol/constants';
import type { DeviceData } from '../../store/AppStore';
import { Chip, Sheet, Stepper } from '../components';
import { useApp, zoneName, type DeviceView } from '../ctx';
import { agoLabel, clockTime, whenLabel } from '../format';
import type { Strings } from '../i18n';

/** Seconds a zone still has to run, counted down locally from the last controller update. */
export function remainingNow(data: DeviceData, zone: number, now: number): number {
  const z = data.state.zones[zone];
  return Math.max(0, z.remainingS - Math.max(0, now - data.state.receivedAt) / 1000);
}

export function sourceLabel(source: number, t: Strings): string {
  return source === 2 ? t.source.schedule : source === 3 ? t.source.auto : t.source.manual;
}

/** Enabled schedules ordered by their next run (phone local time). */
export function upcoming(schedules: Schedule[], now: Date): { schedule: Schedule; at: Date | null }[] {
  return schedules
    .map((schedule) => ({ schedule, at: schedule.enabled ? nextRun(schedule, now) : null }))
    .sort((a, b) => {
      if (a.schedule.enabled !== b.schedule.enabled) return a.schedule.enabled ? -1 : 1;
      if (!a.at) return 1;
      if (!b.at) return -1;
      return a.at.getTime() - b.at.getTime();
    });
}

export function SensorsCard({ view, now }: { view: DeviceView; now: number }) {
  const { t } = useApp();
  const data = view.data;
  if (!data || data.config.sensors.length === 0) return null;
  const elapsedS = Math.max(0, now - data.state.receivedAt) / 1000;
  return (
    <div className="card pad">
      <div className="card-title">{t.home.sensors}</div>
      {data.config.sensors.map((def, i) => {
        const reading = data.state.sensors[i];
        if (!reading) return null;
        const name = def.name.trim() || (def.zone >= 0 ? t.sensor.linked(zoneName(data, def.zone, t)) : t.sensorSoil);
        const ok = view.live && reading.status === SensorStatus.Ok;
        const never = reading.status === SensorStatus.Invalid && reading.value === 0 && !view.live;
        return (
          <div className="sensor-row" key={i}>
            <div className="fill" style={{ flex: 1, minWidth: 0 }}>
              <div className="t1">{name}</div>
              <div className="t2">
                {view.live ? agoLabel(reading.ageS + elapsedS, t) : t.ago.at(clockTime(data.state.receivedAt))}
              </div>
              {!ok && (
                <div style={{ marginTop: 6 }}>
                  {!view.live ? (
                    <Chip>{t.sensor.notCurrent}</Chip>
                  ) : reading.status === SensorStatus.Invalid ? (
                    <Chip tone="err">{t.sensor.invalid}</Chip>
                  ) : (
                    <Chip tone="warn">{t.sensor.stale}</Chip>
                  )}
                </div>
              )}
            </div>
            <div className={`val ltr num ${ok ? '' : 'off'}`}>
              {never || (view.live && reading.status === SensorStatus.Invalid) ? (
                '—'
              ) : (
                <>
                  {Math.round(reading.value)}
                  <small>{def.unit}</small>
                </>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Bottom sheet for choosing how long to water before the command is sent. */
export function DurationSheet(props: { zone: string; maxMinutes: number; onStart: (minutes: number) => void; onClose: () => void }) {
  const { t } = useApp();
  const { zone, maxMinutes, onStart, onClose } = props;
  const [minutes, setMinutes] = useState(Math.min(10, maxMinutes));
  const quick = [5, 10, 15, 20, 30].filter((m) => m <= maxMinutes);
  return (
    <Sheet title={t.duration.title(zone)} onClose={onClose}>
      <div className="tint-box">
        <div className="field-label">{t.duration.quick}</div>
        <div className="chips" style={{ marginBottom: 14 }}>
          {quick.map((m) => (
            <button key={m} className={`pick ${m === minutes ? 'on' : ''}`} onClick={() => setMinutes(m)}>
              {t.durationMin(m)}
            </button>
          ))}
        </div>
        <Stepper value={minutes} min={1} max={maxMinutes} step={1} unit={t.common.minutes} onChange={setMinutes} />
      </div>
      <div className="hint" style={{ padding: '0 4px' }}>
        {t.duration.note}
      </div>
      <button className="btn primary mt" onClick={() => onStart(minutes)}>
        <span className="ring" />
        {t.duration.start(minutes)}
      </button>
      <button className="btn plain mt-s" onClick={onClose}>
        {t.common.cancel}
      </button>
    </Sheet>
  );
}

export function nextScheduleLine(data: DeviceData, zone: number, now: Date, t: Strings): string {
  const mine = data.schedules.filter((s) => s.zone === zone && s.enabled);
  const first = upcoming(mine, now)[0];
  if (!first?.at) return t.zone.noSchedule;
  if (data.state.faults.includes('TIME')) return `${first.schedule.name} · ${t.sched.suspended}`;
  return t.zone.nextSchedule(first.schedule.name, whenLabel(first.at, now, t));
}
