import type { DatabaseSync } from 'node:sqlite';

/** What Co-Driver stores about one user, across every server. */
export interface UserData {
  /** Runs, including ones already marked deleted (they are still rows in the file). */
  runs: number;
  /** Share details rows of those runs. */
  details: number;
  /** Saved display names (one per server). */
  names: number;
  /** Distinct servers with a run or a saved name. */
  servers: number;
  /** Whether the users row (ping setting) exists. */
  account: boolean;
}

export const NO_DATA: UserData = { runs: 0, details: 0, names: 0, servers: 0, account: false };

export function isEmpty(d: UserData): boolean {
  return d.runs === 0 && d.names === 0 && !d.account;
}

/** Counts of everything stored about `userId` (for the confirmation). Reads only. */
export function userData(db: DatabaseSync, userId: string): UserData {
  const n = (sql: string) => Number((db.prepare(sql).get(userId) as { n: number }).n);
  return {
    runs: n('SELECT COUNT(*) AS n FROM runs WHERE user_id = ?'),
    details: n('SELECT COUNT(*) AS n FROM run_details WHERE run_id IN (SELECT id FROM runs WHERE user_id = ?)'),
    names: n('SELECT COUNT(*) AS n FROM member_names WHERE user_id = ?'),
    servers: Number(
      (
        db
          .prepare(
            `SELECT COUNT(*) AS n FROM (
               SELECT guild_id FROM runs WHERE user_id = ? UNION SELECT guild_id FROM member_names WHERE user_id = ?
             )`,
          )
          .get(userId, userId) as { n: number }
      ).n,
    ),
    account: n('SELECT COUNT(*) AS n FROM users WHERE user_id = ?') > 0,
  };
}

/**
 * Hard-delete everything stored about `userId`, in every server, in one transaction: their share
 * details, runs (including soft-deleted ones), saved display names and users row (ping setting).
 * Explicit deletes, so it doesn't rely on `PRAGMA foreign_keys` (the FK cascades would also cover
 * run_details and member_names). `secure_delete` overwrites the freed content in the file, and a
 * checkpoint flushes the write-ahead log, so the data doesn't linger on disk. Other users, servers,
 * recaps and nudges are untouched; standings simply recompute without the user.
 * Returns what was deleted.
 */
export function forgetUser(db: DatabaseSync, userId: string): UserData {
  const before = (db.prepare('PRAGMA secure_delete').get() as { secure_delete: number }).secure_delete;
  db.exec('PRAGMA secure_delete = ON');
  try {
    db.exec('BEGIN IMMEDIATE');
    let deleted: UserData;
    try {
      deleted = userData(db, userId);
      db.prepare('DELETE FROM run_details WHERE run_id IN (SELECT id FROM runs WHERE user_id = ?)').run(userId);
      db.prepare('DELETE FROM board_clear_runs WHERE run_id IN (SELECT id FROM runs WHERE user_id = ?)').run(userId);
      db.prepare('DELETE FROM runs WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM member_names WHERE user_id = ?').run(userId);
      db.prepare('DELETE FROM attempts_done WHERE user_id = ?').run(userId);
      // /board clears keep their run links (cascade with the runs) but lose who was involved.
      db.prepare('UPDATE board_clears SET target_user_id = NULL WHERE target_user_id = ?').run(userId);
      db.prepare('UPDATE board_clears SET admin_user_id = NULL WHERE admin_user_id = ?').run(userId);
      db.prepare('DELETE FROM users WHERE user_id = ?').run(userId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    // Best effort: a reader may hold the WAL open (e.g. the web page); the next checkpoint gets it.
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      /* not in WAL mode, or busy */
    }
    return deleted;
  } finally {
    db.exec(`PRAGMA secure_delete = ${before ? 'ON' : 'OFF'}`);
  }
}
