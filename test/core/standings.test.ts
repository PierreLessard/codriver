import { describe, expect, it } from 'vitest';
import { toStageDay } from '../../src/core/clock.js';
import { dayPoints, dayStandings, inWindow, periodWindow, pointsStandings } from '../../src/core/standings.js';
import type { Run } from '../../src/core/types.js';

const D = toStageDay;
let nextId = 1;
function run(userId: string, day: string, timeMs: number, extra: Partial<Run> = {}): Run {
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

describe('periodWindow', () => {
  it('day is just that day', () => {
    expect(periodWindow('day', D('2026-11-13'))).toEqual({ from: '2026-11-13', to: '2026-11-13' });
  });
  it('week is the day plus the 6 before it, across a month boundary', () => {
    expect(periodWindow('week', D('2026-12-03'))).toEqual({ from: '2026-11-27', to: '2026-12-03' });
  });
  it('all has no start', () => {
    expect(periodWindow('all', D('2026-11-13'))).toEqual({ from: null, to: '2026-11-13' });
  });
  it('inWindow is inclusive at both ends', () => {
    const w = periodWindow('week', D('2026-11-13'));
    expect(inWindow(D('2026-11-07'), w)).toBe(true);
    expect(inWindow(D('2026-11-13'), w)).toBe(true);
    expect(inWindow(D('2026-11-06'), w)).toBe(false);
    expect(inWindow(D('2026-11-14'), w)).toBe(false);
    expect(inWindow(D('1999-01-01'), periodWindow('all', D('2026-11-13')))).toBe(true);
  });
});

describe('dayStandings', () => {
  const day = D('2026-11-13');

  it('keeps the best run per player and ranks fastest first with gaps', () => {
    const s = dayStandings(
      [run('ana', day, 95_000), run('ana', day, 93_500), run('bo', day, 94_000), run('cy', day, 99_999), run('bo', day, 96_000)],
      day,
    );
    expect(s).toEqual([
      { rank: 1, userId: 'ana', bestMs: 93_500, gapMs: 0, day },
      { rank: 2, userId: 'bo', bestMs: 94_000, gapMs: 500, day },
      { rank: 3, userId: 'cy', bestMs: 99_999, gapMs: 6_499, day },
    ]);
  });

  it('ties share a rank and the next rank is skipped', () => {
    const s = dayStandings([run('a', day, 90_000), run('b', day, 91_000), run('c', day, 91_000), run('d', day, 92_000)], day);
    expect(s.map((x) => [x.userId, x.rank])).toEqual([
      ['a', 1],
      ['b', 2],
      ['c', 2],
      ['d', 4],
    ]);
  });

  it('orders a tie by who set the time first', () => {
    const late = run('early-id', day, 90_000, { submittedAt: 2_000 });
    const early = run('late-id', day, 90_000, { submittedAt: 1_000 });
    expect(dayStandings([late, early], day).map((x) => [x.userId, x.rank])).toEqual([
      ['late-id', 1],
      ['early-id', 1],
    ]);
  });

  it('ignores deleted runs, even when they were the fastest', () => {
    const s = dayStandings([run('a', day, 80_000, { deletedAt: 5 }), run('a', day, 95_000), run('b', day, 85_000, { deletedAt: 5 })], day);
    expect(s).toEqual([{ rank: 1, userId: 'a', bestMs: 95_000, gapMs: 0, day }]);
  });

  it('ignores other days', () => {
    const s = dayStandings([run('a', '2026-11-12', 1_000), run('b', day, 90_000), run('c', '2026-11-14', 1_000)], day);
    expect(s.map((x) => x.userId)).toEqual(['b']);
  });

  it('is empty with no runs', () => {
    expect(dayStandings([], day)).toEqual([]);
  });

  it('refuses runs from several guilds', () => {
    expect(() => dayStandings([run('a', day, 1), run('b', day, 2, { guildId: 'g2' })], day)).toThrow(/several guilds/);
  });
});

describe('pointsStandings', () => {
  it('scores 1 point plus 1 per driver beaten or tied, per day', () => {
    expect(dayPoints(1, 3)).toBe(3);
    expect(dayPoints(3, 3)).toBe(1);
    expect(dayPoints(1, 1)).toBe(1);
  });

  it('counts a tied driver as well as beaten ones (the wording in the embed footer)', () => {
    // Three drivers tied: each beat nobody and tied two, so 1 + 2 = 3 each.
    const s = pointsStandings(
      [run('a', '2026-11-13', 90_000), run('b', '2026-11-13', 90_000), run('c', '2026-11-13', 90_000)],
      periodWindow('day', D('2026-11-13')),
    );
    expect(s.map((x) => [x.userId, x.rank, x.points])).toEqual([
      ['a', 1, 3],
      ['b', 1, 3],
      ['c', 1, 3],
    ]);
  });

  it('sums points over the window and never compares times across days', () => {
    const runs = [
      // Day 1 (short stage): a 1st, b 2nd, c 3rd -> 3, 2, 1
      run('a', '2026-11-11', 60_000),
      run('b', '2026-11-11', 61_000),
      run('c', '2026-11-11', 62_000),
      // Day 2 (long stage): c 1st, a 2nd -> 2, 1
      run('c', '2026-11-12', 150_000),
      run('a', '2026-11-12', 151_000),
      // Day 3: b alone -> 1
      run('b', '2026-11-13', 90_000),
    ];
    const s = pointsStandings(runs, periodWindow('week', D('2026-11-13')));
    expect(s).toEqual([
      { rank: 1, userId: 'a', points: 4, daysRaced: 2, wins: 1 },
      { rank: 2, userId: 'b', points: 3, daysRaced: 2, wins: 1 },
      { rank: 2, userId: 'c', points: 3, daysRaced: 2, wins: 1 },
    ]);
  });

  it('gives tied drivers on a day the same points and both a win', () => {
    const s = pointsStandings(
      [run('a', '2026-11-13', 90_000), run('b', '2026-11-13', 90_000), run('c', '2026-11-13', 95_000)],
      periodWindow('day', D('2026-11-13')),
    );
    expect(s).toEqual([
      { rank: 1, userId: 'a', points: 3, daysRaced: 1, wins: 1 },
      { rank: 1, userId: 'b', points: 3, daysRaced: 1, wins: 1 },
      { rank: 3, userId: 'c', points: 1, daysRaced: 1, wins: 0 },
    ]);
  });

  it('only counts days inside the window', () => {
    const runs = [run('old', '2026-11-06', 1_000), run('new', '2026-11-07', 1_000), run('future', '2026-11-14', 1_000)];
    expect(pointsStandings(runs, periodWindow('week', D('2026-11-13'))).map((s) => s.userId)).toEqual(['new']);
    expect(pointsStandings(runs, periodWindow('all', D('2026-11-13'))).map((s) => s.userId)).toEqual(['new', 'old']);
  });

  it('ignores deleted runs and does not count a day with only deleted runs as raced', () => {
    const runs = [
      run('a', '2026-11-12', 50_000, { deletedAt: 1 }),
      run('b', '2026-11-12', 60_000),
      run('a', '2026-11-13', 70_000, { deletedAt: 1 }),
    ];
    expect(pointsStandings(runs, periodWindow('week', D('2026-11-13')))).toEqual([
      { rank: 1, userId: 'b', points: 1, daysRaced: 1, wins: 1 },
    ]);
  });

  it('breaks the display order of equal points by wins, but keeps the shared rank', () => {
    const runs = [
      // Day 1: x 1st (2), y 2nd (1)
      run('x', '2026-11-12', 1_000),
      run('y', '2026-11-12', 2_000),
      // Day 2: z 1st (3), y 2nd (2), x 3rd (1)
      run('z', '2026-11-13', 1_000),
      run('y', '2026-11-13', 2_000),
      run('x', '2026-11-13', 3_000),
    ];
    // x: 3 pts 1 win, y: 3 pts 0 wins, z: 3 pts 1 win
    expect(pointsStandings(runs, periodWindow('all', D('2026-11-13'))).map((s) => [s.userId, s.rank, s.wins])).toEqual([
      ['x', 1, 1],
      ['z', 1, 1],
      ['y', 1, 0],
    ]);
  });
});
