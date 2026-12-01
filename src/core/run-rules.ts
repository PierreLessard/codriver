/**
 * Rules about single runs, defined once. The database only stores and queries rows; what `/undo`
 * may take back, which attempts are announced and which runs use up an attempt is decided here.
 */
import type { Run } from './types.js';

/** Whether `/undo` may take this run back. A pasted share is undone by editing or deleting its message. */
export function isUndoable(run: Pick<Run, 'source'>): boolean {
  return run.source === 'command';
}

/** A run's attempt and the day's attempts. Null for a `/time`, or a share that didn't say. */
export function runAttempt(run: Run): { attempt: number; attemptsMax: number } | null {
  const d = run.details;
  if (!d || d.attempt === null || d.attemptsMax === null) return null;
  return { attempt: d.attempt, attemptsMax: d.attemptsMax };
}

/** Whether a counted run gets the "all attempts done" message: the last attempt of the day. */
export function announcesAttempt(run: Run): boolean {
  const a = runAttempt(run);
  return a !== null && a.attempt === a.attemptsMax;
}

/** One of a player's runs on a day, as the attempts rule needs it. */
export interface AttemptRun {
  /** The run, counted or not (`deletedAt`). */
  run: Run;
  /**
   * When the run is deleted by a `/board clear` that is still in force (not restored): whether
   * that clear keeps its runs' attempts used (a *user* clear). Null otherwise.
   */
  clearCountsAttempts: boolean | null;
}

/**
 * Whether a run uses up one of the player's attempts: every counted run, and a run an admin removed
 * in a *user* `/board clear` (no free retry). Runs removed by `/undo`, a deleted or edited
 * message, or a *window* clear (the stage was broken) free their attempt.
 */
export function usesAttempt(r: AttemptRun): boolean {
  return r.run.deletedAt === null || r.clearCountsAttempts === true;
}

/**
 * What a player's runs on a day say about attempts used: how many use an attempt, and the highest
 * attempt number one of them carries (null: none). See attemptsUsed.
 */
export function dayAttempts(runs: readonly AttemptRun[]): { runs: number; highestAttempt: number | null } {
  const using = runs.filter(usesAttempt);
  const numbers = using.map((r) => runAttempt(r.run)?.attempt).filter((a): a is number => a !== undefined);
  return { runs: using.length, highestAttempt: numbers.length > 0 ? Math.max(...numbers) : null };
}
