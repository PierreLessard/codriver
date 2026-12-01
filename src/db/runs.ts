import type { DatabaseSync } from 'node:sqlite';
import type { NewRun, RunStore } from '../core/submit.js';
import type { Run, StageDay } from '../core/types.js';
import { RUNS_WITH_DETAILS, toRun, type RunRow } from './leaderboard.js';

/**
 * SQLite-backed RunStore (table `runs`). Runs are never hard-deleted: a deleted or edited-away run
 * gets `deleted_at` and stops counting. The guild and user rows must exist first (ensureGuild,
 * ensureUser).
 */
export function runStore(db: DatabaseSync): RunStore {
  const insertOne = db.prepare(
    `INSERT INTO runs (guild_id, user_id, stage_day, time_ms, source, stage_number, message_id, channel_id, submitted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING *`,
  );
  const byMessage = db.prepare('SELECT * FROM runs WHERE message_id = ? AND deleted_at IS NULL ORDER BY id');
  const markDeleted = db.prepare('UPDATE runs SET deleted_at = ? WHERE message_id = ? AND deleted_at IS NULL');
  const best = db.prepare(
    `SELECT MIN(time_ms) AS best FROM runs
     WHERE guild_id = ? AND user_id = ? AND stage_day = ? AND deleted_at IS NULL
       AND (? IS NULL OR message_id IS NULL OR message_id <> ?)`,
  );
  const guildBest = db.prepare(
    `SELECT MIN(time_ms) AS best FROM runs
     WHERE guild_id = ? AND stage_day = ? AND deleted_at IS NULL
       AND (? IS NULL OR message_id IS NULL OR message_id <> ?)`,
  );
  const maxStage = db.prepare(
    `SELECT MAX(stage_number) AS stage FROM runs
     WHERE guild_id = ? AND stage_day = ? AND deleted_at IS NULL AND stage_number IS NOT NULL
       AND (? IS NULL OR message_id IS NULL OR message_id <> ?)
       AND (? IS NULL OR stage_number <= ?)`,
  );
  const previousStageDay = db.prepare(
    `SELECT stage_day AS day, MIN(stage_number) AS lowest FROM runs
     WHERE guild_id = ? AND stage_day < ? AND deleted_at IS NULL AND stage_number IS NOT NULL
     GROUP BY stage_day ORDER BY stage_day DESC LIMIT 1`,
  );
  const seenBefore = db.prepare(
    `SELECT EXISTS (
       SELECT 1 FROM runs
       WHERE guild_id = ? AND stage_number = ? AND stage_day < ? AND deleted_at IS NULL
     ) AS seen`,
  );
  // The player's counted runs that day, newest first (undoLatest picks one inside a transaction).
  const latestFirst = db.prepare(
    `${RUNS_WITH_DETAILS}
     WHERE runs.guild_id = ? AND runs.user_id = ? AND runs.stage_day = ? AND runs.deleted_at IS NULL
     ORDER BY runs.submitted_at DESC, runs.id DESC`,
  );
  const markRunDeleted = db.prepare('UPDATE runs SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL');

  const insertDetails = db.prepare(
    `INSERT INTO run_details
       (run_id, attempt, attempts_max, splits, surface, location, conditions, turns, distance_km, game_rank, new_pb)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  // All of a player's runs that day, with the counts_attempts flag of the /board clear that
  // removed each one, when it is still in force: not restored, and the run still carries its deleted_at.
  const attemptRuns = db.prepare(
    `SELECT r.*, (
       SELECT MAX(c.counts_attempts) FROM board_clear_runs cr JOIN board_clears c ON c.id = cr.clear_id
       WHERE cr.run_id = r.id AND c.restored_at IS NULL AND r.deleted_at = c.cleared_at
     ) AS clear_counts_attempts
     FROM (${RUNS_WITH_DETAILS} WHERE runs.guild_id = ? AND runs.user_id = ? AND runs.stage_day = ?) r
     ORDER BY r.submitted_at, r.id`,
  );
  /** Insert runs and their details. Callers wrap it in a transaction. */
  const insertAll = (runs: readonly NewRun[]): Run[] =>
    runs.map((r) => {
      const run = toRun(
        insertOne.get(
          r.guildId,
          r.userId,
          r.day,
          r.timeMs,
          r.source,
          r.stageNumber,
          r.messageId,
          r.channelId,
          r.submittedAt,
        ) as unknown as RunRow,
      );
      const d = r.details;
      if (d) {
        writeDetails(run.id, d);
        run.details = { ...d, splits: [...d.splits] };
      }
      return run;
    });

  const writeDetails = (runId: number, d: NonNullable<NewRun['details']>) =>
    insertDetails.run(runId, d.attempt, d.attemptsMax, d.splits.join(''), d.surface, d.location, d.conditions, d.turns, d.distanceKm, d.gameRank, d.newPb ? 1 : 0);

  const inTransaction = <T>(fn: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };

  return {
    insert: (runs) => inTransaction(() => insertAll(runs)),
    forMessage: (messageId) => (byMessage.all(messageId) as unknown as RunRow[]).map(toRun),
    markMessageDeleted: (messageId, at) => Number(markDeleted.run(at, messageId).changes),
    replaceMessage: (messageId, runs, at) =>
      inTransaction(() => {
        markDeleted.run(at, messageId);
        return insertAll(runs);
      }),
    bestOfDay: (guildId: string, userId: string, day: StageDay, excludeMessageId?: string) => {
      const ex = excludeMessageId ?? null;
      return (best.get(guildId, userId, day, ex, ex) as { best: number | null }).best;
    },
    undoLatest: (guildId, userId, day, at, eligible) =>
      // IMMEDIATE, so finding and marking the run can't interleave with another /undo.
      inTransaction(() => {
        const run = (latestFirst.all(guildId, userId, day) as unknown as RunRow[]).map(toRun).find(eligible);
        if (!run) return null;
        markRunDeleted.run(at, run.id);
        return { ...run, deletedAt: at };
      }),
    maxStageOnDay: (guildId, day, excludeMessageId, ceiling) => {
      const ex = excludeMessageId ?? null;
      const top = ceiling ?? null;
      return (maxStage.get(guildId, day, ex, ex, top, top) as { stage: number | null }).stage;
    },
    previousStageDay: (guildId, day) => {
      const row = previousStageDay.get(guildId, day) as { day: StageDay; lowest: number } | undefined;
      return row ? { day: row.day, lowestStage: Number(row.lowest) } : null;
    },
    stageSeenBefore: (guildId, stage, day) => (seenBefore.get(guildId, stage, day) as { seen: number }).seen === 1,
    guildBestOfDay: (guildId, day, excludeMessageId) => {
      const ex = excludeMessageId ?? null;
      return (guildBest.get(guildId, day, ex, ex) as { best: number | null }).best;
    },
    attemptRuns: (guildId, userId, day) =>
      (attemptRuns.all(guildId, userId, day) as unknown as (RunRow & { clear_counts_attempts: number | null })[]).map((r) => ({
        run: toRun(r),
        clearCountsAttempts: r.clear_counts_attempts === null ? null : r.clear_counts_attempts === 1,
      })),
  };
}
