/**
 * Leaderboards. Pure functions: runs in, standings out.
 *
 * - Day board: each player's best time on that stage day, fastest first. Equal times share a rank
 *   (1, 1, 3), and the gap is to the leader's time.
 * - Week and all-time boards: every stage day is a different stage (surface, location, distance),
 *   so times are never compared across days. Instead, each day a player raced scores
 *   1 point + 1 point per driver they beat or tied that day. Equal times share the better rank and
 *   its points: with a and b tied for 1st and c 3rd, a and b score 3 each and c scores 1.
 *   Points are summed over the window; equal totals share a rank.
 * - "Week" is a rolling window: the given day plus the 6 stage days before it (UTC dates).
 * - Deleted runs (`deletedAt` set) never count.
 */
import { addDays } from './clock.js';
import type { PointsStanding, Run, StageDay, Standing } from './types.js';

export type LeaderboardPeriod = 'day' | 'week' | 'all';

export const LEADERBOARD_PERIODS: readonly LeaderboardPeriod[] = ['day', 'week', 'all'];

/** Length of the rolling "week" window, in stage days, including the last day. */
export const WEEK_DAYS = 7;

/** An inclusive range of stage days. `from: null` means "since the beginning". */
export interface DayWindow {
  from: StageDay | null;
  to: StageDay;
}

/** The stage days a leaderboard period covers, ending on `day` (usually today). */
export function periodWindow(period: LeaderboardPeriod, day: StageDay): DayWindow {
  switch (period) {
    case 'day':
      return { from: day, to: day };
    case 'week':
      return { from: addDays(day, -(WEEK_DAYS - 1)), to: day };
    case 'all':
      return { from: null, to: day };
  }
}

/** `YYYY-MM-DD` strings sort chronologically, so plain string comparison is enough. */
export function inWindow(day: StageDay, window: DayWindow): boolean {
  return (window.from === null || day >= window.from) && day <= window.to;
}

function assertOneGuild(runs: readonly Run[]): void {
  const guild = runs[0]?.guildId;
  if (runs.some((r) => r.guildId !== guild)) throw new Error('Standings mix runs from several guilds');
}

/** Best counted run per player, for runs already narrowed to one day. Earliest wins a tie. */
function bestRunPerPlayer(runs: readonly Run[]): Run[] {
  const best = new Map<string, Run>();
  for (const run of runs) {
    if (run.deletedAt !== null) continue;
    const cur = best.get(run.userId);
    if (
      !cur ||
      run.timeMs < cur.timeMs ||
      (run.timeMs === cur.timeMs && (run.submittedAt < cur.submittedAt || (run.submittedAt === cur.submittedAt && run.id < cur.id)))
    ) {
      best.set(run.userId, run);
    }
  }
  return [...best.values()];
}

/**
 * Competition ranking ("1, 1, 3"): sort with `compare`, then give equal `key`s the same rank.
 * `compare` must order by `key` first; anything after that only makes the order deterministic.
 */
function rankBy<T>(items: T[], compare: (a: T, b: T) => number, key: (t: T) => number): Array<T & { rank: number }> {
  const sorted = [...items].sort(compare);
  let rank = 0;
  return sorted.map((item, i) => {
    if (i === 0 || key(item) !== key(sorted[i - 1]!)) rank = i + 1;
    return { ...item, rank };
  });
}

/** The day board: best time per player on `day`, fastest first, with gaps to the leader. */
export function dayStandings(runs: readonly Run[], day: StageDay): Standing[] {
  assertOneGuild(runs);
  const best = bestRunPerPlayer(runs.filter((r) => r.day === day));
  const ranked = rankBy(
    best,
    (a, b) => a.timeMs - b.timeMs || a.submittedAt - b.submittedAt || compareIds(a.userId, b.userId),
    (r) => r.timeMs,
  );
  const leader = ranked[0]?.timeMs ?? 0;
  return ranked.map((r) => {
    const s: Standing = { rank: r.rank, userId: r.userId, bestMs: r.timeMs, gapMs: r.timeMs - leader, day: r.day };
    // The counting run's own details (not another of the player's runs), so displays needn't recompute.
    if (r.details) s.details = r.details;
    return s;
  });
}

/** Points one finishing position is worth on a day with `drivers` players: 1 + drivers beaten or tied. */
export function dayPoints(rank: number, drivers: number): number {
  return drivers - rank + 1;
}

/** The week/all board: points per day (see the top of this file), summed over `window`. */
export function pointsStandings(runs: readonly Run[], window: DayWindow): PointsStanding[] {
  assertOneGuild(runs);
  const byDay = new Map<StageDay, Run[]>();
  for (const run of runs) {
    if (run.deletedAt !== null || !inWindow(run.day, window)) continue;
    const list = byDay.get(run.day);
    if (list) list.push(run);
    else byDay.set(run.day, [run]);
  }

  const totals = new Map<string, Omit<PointsStanding, 'rank'>>();
  for (const [day, dayRuns] of byDay) {
    const board = dayStandings(dayRuns, day);
    for (const s of board) {
      const t = totals.get(s.userId) ?? { userId: s.userId, points: 0, daysRaced: 0, wins: 0 };
      t.points += dayPoints(s.rank, board.length);
      t.daysRaced += 1;
      if (s.rank === 1) t.wins += 1;
      totals.set(s.userId, t);
    }
  }

  return rankBy(
    [...totals.values()],
    (a, b) => b.points - a.points || b.wins - a.wins || compareIds(a.userId, b.userId),
    (t) => t.points,
  ).map(({ rank, userId, points, daysRaced, wins }) => ({ rank, userId, points, daysRaced, wins }));
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
