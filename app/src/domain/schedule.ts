// Schedule rules shared by the UI (early validation) and the demo controller.
// The firmware applies the same rules and is the authority (scheduler.h).

import type { Schedule } from './types';

const DAY_S = 86400;
const WEEK_S = 7 * DAY_S;

export const ALL_DAYS = 0x7f;

/** Start offsets (seconds from Sunday 00:00, local time) of every weekly run. */
export function weeklyStarts(s: Pick<Schedule, 'days' | 'hour' | 'minute'>): number[] {
  const out: number[] = [];
  for (let day = 0; day < 7; day++) {
    if (s.days & (1 << day)) out.push(day * DAY_S + s.hour * 3600 + s.minute * 60);
  }
  return out;
}

function overlap(aStart: number, aLen: number, bStart: number, bLen: number): [number, number] | null {
  // Compare b against a in the neighbouring weeks too, so runs that cross
  // Saturday midnight are handled.
  for (const shift of [-WEEK_S, 0, WEEK_S]) {
    const from = Math.max(aStart, bStart + shift);
    const to = Math.min(aStart + aLen, bStart + shift + bLen);
    if (from < to) return [from, to];
  }
  return null;
}

/**
 * Returns the first enabled schedule that makes `candidate` impossible to run:
 * the same zone overlapping itself, or more than `maxConcurrent` zones open at once.
 */
export function findConflict(candidate: Schedule, others: Schedule[], maxConcurrent: number): Schedule | null {
  if (!candidate.enabled) return null;
  const active = others.filter((o) => o.enabled && o.id !== candidate.id);
  for (const start of weeklyStarts(candidate)) {
    const hits: { schedule: Schedule; from: number; to: number }[] = [];
    for (const other of active) {
      for (const otherStart of weeklyStarts(other)) {
        const span = overlap(start, candidate.durationS, otherStart, other.durationS);
        if (!span) continue;
        if (other.zone === candidate.zone) return other;
        hits.push({ schedule: other, from: span[0], to: span[1] });
      }
    }
    // The candidate plus `maxConcurrent` others open at the same instant is too many.
    for (const hit of hits) {
      const sameTime = hits.filter((h) => h.from <= hit.from && hit.from < h.to);
      if (sameTime.length >= maxConcurrent) return hit.schedule;
    }
  }
  return null;
}

/** Next local start strictly after `now`, or null when no day is selected. */
export function nextRun(s: Pick<Schedule, 'days' | 'hour' | 'minute'>, now: Date): Date | null {
  for (let i = 0; i <= 7; i++) {
    const c = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i, s.hour, s.minute, 0, 0);
    if (!(s.days & (1 << c.getDay()))) continue;
    // A start time skipped by a daylight-saving jump does not run that day.
    if (c.getHours() !== s.hour || c.getMinutes() !== s.minute) continue;
    if (c.getTime() > now.getTime()) return c;
  }
  return null;
}

export interface ScheduleProblems {
  name?: true;
  days?: true;
  duration?: true;
  zone?: true;
}

export function validateSchedule(s: Schedule, zoneCount: number, maxRunS: number): ScheduleProblems {
  const problems: ScheduleProblems = {};
  if (!s.name.trim()) problems.name = true;
  if ((s.days & ALL_DAYS) === 0) problems.days = true;
  if (s.durationS < 60 || s.durationS > maxRunS) problems.duration = true;
  if (s.zone < 0 || s.zone >= zoneCount) problems.zone = true;
  return problems;
}
