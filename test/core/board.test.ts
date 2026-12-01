import { describe, expect, it } from 'vitest';
import { boardDay, clearAnnouncement, clearPolicy, clearPreview, clearWindow, easternClock, parseClock, restorePreview, selectRuns, windowText, type ClearWindow } from '../../src/core/board.js';
import { toStageDay } from '../../src/core/clock.js';
import type { Run } from '../../src/core/types.js';

const DAY = toStageDay('2026-11-17');
const at = (hhmm: string, day = '2026-11-17') => Date.parse(`${day}T${hhmm}:00Z`);
let id = 0;
const run = (userId: string, timeMs: number, submitted: string, over: Partial<Run> = {}): Run => ({
  id: ++id,
  guildId: 'g1',
  userId,
  day: DAY,
  timeMs,
  source: 'command',
  stageNumber: null,
  messageId: null,
  channelId: null,
  submittedAt: at(submitted),
  deletedAt: null,
  ...over,
});
const win = (from: string | null, to: string | null) => clearWindow(DAY, from, to) as ClearWindow;

describe('parseClock', () => {
  it.each([
    ['00:00', 0],
    ['0:50', 50],
    ['19:30', 1170],
    ['24:00', 1440],
    [' 07:05 ', 425],
  ])('%j -> %i', (t, m) => expect(parseClock(t)).toBe(m));
  it.each(['24:01', '25:00', '7', '07:60', '7pm', '', '-1:00'])('%j is refused', (t) => expect(parseClock(t)).toBeNull());
});

describe('clearWindow', () => {
  it('no from/to: the whole day, [00:00, next 00:00)', () => {
    expect(win(null, null)).toEqual({ day: DAY, fromMs: at('00:00'), toMs: at('00:00', '2026-11-18'), wholeDay: true });
  });
  it('from only, to only, both', () => {
    expect(win('19:00', null)).toMatchObject({ fromMs: at('19:00'), toMs: at('00:00', '2026-11-18'), wholeDay: false });
    expect(win(null, '00:50')).toMatchObject({ fromMs: at('00:00'), toMs: at('00:50'), wholeDay: false });
    expect(win('00:00', '24:00')).toMatchObject({ wholeDay: false, toMs: at('00:00', '2026-11-18') });
  });
  it.each([
    ['from = to', '01:00', '01:00', 'empty'],
    ['from > to', '02:00', '01:00', 'empty'],
    ['bad from', 'noon', null, 'bad-from'],
    ['bad to', null, '25:00', 'bad-to'],
  ] as const)('%s', (_n, from, to, error) => expect(clearWindow(DAY, from, to)).toEqual({ error }));
});

describe('boardDay', () => {
  it('today and yesterday by the UTC stage day, across midnight', () => {
    expect(boardDay('today', at('00:00'))).toBe('2026-11-17');
    expect(boardDay('yesterday', at('00:00'))).toBe('2026-11-16');
    expect(boardDay('today', at('23:59'))).toBe('2026-11-17');
  });
});

describe('clearPolicy', () => {
  const share = run('a', 70_000, '00:10', {
    source: 'share',
    details: { attempt: 2, attemptsMax: 3, splits: [], surface: null, location: null, conditions: null, turns: null, distanceKm: null, gameRank: null, newPb: false },
  });
  it('a window clear frees each run\'s attempt claim; a user clear keeps the attempts used and the claims', () => {
    const window = clearPolicy({ window: win(null, null), which: 'all' });
    expect(window.countsAttempts).toBe(false);
    expect(window.freedClaim(share)).toEqual({ guildId: 'g1', userId: 'a', day: DAY, attempt: 2 });
    expect(window.freedClaim(run('a', 70_000, '00:10'))).toBeNull(); // /time: no attempt, no claim
    const user = clearPolicy({ window: win(null, null), which: 'best', userId: 'a' });
    expect(user.countsAttempts).toBe(true);
    expect(user.freedClaim(share)).toBeNull();
  });
});

describe('selectRuns', () => {
  const runs = [
    run('a', 90_000, '00:10'),
    run('b', 80_000, '00:49'),
    run('a', 85_000, '00:50'), // at the window's end: not included
    run('a', 85_000, '12:00'),
    run('c', 70_000, '00:20', { deletedAt: 1 }), // already deleted: never selected
    run('b', 75_000, '13:00', { day: toStageDay('2026-11-16') }), // another day
  ];
  it('a window clear: every counted run in [from, to)', () => {
    expect(selectRuns(runs, { window: win('00:00', '00:50'), which: 'best' }).map((r) => r.timeMs)).toEqual([90_000, 80_000]);
  });
  it('an empty window selects nothing', () => {
    expect(selectRuns(runs, { window: win('03:00', '04:00'), which: 'best' })).toEqual([]);
  });
  it("a user clear, best: their fastest (the earliest of equal times), so their next best counts", () => {
    const best = selectRuns(runs, { window: win(null, null), userId: 'a', which: 'best' });
    expect(best.map((r) => [r.timeMs, r.submittedAt])).toEqual([[85_000, at('00:50')]]);
  });
  it('a user clear, all, within a window', () => {
    expect(selectRuns(runs, { window: win('00:00', '01:00'), userId: 'a', which: 'all' }).map((r) => r.timeMs)).toEqual([90_000, 85_000]);
  });
  it('a user with no runs', () => {
    expect(selectRuns(runs, { window: win(null, null), userId: 'z', which: 'best' })).toEqual([]);
  });
});

describe('texts', () => {
  it('Eastern time, with EST in winter and EDT in summer', () => {
    expect(easternClock(at('00:12'))).toBe('19:12 EST');
    expect(easternClock(Date.parse('2026-07-01T00:12:00Z'))).toBe('20:12 EDT');
  });
  it('window text', () => {
    expect(windowText(win('00:00', '00:50'))).toBe('00:00–00:50 UTC (19:00–19:50 EST)');
    expect(windowText(win('23:00', null))).toBe('23:00–24:00 UTC (18:00–19:00 EST)');
    expect(windowText(win(null, null))).toBe('the whole day');
  });
  it('the window preview, the user preview and the empty preview', () => {
    const runs = [run('a', 90_000, '00:10'), run('b', 80_000, '00:49')];
    expect(clearPreview({ window: win('00:00', '00:50'), which: 'best' }, runs, DAY)).toBe(
      'This removes 2 runs by 2 players from today (2026-11-17), 00:00–00:50 UTC (19:00–19:50 EST). Those attempts are freed. Posted recaps are not edited.',
    );
    expect(clearPreview({ window: win(null, null), userId: 'a', which: 'best' }, [runs[0]!], DAY)).toBe(
      'This removes 1 run from today (2026-11-17):\n• 1:30.000 by <@a> via /time at 19:10 EST\n' +
        'They still count toward the player’s 3 attempts. Nothing is posted in the channel unless you chose announce.',
    );
    expect(clearPreview({ window: win('03:00', '04:00'), which: 'best' }, [], toStageDay('2026-11-18'))).toBe(
      'Nothing to clear: no counted runs on 2026-11-17, 03:00–04:00 UTC (22:00–23:00 EST).',
    );
  });
  it('announcements name nobody', () => {
    expect(clearAnnouncement({ window: win('00:00', '00:50'), which: 'best' }, DAY)).toBe(
      "🧹 An admin cleared today's board from 00:00–00:50 UTC (19:00–19:50 EST) because of a rally52 problem.",
    );
    expect(clearAnnouncement({ window: win(null, null), which: 'best' }, toStageDay('2026-11-18'))).toBe(
      "🧹 An admin cleared 2026-11-17's board because of a rally52 problem.",
    );
    expect(clearAnnouncement({ window: win(null, null), userId: 'a', which: 'all' }, DAY)).toBe("🧹 An admin removed a time from today's board.");
  });
  it('restore previews', () => {
    expect(restorePreview(null, 0)).toBe('Nothing to restore: no clear in this server yet.');
    const summary = { day: DAY, runCount: 2, fromMs: at('00:00'), toMs: at('00:50'), wholeDay: false, userId: null };
    expect(restorePreview(summary, 2)).toBe('This puts back 2 runs from the last clear (2026-11-17, 00:00–00:50 UTC (19:00–19:50 EST)).');
    expect(restorePreview({ ...summary, userId: 'a', wholeDay: true }, 1)).toBe('This puts back 1 run from the last clear for <@a> (2026-11-17, the whole day).');
  });
});
