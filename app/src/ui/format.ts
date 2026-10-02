import type { Strings } from './i18n';

const pad = (n: number): string => (n < 10 ? '0' + n : String(n));

export function clockTime(ms: number): string {
  const d = new Date(ms);
  return pad(d.getHours()) + ':' + pad(d.getMinutes());
}

export function hhmm(hour: number, minute: number): string {
  return pad(hour) + ':' + pad(minute);
}

export function shortDate(d: Date): string {
  return d.getDate() + '.' + (d.getMonth() + 1) + '.' + d.getFullYear();
}

/** Countdown as m:ss or h:mm:ss. */
export function countdown(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

export function joinList(items: string[], t: Strings): string {
  if (items.length <= 1) return items[0] ?? '';
  return items.slice(0, -1).join(', ') + t.and + items[items.length - 1];
}

export function whenLabel(date: Date, now: Date, t: Strings): string {
  const time = clockTime(date.getTime());
  const dayStart = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((dayStart(date) - dayStart(now)) / 86400000);
  if (days === 0) return t.when.today(time);
  if (days === 1) return t.when.tomorrow(time);
  if (days > 1 && days < 7) return t.when.weekday(t.days[date.getDay()], time);
  return t.when.date(t.days[date.getDay()], shortDate(date), time);
}

export function daysLabel(mask: number, t: Strings): string {
  if ((mask & 0x7f) === 0x7f) return t.when.everyDay;
  const names = t.days.filter((_, i) => mask & (1 << i));
  return names.length ? t.when.onDays(joinList(names, t)) : t.when.noDays;
}

export function agoLabel(seconds: number, t: Strings): string {
  if (seconds < 10) return t.ago.now;
  if (seconds < 90) return t.ago.seconds(Math.round(seconds));
  if (seconds < 5400) return t.ago.minutes(Math.round(seconds / 60));
  return t.ago.hours(Math.round(seconds / 3600));
}

export function todayLabel(now: Date, t: Strings): string {
  return t.dayPrefix + t.days[now.getDay()] + ', ' + shortDate(now);
}

export function uptimeLabel(seconds: number, t: Strings): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h > 0 ? `${h} ${t.common.hourShort} ${m} ${t.common.minShort}` : `${m} ${t.common.minShort}`;
}
