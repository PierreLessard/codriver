/**
 * `/board clear` and `/board restore`: an admin voids a broken window of a day's board (rally52
 * broke the stage) or one player's time (an abused `/time`). Pure: picking the runs, the window, and
 * the texts.
 *
 * - A **window** clear removes every counted run submitted in [from, to) UTC on that day, and frees
 *   the attempts they used (the stage was broken, so those plays don't count).
 * - A **user** clear removes one player's best run (`which: best`, so their next best counts) or all
 *   their runs (`all`), optionally within a window. Those runs **still count** toward the player's
 *   3 attempts: no free retry. Nothing public is posted unless the admin asks.
 * - Runs are soft-deleted; `/board restore` undoes the server's most recent clear.
 */
import { addDays, DAY_MS, stageDayOf, startOfStageDay } from './clock.js';
import type { AttemptKey } from './attempts-done.js';
import { runAttempt } from './run-rules.js';
import { formatTimeMs } from './time.js';
import type { Run, StageDay } from './types.js';

/** How long the Confirm and Cancel buttons of a preview work. */
export const BOARD_CONFIRM_MS = 2 * 60_000;

export type BoardDayChoice = 'today' | 'yesterday';
export type BoardWhich = 'best' | 'all';

export interface ClearWindow {
  day: StageDay;
  /** Epoch ms, inclusive. */
  fromMs: number;
  /** Epoch ms, exclusive. */
  toMs: number;
  /** Whether it's the whole day (no from/to given). */
  wholeDay: boolean;
}

export interface ClearRequest {
  window: ClearWindow;
  /** A user clear: this player only. Absent: a window clear. */
  userId?: string;
  which: BoardWhich;
}

/** What a confirmed clear does besides soft-deleting its runs (BoardStore.clear applies it). */
export interface ClearPolicy {
  /** Its runs keep using up their attempts (usesAttempt): a *user* clear, so an abuser gets no free retry. */
  countsAttempts: boolean;
  /**
   * The attempt-message claim to drop for a removed run, read when the clear is confirmed: a
   * *window* clear frees the run's attempt, so a later attempt with that number is announced.
   */
  freedClaim(run: Run): AttemptKey | null;
}

export function clearPolicy(req: ClearRequest): ClearPolicy {
  const countsAttempts = req.userId !== undefined;
  return {
    countsAttempts,
    freedClaim: (run) => {
      const a = countsAttempts ? null : runAttempt(run);
      return a ? { guildId: run.guildId, userId: run.userId, day: run.day, attempt: a.attempt } : null;
    },
  };
}

/** `HH:MM` (UTC) as minutes after midnight, `24:00` allowed; null when malformed. */
export function parseClock(text: string): number | null {
  const m = /^([01]?\d|2[0-4]):([0-5]\d)$/.exec(text.trim());
  if (!m) return null;
  const minutes = Number(m[1]) * 60 + Number(m[2]);
  return minutes <= 24 * 60 ? minutes : null;
}

export type WindowError = 'bad-from' | 'bad-to' | 'empty';

/** The [from, to) window on `day`. Defaults: from 00:00, to the end of the day. */
export function clearWindow(day: StageDay, from: string | null, to: string | null): ClearWindow | { error: WindowError } {
  const fromMin = from === null ? 0 : parseClock(from);
  if (fromMin === null) return { error: 'bad-from' };
  const toMin = to === null ? 24 * 60 : parseClock(to);
  if (toMin === null) return { error: 'bad-to' };
  if (fromMin >= toMin) return { error: 'empty' };
  const start = startOfStageDay(day);
  return {
    day,
    fromMs: start + fromMin * 60_000,
    toMs: start + toMin * 60_000,
    wholeDay: from === null && to === null,
  };
}

/** today or yesterday, by the UTC stage day of `now`. */
export function boardDay(choice: BoardDayChoice, now: number): StageDay {
  const today = stageDayOf(now);
  return choice === 'yesterday' ? addDays(today, -1) : today;
}

/**
 * The runs a clear removes, from the guild's counted runs on that day: in the window, then for a
 * user clear only that player's, and with `best` only their fastest (the earliest of equal times).
 */
export function selectRuns(runs: readonly Run[], req: ClearRequest): Run[] {
  const inWindow = runs.filter(
    (r) => r.day === req.window.day && r.deletedAt === null && r.submittedAt >= req.window.fromMs && r.submittedAt < req.window.toMs,
  );
  if (req.userId === undefined) return inWindow;
  const theirs = inWindow.filter((r) => r.userId === req.userId);
  if (req.which === 'all' || theirs.length === 0) return theirs;
  const best = [...theirs].sort((a, b) => a.timeMs - b.timeMs || a.submittedAt - b.submittedAt || a.id - b.id)[0]!;
  return [best];
}

// ---------------------------------------------------------------------------------------------
// Texts

const pad = (n: number) => String(n).padStart(2, '0');
const utcClock = (ms: number) => `${pad(new Date(ms).getUTCHours())}:${pad(new Date(ms).getUTCMinutes())}`;
const EASTERN = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Toronto',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
  timeZoneName: 'short',
});
/** `19:12 EST` (US/Canada Eastern, with EST or EDT). */
export function easternClock(ms: number): string {
  const parts = EASTERN.formatToParts(new Date(ms));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('hour')}:${get('minute')} ${get('timeZoneName')}`;
}

/** `00:00–00:50 UTC (19:00–19:50 EST)`, or `the whole day`. */
export function windowText(w: ClearWindow): string {
  if (w.wholeDay) return 'the whole day';
  const end = w.toMs - startOfStageDay(w.day) === DAY_MS ? '24:00' : utcClock(w.toMs);
  const [fromEt, fromZone] = easternClock(w.fromMs).split(' ');
  const toEt = easternClock(w.toMs);
  // One zone name when both ends share it (19:00–19:50 EST); both across a DST change.
  const eastern = toEt.endsWith(` ${fromZone}`) ? `${fromEt}–${toEt}` : `${fromEt} ${fromZone}–${toEt}`;
  return `${utcClock(w.fromMs)}–${end} UTC (${eastern})`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const sourceText = (r: Run) => (r.source === 'command' ? '/time' : 'a pasted share');
const dayText = (day: StageDay, today: StageDay) => (day === today ? `today (${day})` : day);

/** The ephemeral preview: what Confirm will remove. Mentions here never ping (parse: []). */
export function clearPreview(req: ClearRequest, selected: readonly Run[], today: StageDay): string {
  const day = dayText(req.window.day, today);
  const where = req.window.wholeDay ? '' : `, ${windowText(req.window)}`;
  if (selected.length === 0) {
    return req.userId === undefined
      ? `Nothing to clear: no counted runs on ${day}${where}.`
      : `Nothing to clear: <@${req.userId}> has no counted runs on ${day}${where}.`;
  }
  if (req.userId !== undefined) {
    const lines = selected.map((r) => `• ${formatTimeMs(r.timeMs)} by <@${r.userId}> via ${sourceText(r)} at ${easternClock(r.submittedAt)}`);
    return [
      `This removes ${plural(selected.length, 'run')} from ${day}${where}:`,
      ...lines,
      'They still count toward the player’s 3 attempts. Nothing is posted in the channel unless you chose announce.',
    ].join('\n');
  }
  const players = new Set(selected.map((r) => r.userId)).size;
  return (
    `This removes ${plural(selected.length, 'run')} by ${plural(players, 'player')} from ${day}, ${windowText(req.window)}. ` +
    'Those attempts are freed. Posted recaps are not edited.'
  );
}

/** The one public line after a window clear (and a user clear with announce). No mentions. */
export function clearAnnouncement(req: ClearRequest, today: StageDay): string {
  const day = req.window.day === today ? "today's" : `${req.window.day}'s`;
  if (req.userId !== undefined) return `🧹 An admin removed a time from ${day} board.`;
  const what = req.window.wholeDay ? `${day} board` : `${day} board from ${windowText(req.window)}`;
  return `🧹 An admin cleared ${what} because of a rally52 problem.`;
}

export interface ClearSummary {
  day: StageDay;
  runCount: number;
  fromMs: number;
  toMs: number;
  wholeDay: boolean;
  userId: string | null;
}

/** The ephemeral preview for `/board restore`. */
export function restorePreview(last: ClearSummary | null, restorable: number): string {
  if (!last) return 'Nothing to restore: no clear in this server yet.';
  if (restorable === 0) return `Nothing to restore: the runs of the last clear (${last.day}) were all removed or restored since.`;
  const who = last.userId ? ` for <@${last.userId}>` : '';
  const window = last.wholeDay
    ? 'the whole day'
    : windowText({
        day: last.day,
        fromMs: last.fromMs,
        toMs: last.toMs,
        wholeDay: false,
      });
  return `This puts back ${plural(restorable, 'run')} from the last clear${who} (${last.day}, ${window}).`;
}
