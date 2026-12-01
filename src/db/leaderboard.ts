import type { DatabaseSync } from 'node:sqlite';
import type { DayWindow } from '../core/standings.js';
import type { Run, RunDetails, SplitColour, StageDay, SubmissionSource } from '../core/types.js';

/** A `runs` row as SQLite returns it, optionally LEFT JOINed with its `run_details` row. */
export interface RunRow {
  id: number;
  guild_id: string;
  user_id: string;
  stage_day: string;
  time_ms: number;
  source: string;
  stage_number: number | null;
  message_id: string | null;
  channel_id: string | null;
  submitted_at: number;
  deleted_at: number | null;
  // From run_details: absent without the join, null when the run has no row.
  attempt?: number | null;
  attempts_max?: number | null;
  splits?: string | null;
  surface?: string | null;
  location?: string | null;
  conditions?: string | null;
  turns?: number | null;
  distance_km?: number | null;
  game_rank?: number | null;
  new_pb?: number | null;
}

/** `SELECT … FROM runs` plus its details; use as `${RUNS_WITH_DETAILS} WHERE …`. */
export const RUNS_WITH_DETAILS = `
  SELECT runs.*, d.attempt, d.attempts_max, d.splits, d.surface, d.location, d.conditions, d.turns,
         d.distance_km, d.game_rank, d.new_pb
  FROM runs LEFT JOIN run_details d ON d.run_id = runs.id`;

function toDetails(r: RunRow): RunDetails | undefined {
  if (r.splits === undefined || r.splits === null) return undefined;
  return {
    attempt: r.attempt ?? null,
    attemptsMax: r.attempts_max ?? null,
    splits: [...r.splits] as SplitColour[],
    surface: r.surface ?? null,
    location: r.location ?? null,
    conditions: r.conditions ?? null,
    turns: r.turns ?? null,
    distanceKm: r.distance_km ?? null,
    gameRank: r.game_rank ?? null,
    newPb: r.new_pb === 1,
  };
}

export function toRun(r: RunRow): Run {
  const run: Run = {
    id: r.id,
    guildId: r.guild_id,
    userId: r.user_id,
    day: r.stage_day as StageDay,
    timeMs: r.time_ms,
    source: r.source as SubmissionSource,
    stageNumber: r.stage_number,
    messageId: r.message_id,
    channelId: r.channel_id,
    submittedAt: r.submitted_at,
    deletedAt: r.deleted_at,
  };
  const details = toDetails(r);
  if (details) run.details = details;
  return run;
}

/**
 * A guild's counted (not deleted) runs on the stage days in `window`, with their share details when
 * they have any, for the standings functions.
 */
export function runsInWindow(db: DatabaseSync, guildId: string, window: DayWindow): Run[] {
  const rows = db
    .prepare(
      `${RUNS_WITH_DETAILS}
       WHERE runs.guild_id = ? AND runs.deleted_at IS NULL AND runs.stage_day >= ? AND runs.stage_day <= ?
       ORDER BY runs.stage_day, runs.time_ms, runs.submitted_at, runs.id`,
    )
    .all(guildId, window.from ?? '0000-00-00', window.to) as unknown as RunRow[];
  return rows.map(toRun);
}
