/**
 * Streaks and medals for one player in one guild. Pure functions over stored runs.
 *
 * - A streak is a run of consecutive stage days (UTC dates) with at least one counted run.
 *   A missed day breaks it. Today not raced yet does not: until 00:00 UTC the current streak
 *   still counts back from yesterday.
 * - Medals come from each finished day's standings (days before today). Ties share medals the same
 *   way they share ranks: two drivers tied for 1st both get 🥇 and the next driver gets 🥉.
 * - Deleted runs never count, and runs dated after `today` are ignored.
 */
import { addDays } from './clock.js';
import { dayStandings } from './standings.js';
import type { Run, StageDay } from './types.js';

export interface StreakStats {
  /** Consecutive days up to today, or up to yesterday if today isn't raced yet. 0 if broken. */
  current: number;
  longest: number;
  /** Whether the player has a counted run today. */
  racedToday: boolean;
}

export interface MedalCounts {
  gold: number;
  silver: number;
  bronze: number;
}

function countedDays(runs: readonly Run[], userId: string, today: StageDay): Set<StageDay> {
  const days = new Set<StageDay>();
  for (const r of runs) {
    if (r.userId === userId && r.deletedAt === null && r.day <= today) days.add(r.day);
  }
  return days;
}

export function streakStats(runs: readonly Run[], userId: string, today: StageDay): StreakStats {
  const days = countedDays(runs, userId, today);
  const racedToday = days.has(today);

  let current = 0;
  for (let d = racedToday ? today : addDays(today, -1); days.has(d); d = addDays(d, -1)) current++;

  let longest = 0;
  let run = 0;
  let prev: StageDay | null = null;
  for (const d of [...days].sort()) {
    run = prev !== null && addDays(prev, 1) === d ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = d;
  }

  return { current, longest, racedToday };
}

/** Medals from finished days only (before `today`); runs must all be from one guild. */
export function medalCounts(runs: readonly Run[], userId: string, today: StageDay): MedalCounts {
  const counts: MedalCounts = { gold: 0, silver: 0, bronze: 0 };
  const byDay = new Map<StageDay, Run[]>();
  for (const r of runs) {
    if (r.day >= today) continue;
    const list = byDay.get(r.day);
    if (list) list.push(r);
    else byDay.set(r.day, [r]);
  }
  for (const [day, dayRuns] of byDay) {
    const mine = dayStandings(dayRuns, day).find((s) => s.userId === userId);
    if (mine?.rank === 1) counts.gold++;
    else if (mine?.rank === 2) counts.silver++;
    else if (mine?.rank === 3) counts.bronze++;
  }
  return counts;
}
