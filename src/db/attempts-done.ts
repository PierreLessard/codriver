import type { DatabaseSync } from 'node:sqlite';
import type { AttemptClaim, AttemptsDoneStore } from '../core/attempts-done.js';
import type { Run, StageDay } from '../core/types.js';
import { RUNS_WITH_DETAILS, toRun, type RunRow } from './leaderboard.js';

/**
 * Claims for attempt messages (table `attempts_done`), one per guild, player, day and attempt, and
 * the runs they're about. Plain queries: which runs are announced, and with which attempt, is
 * decided in core.
 */
export function attemptsDoneStore(db: DatabaseSync): AttemptsDoneStore {
  const since = db.prepare(`${RUNS_WITH_DETAILS} WHERE runs.deleted_at IS NULL AND runs.submitted_at >= ? ORDER BY runs.submitted_at, runs.id`);
  const playerRuns = db.prepare(
    `${RUNS_WITH_DETAILS}
     WHERE runs.guild_id = ? AND runs.user_id = ? AND runs.stage_day = ? AND runs.deleted_at IS NULL
     ORDER BY runs.submitted_at, runs.id`,
  );
  const claimed = db.prepare('SELECT attempt FROM attempts_done WHERE guild_id = ? AND user_id = ? AND stage_day = ?');
  const open = db.prepare(
    `SELECT guild_id AS guildId, user_id AS userId, stage_day AS day, attempt, claimed_at AS claimedAt FROM attempts_done
     WHERE posted_at IS NULL AND failed_at IS NULL AND claimed_at < ? AND claimed_at >= ?
     ORDER BY claimed_at`,
  );
  const claim = db.prepare(
    'INSERT OR IGNORE INTO attempts_done (guild_id, user_id, stage_day, attempt, claimed_at) VALUES (?, ?, ?, ?, ?)',
  );
  const key = 'guild_id = ? AND user_id = ? AND stage_day = ? AND attempt = ?';
  const release = db.prepare(`DELETE FROM attempts_done WHERE ${key} AND posted_at IS NULL AND failed_at IS NULL`);
  const posted = db.prepare(`UPDATE attempts_done SET posted_at = ? WHERE ${key}`);
  const failed = db.prepare(`UPDATE attempts_done SET failed_at = ?, error = ? WHERE ${key}`);
  const runs = (rows: unknown): Run[] => (rows as RunRow[]).map(toRun);
  return {
    runsSince: (at) => runs(since.all(at)),
    playerRuns: (guildId, userId, day) => runs(playerRuns.all(guildId, userId, day)),
    claimedAttempts: (guildId, userId, day) => (claimed.all(guildId, userId, day) as { attempt: number }[]).map((r) => r.attempt),
    openClaims: (claimedBefore, claimedAfter) =>
      (open.all(claimedBefore, claimedAfter) as unknown as AttemptClaim[]).map((c) => ({ ...c, day: c.day as StageDay })),
    claim: (p, now) => Number(claim.run(p.guildId, p.userId, p.day, p.attempt, now).changes) === 1,
    release: (p) => void release.run(p.guildId, p.userId, p.day, p.attempt),
    markPosted: (p, now) => void posted.run(now, p.guildId, p.userId, p.day, p.attempt),
    markFailed: (p, now, error) => void failed.run(now, error.slice(0, 500), p.guildId, p.userId, p.day, p.attempt),
  };
}
