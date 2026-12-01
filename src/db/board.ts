import type { DatabaseSync } from 'node:sqlite';
import type { ClearPolicy, ClearRequest, ClearSummary } from '../core/board.js';
import type { StageDay } from '../core/types.js';
import { RUNS_WITH_DETAILS, toRun, type RunRow } from './leaderboard.js';

/**
 * SQL for /board clear and /board restore. The rules live in core; this only applies a chosen set
 * of runs, in one transaction each.
 */
export interface BoardStore {
  /**
   * Soft-delete these runs (those still counted) at `at` and record the clear, applying `policy` to
   * each removed run. Returns how many runs it removed (0: nothing recorded).
   */
  clear(guildId: string, req: ClearRequest, runIds: readonly number[], adminUserId: string, at: number, policy: ClearPolicy): number;
  /** The server's most recent clear not restored yet, and how many of its runs restore would bring back. */
  lastClear(guildId: string): { id: number; summary: ClearSummary; restorable: number } | null;
  /** Undo clear `id`: un-delete its runs that still carry its deleted_at. Returns how many. */
  restore(clearId: number, at: number): number;
}

export function boardStore(db: DatabaseSync): BoardStore {
  const tx = <T>(fn: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };
  const insertClear = db.prepare(
    `INSERT INTO board_clears (guild_id, stage_day, from_ms, to_ms, whole_day, target_user_id, which, counts_attempts, admin_user_id, cleared_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
  );
  const softDelete = db.prepare('UPDATE runs SET deleted_at = ? WHERE id = ? AND guild_id = ? AND deleted_at IS NULL');
  const link = db.prepare('INSERT INTO board_clear_runs (clear_id, run_id) VALUES (?, ?)');
  const byId = db.prepare(`${RUNS_WITH_DETAILS} WHERE runs.id = ?`);
  const dropClaim = db.prepare('DELETE FROM attempts_done WHERE guild_id = ? AND user_id = ? AND stage_day = ? AND attempt = ?');
  const last = db.prepare(
    `SELECT id, stage_day, from_ms, to_ms, whole_day, target_user_id, cleared_at,
            (SELECT COUNT(*) FROM board_clear_runs WHERE clear_id = board_clears.id) AS runs
     FROM board_clears WHERE guild_id = ? AND restored_at IS NULL ORDER BY cleared_at DESC, id DESC LIMIT 1`,
  );
  const restorableCount = db.prepare(
    `SELECT COUNT(*) AS n FROM board_clear_runs cr JOIN runs ON runs.id = cr.run_id
     WHERE cr.clear_id = ? AND runs.deleted_at = ?`,
  );
  const clearedAt = db.prepare('SELECT cleared_at FROM board_clears WHERE id = ? AND restored_at IS NULL');
  const undelete = db.prepare(
    `UPDATE runs SET deleted_at = NULL
     WHERE deleted_at = ? AND id IN (SELECT run_id FROM board_clear_runs WHERE clear_id = ?)`,
  );
  const markRestored = db.prepare('UPDATE board_clears SET restored_at = ? WHERE id = ?');

  const applyClear = (guildId: string, req: ClearRequest, runIds: readonly number[], adminUserId: string, at: number, policy: ClearPolicy): number =>
    tx(() => {
      const { id } = insertClear.get(
        guildId,
        req.window.day,
        req.window.fromMs,
        req.window.toMs,
        req.window.wholeDay ? 1 : 0,
        req.userId ?? null,
        req.which,
        policy.countsAttempts ? 1 : 0,
        adminUserId,
        at,
      ) as { id: number };
      let removed = 0;
      for (const runId of runIds) {
        if (Number(softDelete.run(at, runId, guildId).changes) === 0) continue;
        link.run(id, runId);
        const row = byId.get(runId) as RunRow | undefined;
        const freed = row ? policy.freedClaim(toRun(row)) : null;
        if (freed) dropClaim.run(freed.guildId, freed.userId, freed.day, freed.attempt);
        removed++;
      }
      if (removed === 0) throw new NothingCleared(); // rolls back the empty clear row
      return removed;
    });

  return {
    clear: (guildId, req, runIds, adminUserId, at, policy) => {
      try {
        return applyClear(guildId, req, runIds, adminUserId, at, policy);
      } catch (err) {
        if (err instanceof NothingCleared) return 0;
        throw err;
      }
    },
    lastClear: (guildId) => {
      const row = last.get(guildId) as
        | {
            id: number;
            stage_day: StageDay;
            from_ms: number;
            to_ms: number;
            whole_day: number;
            target_user_id: string | null;
            cleared_at: number;
            runs: number;
          }
        | undefined;
      if (!row) return null;
      const restorable = Number((restorableCount.get(row.id, row.cleared_at) as { n: number }).n);
      return {
        id: row.id,
        restorable,
        summary: {
          day: row.stage_day,
          runCount: Number(row.runs),
          fromMs: row.from_ms,
          toMs: row.to_ms,
          wholeDay: row.whole_day === 1,
          userId: row.target_user_id,
        },
      };
    },
    restore: (clearId, at) =>
      tx(() => {
        const row = clearedAt.get(clearId) as { cleared_at: number } | undefined;
        if (!row) return 0;
        const n = Number(undelete.run(row.cleared_at, clearId).changes);
        markRestored.run(at, clearId);
        return n;
      }),
  };
}

/** Thrown inside the clear transaction when every chosen run was already gone (rolls it back). */
export class NothingCleared extends Error {
  override name = 'NothingCleared';
}
