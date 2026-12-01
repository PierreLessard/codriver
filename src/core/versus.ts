/**
 * Head-to-head between two players in one server (/vs). Pure.
 * Only stage days where **both** have a counted run are compared, each day by the two players' best
 * time (the same "best of the day" as the day board, so deleted runs never count). Times are never
 * compared across days.
 */
import { dayStandings } from './standings.js';
import type { Run, StageDay } from './types.js';

export type DuelResult = 'win' | 'loss' | 'tie';

/** One compared day, from `me`'s side. */
export interface Duel {
  day: StageDay;
  myMs: number;
  theirMs: number;
  /** `myMs - theirMs`: negative means `me` was faster. */
  gapMs: number;
  result: DuelResult;
}

export interface Versus {
  /** Oldest first. */
  duels: Duel[];
  wins: number;
  losses: number;
  ties: number;
  /** The day `me` did best against them (most negative gap), or null with no common day. */
  best: Duel | null;
  /** The day `me` did worst (most positive gap), or null. */
  worst: Duel | null;
  /**
   * Who has won the most recent common days in a row, and how many: null when there's no common
   * day or the latest one was a tie.
   */
  streak: { holder: 'me' | 'them'; days: number } | null;
}

/** `me` against `them` over `runs` (one guild's runs; the window is the caller's). */
export function versus(runs: readonly Run[], me: string, them: string): Versus {
  const mine = runs.filter((r) => r.userId === me || r.userId === them);
  const days = [...new Set(mine.map((r) => r.day))].sort();
  const duels: Duel[] = [];
  for (const day of days) {
    const board = dayStandings(mine, day);
    const a = board.find((s) => s.userId === me);
    const b = board.find((s) => s.userId === them);
    if (!a || !b) continue;
    const gapMs = a.bestMs - b.bestMs;
    duels.push({ day, myMs: a.bestMs, theirMs: b.bestMs, gapMs, result: gapMs < 0 ? 'win' : gapMs > 0 ? 'loss' : 'tie' });
  }

  const count = (r: DuelResult) => duels.filter((d) => d.result === r).length;
  // Ties on the gap go to the more recent day (the later one replaces).
  const best = duels.reduce<Duel | null>((acc, d) => (acc === null || d.gapMs <= acc.gapMs ? d : acc), null);
  const worst = duels.reduce<Duel | null>((acc, d) => (acc === null || d.gapMs >= acc.gapMs ? d : acc), null);

  let streak: Versus['streak'] = null;
  const last = duels.at(-1);
  if (last && last.result !== 'tie') {
    let n = 0;
    for (let i = duels.length - 1; i >= 0 && duels[i]!.result === last.result; i--) n++;
    streak = { holder: last.result === 'win' ? 'me' : 'them', days: n };
  }

  return { duels, wins: count('win'), losses: count('loss'), ties: count('tie'), best, worst, streak };
}
