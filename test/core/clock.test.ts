import { describe, expect, it } from 'vitest';
import {
  addDays,
  FakeClock,
  isStageDay,
  nextRollover,
  stageDayOf,
  startOfStageDay,
  toStageDay,
} from '../../src/core/clock.js';

const at = (iso: string) => Date.parse(iso);

describe('FakeClock', () => {
  it('only moves when told to', () => {
    const clock = new FakeClock('2026-11-13T12:00:00Z');
    expect(clock.now()).toBe(at('2026-11-13T12:00:00Z'));
    clock.advance(1_000);
    expect(clock.now()).toBe(at('2026-11-13T12:00:01Z'));
    clock.set('2027-01-01T00:00:00Z');
    expect(clock.now()).toBe(at('2027-01-01T00:00:00Z'));
  });

  it('rejects an invalid start', () => {
    expect(() => new FakeClock('nope')).toThrow();
  });
});

describe('stage days', () => {
  it('rolls over at 00:00 UTC, not local midnight', () => {
    expect(stageDayOf(at('2026-11-13T23:59:59.999Z'))).toBe('2026-11-13');
    expect(stageDayOf(at('2026-11-14T00:00:00.000Z'))).toBe('2026-11-14');
    // 19:00 US/Canada Eastern in winter (EST, UTC-5) is already the next stage day.
    expect(stageDayOf(at('2026-11-13T19:00:00-05:00'))).toBe('2026-11-14');
    // 20:00 US/Canada Eastern in summer (EDT, UTC-4).
    expect(stageDayOf(at('2026-07-01T20:00:00-04:00'))).toBe('2026-07-02');
    expect(stageDayOf(at('2026-07-01T19:59:59-04:00'))).toBe('2026-07-01');
  });

  it('validates YYYY-MM-DD', () => {
    expect(isStageDay('2026-11-13')).toBe(true);
    expect(isStageDay('2028-02-29')).toBe(true);
    expect(isStageDay('2026-02-29')).toBe(false);
    expect(isStageDay('2026-13-01')).toBe(false);
    expect(isStageDay('2026-1-01')).toBe(false);
    expect(isStageDay('2026-11-13T00:00:00Z')).toBe(false);
    expect(() => toStageDay('yesterday')).toThrow();
  });

  it('adds days across month, year and leap boundaries', () => {
    expect(addDays(toStageDay('2026-12-31'), 1)).toBe('2027-01-01');
    expect(addDays(toStageDay('2028-02-28'), 1)).toBe('2028-02-29');
    expect(addDays(toStageDay('2026-03-01'), -1)).toBe('2026-02-28');
    expect(addDays(toStageDay('2026-11-13'), 0)).toBe('2026-11-13');
  });

  it('computes start of day and next rollover', () => {
    expect(startOfStageDay(toStageDay('2026-11-13'))).toBe(at('2026-11-13T00:00:00Z'));
    expect(nextRollover(at('2026-11-13T15:30:00Z'))).toBe(at('2026-11-14T00:00:00Z'));
    // Exactly at midnight, the next rollover is the following midnight.
    expect(nextRollover(at('2026-11-14T00:00:00Z'))).toBe(at('2026-11-15T00:00:00Z'));
    expect(nextRollover(at('2026-11-13T23:59:59.999Z'))).toBe(at('2026-11-14T00:00:00Z'));
  });
});
