import { describe, expect, it } from 'vitest';
import type { Run, StageDay } from '../../src/core/types.js';
import { versus } from '../../src/core/versus.js';

let id = 0;
function run(userId: string, day: string, timeMs: number, over: Partial<Run> = {}): Run {
  id++;
  return {
    id,
    guildId: 'g1',
    userId,
    day: day as StageDay,
    timeMs,
    source: 'command',
    stageNumber: null,
    messageId: null,
    channelId: null,
    submittedAt: id,
    deletedAt: null,
    ...over,
  };
}

describe('versus', () => {
  it('compares only days both raced, by each day’s best', () => {
    const v = versus(
      [
        run('me', '2026-11-10', 90_000),
        run('me', '2026-11-10', 85_000), // my best that day
        run('them', '2026-11-10', 88_000),
        run('me', '2026-11-11', 80_000), // they didn't race
        run('them', '2026-11-12', 70_000), // I didn't race
        run('other', '2026-11-12', 60_000), // someone else
      ],
      'me',
      'them',
    );
    expect(v.duels).toEqual([{ day: '2026-11-10', myMs: 85_000, theirMs: 88_000, gapMs: -3_000, result: 'win' }]);
    expect([v.wins, v.losses, v.ties]).toEqual([1, 0, 0]);
  });

  it('counts wins, losses and ties, and the best and worst gap', () => {
    const v = versus(
      [
        run('me', '2026-11-10', 80_000),
        run('them', '2026-11-10', 82_500), // win by 2.5
        run('me', '2026-11-11', 90_000),
        run('them', '2026-11-11', 90_000), // tie
        run('me', '2026-11-12', 95_000),
        run('them', '2026-11-12', 91_000), // loss by 4
        run('me', '2026-11-13', 70_000),
        run('them', '2026-11-13', 70_500), // win by 0.5
      ],
      'me',
      'them',
    );
    expect([v.wins, v.losses, v.ties]).toEqual([2, 1, 1]);
    expect(v.best).toMatchObject({ day: '2026-11-10', gapMs: -2_500 });
    expect(v.worst).toMatchObject({ day: '2026-11-12', gapMs: 4_000 });
    expect(v.streak).toEqual({ holder: 'me', days: 1 });
  });

  it('streak: the run of wins up to the latest common day, for whoever holds it; none after a tie', () => {
    const days = ['2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13'];
    const theyWinLastThree = days.flatMap((d, i) => [run('me', d, 80_000), run('them', d, i === 0 ? 90_000 : 70_000)]);
    expect(versus(theyWinLastThree, 'me', 'them').streak).toEqual({ holder: 'them', days: 3 });
    const endsInTie = [...theyWinLastThree, run('me', '2026-11-14', 75_000), run('them', '2026-11-14', 75_000)];
    expect(versus(endsInTie, 'me', 'them').streak).toBeNull();
    // A day only one of them raced doesn't break the streak (it isn't compared).
    const gap = [...theyWinLastThree, run('them', '2026-11-14', 60_000)];
    expect(versus(gap, 'me', 'them').streak).toEqual({ holder: 'them', days: 3 });
  });

  it('ignores deleted runs: a deleted best falls back to the next one, a day left with one player drops out', () => {
    const v = versus(
      [
        run('me', '2026-11-10', 70_000, { deletedAt: 5 }), // deleted: doesn't count
        run('me', '2026-11-10', 95_000),
        run('them', '2026-11-10', 90_000),
        run('me', '2026-11-11', 80_000),
        run('them', '2026-11-11', 81_000, { deletedAt: 5 }), // their only run that day is gone
      ],
      'me',
      'them',
    );
    expect(v.duels.map((d) => [d.day, d.result, d.myMs])).toEqual([['2026-11-10', 'loss', 95_000]]);
  });

  it('has nothing to say with no common day', () => {
    expect(versus([run('me', '2026-11-10', 1), run('them', '2026-11-11', 1)], 'me', 'them')).toEqual({
      duels: [],
      wins: 0,
      losses: 0,
      ties: 0,
      best: null,
      worst: null,
      streak: null,
    });
  });
});
