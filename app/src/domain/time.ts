import type { TimeSync } from './types';

const MINUTE = 60000;
const DAY = 86400000;

/** Minutes east of UTC at the given instant, in the phone's time zone. */
export function utcOffsetMin(atMs: number): number {
  return -new Date(atMs).getTimezoneOffset();
}

/**
 * Upcoming UTC-offset changes (daylight saving) in the phone's time zone.
 * The controller has no time-zone database, so the app sends it the next few
 * changes and the controller applies them on its own.
 */
export function upcomingTransitions(
  fromMs: number,
  count = 4,
  offsetAt: (ms: number) => number = utcOffsetMin,
): [number, number][] {
  const out: [number, number][] = [];
  let t = Math.floor(fromMs / MINUTE) * MINUTE;
  let current = offsetAt(t);
  const horizon = fromMs + 900 * DAY;
  while (out.length < count && t < horizon) {
    const next = t + DAY;
    const nextOffset = offsetAt(next);
    if (nextOffset !== current) {
      // Narrow the change down to the minute.
      let lo = t;
      let hi = next;
      while (hi - lo > MINUTE) {
        const mid = lo + Math.floor((hi - lo) / 2 / MINUTE) * MINUTE;
        if (mid === lo) break;
        if (offsetAt(mid) === current) lo = mid;
        else hi = mid;
      }
      out.push([Math.floor(hi / 1000), nextOffset]);
      current = nextOffset;
    }
    t = next;
  }
  return out;
}

export function buildTimeSync(nowMs: number): TimeSync {
  return {
    epochS: Math.round(nowMs / 1000),
    utcOffsetMin: utcOffsetMin(nowMs),
    transitions: upcomingTransitions(nowMs),
  };
}

export function timeZoneName(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}
