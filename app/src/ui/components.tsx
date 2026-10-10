import type { ReactNode } from 'react';
import { TAB_ROUTES, useApp, type DeviceView } from './ctx';
import type { Strings } from './i18n';

type Tone = 'idle' | 'ok' | 'pri' | 'warn' | 'err';

export function Chip({ tone = 'idle', busy, children }: { tone?: Tone; busy?: boolean; children: ReactNode }) {
  return (
    <span className={`chip ${tone}`}>
      {busy ? <span className="spinner" /> : <span className="dot" />}
      {children}
    </span>
  );
}

export function Notice(props: {
  tone?: 'warn' | 'err' | 'info';
  title?: string;
  children: ReactNode;
  cta?: string;
  onCta?: () => void;
  compact?: boolean;
}) {
  const { tone = 'warn', title, children, cta, onCta, compact } = props;
  const button = cta && (
    <button className="cta" onClick={onCta}>
      {cta}
    </button>
  );
  return (
    <div className={`notice ${tone === 'warn' ? '' : tone} ${compact ? 'compact' : ''}`} role={tone === 'err' ? 'alert' : 'status'}>
      <span className="bang">{tone === 'info' ? 'i' : '!'}</span>
      <div className="body">
        {title && <div className="title">{title}</div>}
        {children}
        {!compact && button}
      </div>
      {compact && button}
    </div>
  );
}

export function Switch({ on, onChange, disabled, label }: { on: boolean; onChange: () => void; disabled?: boolean; label: string }) {
  return (
    <button className={`switch ${on ? 'on' : ''}`} role="switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={onChange}>
      <span />
    </button>
  );
}

export function Stepper(props: {
  value: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  onChange: (value: number) => void;
}) {
  const { value, min, max, step, unit, onChange } = props;
  const clamp = (v: number): number => Math.max(min, Math.min(max, v));
  return (
    <div className="stepper">
      <button aria-label="−" disabled={value <= min} onClick={() => onChange(clamp(value - step))}>
        −
      </button>
      <div className="value">
        <b className="ltr num">{value}</b> {unit}
      </div>
      <button aria-label="+" disabled={value >= max} onClick={() => onChange(clamp(value + step))}>
        +
      </button>
    </div>
  );
}

export function SubHead({ title, sub, action, onBack }: { title: string; sub?: string; action?: ReactNode; onBack?: () => void }) {
  const { back } = useApp();
  return (
    <div className="sub-head">
      <button className="back" onClick={onBack ?? back} aria-label="back">
        <span>→</span>
      </button>
      {sub === undefined ? (
        <h1>{title}</h1>
      ) : (
        <div className="titles">
          <div className="t1">{title}</div>
          <div className="t2">{sub}</div>
        </div>
      )}
      {action}
    </div>
  );
}

export function Sheet({ title, onClose, children }: { title?: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="overlay">
      <button className="scrim" aria-label="close" onClick={onClose} />
      <div className="sheet" role="dialog" aria-modal="true">
        <div className="handle" />
        {title && <div className="title">{title}</div>}
        {children}
      </div>
    </div>
  );
}

export function statusChip(view: DeviceView, t: Strings): { tone: Tone; label: string; busy: boolean } {
  switch (view.status) {
    case 'connected':
      return { tone: 'ok', label: t.status.connected, busy: false };
    case 'connecting':
      return { tone: 'warn', label: t.status.connecting, busy: true };
    case 'reconnecting':
      return { tone: 'warn', label: t.status.reconnecting, busy: true };
    case 'needs-pairing':
      return { tone: 'err', label: t.status.needsPairing, busy: false };
    default:
      return { tone: 'idle', label: t.status.saved, busy: false };
  }
}

export function NavBar() {
  const { route, tab, t } = useApp();
  const active = (TAB_ROUTES as readonly string[]).includes(route.name) ? route.name : '';
  const item = (name: (typeof TAB_ROUTES)[number], label: string, icon: ReactNode) => (
    <button className={active === name ? 'on' : ''} onClick={() => tab({ name })} aria-current={active === name ? 'page' : undefined}>
      <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round">
        {icon}
      </svg>
      <span>{label}</span>
    </button>
  );
  return (
    <nav className="nav">
      {item('home', t.nav.home, <path d="M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1z" />)}
      {item(
        'systems',
        t.nav.systems,
        <>
          <rect x="3.5" y="3.5" width="7" height="7" rx="1.6" />
          <rect x="13.5" y="3.5" width="7" height="7" rx="1.6" />
          <rect x="3.5" y="13.5" width="7" height="7" rx="1.6" />
          <rect x="13.5" y="13.5" width="7" height="7" rx="1.6" />
        </>,
      )}
      {item(
        'schedules',
        t.nav.schedules,
        <>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 7.5V12l3 2" />
        </>,
      )}
      {item(
        'settings',
        t.nav.settings,
        <>
          <path d="M4 8h16M4 16h16" />
          <circle className="knob" cx="9" cy="8" r="2.4" />
          <circle className="knob" cx="15" cy="16" r="2.4" />
        </>,
      )}
    </nav>
  );
}
