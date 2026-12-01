import type { DatabaseSync } from 'node:sqlite';
import type { RecapStore, UnfinishedClaim } from '../core/schedule.js';
import type { StageDay } from '../core/types.js';

/** Claim tables with the (guild_id, stage_day) claim shape. */
export type ClaimTable = 'recaps' | 'nudges' | 'weekly_recaps';
const CLAIM_TABLES: readonly string[] = ['recaps', 'nudges', 'weekly_recaps'];

/** SQLite-backed claim store over one claim table. */
export function claimStore(db: DatabaseSync, table: ClaimTable): RecapStore {
  // The table name is interpolated into SQL: allow only the known claim tables.
  if (!CLAIM_TABLES.includes(table)) throw new Error(`Unknown claim table: ${String(table)}`);
  const last = db.prepare(`SELECT MAX(stage_day) AS day FROM ${table} WHERE guild_id = ?`);
  const claim = db.prepare(`INSERT OR IGNORE INTO ${table} (guild_id, stage_day, claimed_at) VALUES (?, ?, ?)`);
  const release = db.prepare(
    `DELETE FROM ${table} WHERE guild_id = ? AND stage_day = ? AND posted_at IS NULL AND failed_at IS NULL`,
  );
  const posted = db.prepare(`UPDATE ${table} SET posted_at = ? WHERE guild_id = ? AND stage_day = ?`);
  const failed = db.prepare(`UPDATE ${table} SET failed_at = ?, error = ? WHERE guild_id = ? AND stage_day = ?`);
  const unfinished = db.prepare(
    `SELECT guild_id AS guildId, stage_day AS day, claimed_at AS claimedAt FROM ${table}
     WHERE posted_at IS NULL AND failed_at IS NULL AND claimed_at < ? ORDER BY claimed_at, guild_id`,
  );
  return {
    unfinished: (claimedBefore) => unfinished.all(claimedBefore) as unknown as UnfinishedClaim[],
    lastClaimedDay: (guildId) => ((last.get(guildId) as { day: string | null }).day ?? null) as StageDay | null,
    claim: (guildId, day, now) => Number(claim.run(guildId, day, now).changes) === 1,
    release: (guildId, day) => void release.run(guildId, day),
    markPosted: (guildId, day, now) => void posted.run(now, guildId, day),
    markFailed: (guildId, day, now, error) => void failed.run(now, error.slice(0, 500), guildId, day),
  };
}

/** RecapStore for the daily recap (table `recaps`). */
export function recapStore(db: DatabaseSync): RecapStore {
  return claimStore(db, 'recaps');
}

/** Claim store for the afternoon nudge (table `nudges`). */
export function nudgeStore(db: DatabaseSync): RecapStore {
  return claimStore(db, 'nudges');
}

/** Claim store for the weekly recap (table `weekly_recaps`; stage_day is the Sunday ending the week). */
export function weeklyStore(db: DatabaseSync): RecapStore {
  return claimStore(db, 'weekly_recaps');
}
