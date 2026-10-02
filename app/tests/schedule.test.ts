import { describe, expect, it } from 'vitest';
import { ALL_DAYS, findConflict, nextRun, validateSchedule } from '../src/domain/schedule';
import { upcomingTransitions } from '../src/domain/time';
import type { Schedule } from '../src/domain/types';

let nextId = 1;
const sched = (patch: Partial<Schedule>): Schedule => ({
  id: nextId++,
  enabled: true,
  zone: 0,
  days: ALL_DAYS,
  hour: 6,
  minute: 0,
  durationS: 600,
  name: 's',
  ...patch,
});

describe('schedule conflicts', () => {
  it('rejects overlapping runs when only one valve may be open', () => {
    const a = sched({ zone: 0, hour: 6, minute: 0, durationS: 1200 });
    const b = sched({ zone: 1, hour: 6, minute: 10 });
    expect(findConflict(b, [a], 1)).toBe(a);
  });

  it('allows back-to-back runs', () => {
    const a = sched({ zone: 0, hour: 6, minute: 0, durationS: 600 });
    const b = sched({ zone: 1, hour: 6, minute: 10 });
    expect(findConflict(b, [a], 1)).toBeNull();
  });

  it('only compares days that are shared', () => {
    const a = sched({ days: 0b0000001 });
    const b = sched({ zone: 1, days: 0b0000010 });
    expect(findConflict(b, [a], 1)).toBeNull();
  });

  it('ignores disabled schedules and the schedule being edited', () => {
    const a = sched({ enabled: false });
    const b = sched({ zone: 1 });
    expect(findConflict(b, [a], 1)).toBeNull();
    expect(findConflict(b, [b], 1)).toBeNull();
    expect(findConflict({ ...b, enabled: false }, [sched({})], 1)).toBeNull();
  });

  it('never lets one zone overlap itself, whatever the concurrency', () => {
    const a = sched({ zone: 2 });
    const b = sched({ zone: 2, minute: 5 });
    expect(findConflict(b, [a], 4)).toBe(a);
  });

  it('respects a hardware concurrency above one', () => {
    const a = sched({ zone: 0 });
    const b = sched({ zone: 1 });
    const c = sched({ zone: 2 });
    expect(findConflict(b, [a], 2)).toBeNull();
    expect(findConflict(c, [a, b], 2)).not.toBeNull();
    expect(findConflict(c, [a, b], 3)).toBeNull();
  });

  it('detects overlap across the Saturday→Sunday week boundary', () => {
    const late = sched({ zone: 0, days: 0b1000000, hour: 23, minute: 50, durationS: 1800 });
    const early = sched({ zone: 1, days: 0b0000001, hour: 0, minute: 5 });
    expect(findConflict(early, [late], 1)).toBe(late);
    expect(findConflict(late, [early], 1)).toBe(early);
  });
});

describe('schedule helpers', () => {
  it('finds the next run on a selected weekday', () => {
    // Sunday 4 Oct 2026, 10:00 local
    const now = new Date(2026, 9, 4, 10, 0, 0);
    expect(nextRun(sched({ hour: 11, minute: 30 }), now)).toEqual(new Date(2026, 9, 4, 11, 30));
    expect(nextRun(sched({ hour: 9, minute: 0 }), now)).toEqual(new Date(2026, 9, 5, 9, 0));
    expect(nextRun(sched({ days: 0b0001000, hour: 9, minute: 0 }), now)).toEqual(new Date(2026, 9, 7, 9, 0));
    // Only Sundays, time already passed today → next week
    expect(nextRun(sched({ days: 0b0000001, hour: 9, minute: 0 }), now)).toEqual(new Date(2026, 9, 11, 9, 0));
    expect(nextRun(sched({ days: 0 }), now)).toBeNull();
  });

  it('validates required fields', () => {
    expect(validateSchedule(sched({}), 3, 3600)).toEqual({});
    expect(validateSchedule(sched({ name: ' ', days: 0, durationS: 7200, zone: 5 }), 3, 3600)).toEqual({
      name: true,
      days: true,
      duration: true,
      zone: true,
    });
  });
});

describe('time zone transitions', () => {
  it('finds upcoming offset changes to the minute', () => {
    const start = Date.UTC(2026, 0, 1);
    const springForward = Date.UTC(2026, 2, 27, 0, 0); // synthetic rule
    const fallBack = Date.UTC(2026, 9, 25, 1, 0);
    const offsetAt = (ms: number) => (ms >= springForward && ms < fallBack ? 180 : 120);
    expect(upcomingTransitions(start, 4, offsetAt)).toEqual([
      [springForward / 1000, 180],
      [fallBack / 1000, 120],
    ]);
  });

  it('returns nothing for a zone without daylight saving', () => {
    expect(upcomingTransitions(Date.UTC(2026, 0, 1), 4, () => 330)).toEqual([]);
  });
});
