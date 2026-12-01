import { describe, expect, it } from 'vitest';
import { toStageDay } from '../../src/core/clock.js';
import { medalCounts, streakStats } from '../../src/core/streaks.js';
import type { Run } from '../../src/core/types.js';

const D = toStageDay;
let nextId = 1;
function run(userId: string, day: string, timeMs = 60_000, extra: Partial<Run> = {}): Run {
  const id = nextId++;
  return {
    id,
    guildId: 'g1',
    userId,
    day: D(day),
    timeMs,
    source: 'command',
    stageNumber: null,
    messageId: null,
    channelId: null,
    submittedAt: Date.parse(`${day}T12:00:00Z`) + id,
    deletedAt: null,
    ...extra,
  };
}
const days = (userId: string, ...ds: string[]) => ds.map((d) => run(userId, d));

describe('streakStats', () => {
  it('is zero for someone who never raced', () => {
    expect(streakStats([], 'a', D('2026-11-13'))).toEqual({ current: 0, longest: 0, racedToday: false });
  });

  it('counts back from today when today is raced', () => {
    const runs = days('a', '2026-11-11', '2026-11-12', '2026-11-13');
    expect(streakStats(runs, 'a', D('2026-11-13'))).toEqual({ current: 3, longest: 3, racedToday: true });
  });

  it('does not break because today is not raced yet', () => {
    const runs = days('a', '2026-11-11', '2026-11-12');
    expect(streakStats(runs, 'a', D('2026-11-13'))).toEqual({ current: 2, longest: 2, racedToday: false });
  });

  it('breaks once a whole day is missed', () => {
    const runs = days('a', '2026-11-10', '2026-11-11');
    expect(streakStats(runs, 'a', D('2026-11-13')).current).toBe(0);
    expect(streakStats(runs, 'a', D('2026-11-13')).longest).toBe(2);
  });

  it('keeps the longest streak separate from the current one', () => {
    const runs = days('a', '2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-12', '2026-11-13');
    expect(streakStats(runs, 'a', D('2026-11-13'))).toEqual({ current: 2, longest: 4, racedToday: true });
  });

  it('runs across a month boundary', () => {
    const runs = days('a', '2026-10-30', '2026-10-31', '2026-11-01');
    expect(streakStats(runs, 'a', D('2026-11-01')).current).toBe(3);
  });

  it('runs across a year boundary, including from yesterday', () => {
    const runs = days('a', '2026-12-30', '2026-12-31');
    expect(streakStats(runs, 'a', D('2027-01-01'))).toEqual({ current: 2, longest: 2, racedToday: false });
    expect(streakStats([...runs, run('a', '2027-01-01')], 'a', D('2027-01-01')).current).toBe(3);
  });

  it('handles Feb 29 in a leap year', () => {
    const runs = days('a', '2028-02-28', '2028-02-29', '2028-03-01');
    expect(streakStats(runs, 'a', D('2028-03-01')).current).toBe(3);
  });

  it('counts a day once however many runs it has', () => {
    const runs = [run('a', '2026-11-12'), run('a', '2026-11-12'), run('a', '2026-11-13')];
    expect(streakStats(runs, 'a', D('2026-11-13')).current).toBe(2);
  });

  it('ignores deleted runs, other players and future days', () => {
    const runs = [
      run('a', '2026-11-12', 60_000, { deletedAt: 1 }),
      run('b', '2026-11-12'),
      run('a', '2026-11-13'),
      run('a', '2026-11-14'),
    ];
    expect(streakStats(runs, 'a', D('2026-11-13'))).toEqual({ current: 1, longest: 1, racedToday: true });
  });
});

describe('medalCounts', () => {
  it('counts places from finished days only', () => {
    const runs = [
      // 11-11: a 1st, b 2nd, c 3rd
      run('a', '2026-11-11', 60_000),
      run('b', '2026-11-11', 61_000),
      run('c', '2026-11-11', 62_000),
      // 11-12: b 1st, c 2nd, a 3rd, d 4th
      run('b', '2026-11-12', 60_000),
      run('c', '2026-11-12', 61_000),
      run('a', '2026-11-12', 62_000),
      run('d', '2026-11-12', 63_000),
      // today: a would win, but today isn't finished
      run('a', '2026-11-13', 1_000),
    ];
    const today = D('2026-11-13');
    expect(medalCounts(runs, 'a', today)).toEqual({ gold: 1, silver: 0, bronze: 1 });
    expect(medalCounts(runs, 'b', today)).toEqual({ gold: 1, silver: 1, bronze: 0 });
    expect(medalCounts(runs, 'd', today)).toEqual({ gold: 0, silver: 0, bronze: 0 });
  });

  it('shares medals on ties, like ranks (1, 1, 3)', () => {
    const runs = [run('a', '2026-11-12', 60_000), run('b', '2026-11-12', 60_000), run('c', '2026-11-12', 61_000)];
    const today = D('2026-11-13');
    expect(medalCounts(runs, 'a', today)).toEqual({ gold: 1, silver: 0, bronze: 0 });
    expect(medalCounts(runs, 'b', today)).toEqual({ gold: 1, silver: 0, bronze: 0 });
    expect(medalCounts(runs, 'c', today)).toEqual({ gold: 0, silver: 0, bronze: 1 });
  });

  it('ignores deleted runs when placing a day', () => {
    const runs = [run('a', '2026-11-12', 60_000), run('b', '2026-11-12', 50_000, { deletedAt: 1 })];
    expect(medalCounts(runs, 'a', D('2026-11-13'))).toEqual({ gold: 1, silver: 0, bronze: 0 });
  });

  it('counts yesterday as finished right after midnight', () => {
    const runs = [run('a', '2026-12-31', 60_000)];
    expect(medalCounts(runs, 'a', D('2026-12-31')).gold).toBe(0);
    expect(medalCounts(runs, 'a', D('2027-01-01')).gold).toBe(1);
  });
});
