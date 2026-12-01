import type { DatabaseSync } from 'node:sqlite';
import { isValidRecapDelay, MAX_RECAP_DELAY_MINUTES, MIN_RECAP_DELAY_MINUTES } from '../core/settings.js';
import type { GuildSettings } from '../core/types.js';

interface GuildRow {
  guild_id: string;
  channel_id: string | null;
  recap_delay_minutes: number;
  nudges_enabled: number;
  callouts_enabled: number;
  weekly_enabled: number;
  attempts_done_enabled: number;
}

const GUILD_COLUMNS = 'guild_id, channel_id, recap_delay_minutes, nudges_enabled, callouts_enabled, weekly_enabled, attempts_done_enabled';

function toSettings(r: GuildRow): GuildSettings {
  return {
    guildId: r.guild_id,
    channelId: r.channel_id,
    recapDelayMinutes: r.recap_delay_minutes,
    nudgesEnabled: r.nudges_enabled === 1,
    calloutsEnabled: r.callouts_enabled === 1,
    weeklyEnabled: r.weekly_enabled === 1,
    attemptsDoneEnabled: r.attempts_done_enabled === 1,
  };
}

/** Create the guild row with defaults if it does not exist yet. Safe to call on every event. */
export function ensureGuild(db: DatabaseSync, guildId: string, now: number): void {
  db.prepare('INSERT OR IGNORE INTO guilds (guild_id, created_at) VALUES (?, ?)').run(guildId, now);
}

/** Create the user row with defaults (pings on) if it does not exist yet. Safe to call on every event. */
export function ensureUser(db: DatabaseSync, userId: string, now: number): void {
  db.prepare('INSERT OR IGNORE INTO users (user_id, created_at) VALUES (?, ?)').run(userId, now);
}

/** A guild's settings, or null if the guild has never been seen. */
export function getGuildSettings(db: DatabaseSync, guildId: string): GuildSettings | null {
  const row = db.prepare(`SELECT ${GUILD_COLUMNS} FROM guilds WHERE guild_id = ?`).get(guildId) as GuildRow | undefined;
  return row ? toSettings(row) : null;
}

/** Settings of every guild (the scheduler skips guilds without a channel). */
export function listGuildSettings(db: DatabaseSync): GuildSettings[] {
  const rows = db.prepare(`SELECT ${GUILD_COLUMNS} FROM guilds ORDER BY guild_id`).all() as unknown as GuildRow[];
  return rows.map(toSettings);
}

export type GuildSettingsPatch = Partial<Omit<GuildSettings, 'guildId'>>;

/**
 * Create or update a guild's settings. Fields missing from `patch` keep their current value
 * (or the default for a new guild). Returns the saved settings.
 */
export function saveGuildSettings(db: DatabaseSync, guildId: string, patch: GuildSettingsPatch, now: number): GuildSettings {
  const delay = patch.recapDelayMinutes;
  if (delay !== undefined && !isValidRecapDelay(delay)) {
    throw new RangeError(
      `recapDelayMinutes must be an integer from ${MIN_RECAP_DELAY_MINUTES} to ${MAX_RECAP_DELAY_MINUTES}, got ${delay}`,
    );
  }
  db.exec('BEGIN');
  try {
    ensureGuild(db, guildId, now);
    const current = getGuildSettings(db, guildId)!;
    const next: GuildSettings = { ...current, ...patch, guildId };
    db.prepare(
      'UPDATE guilds SET channel_id = ?, recap_delay_minutes = ?, nudges_enabled = ?, callouts_enabled = ?, weekly_enabled = ?, attempts_done_enabled = ? WHERE guild_id = ?',
    ).run(
      next.channelId,
      next.recapDelayMinutes,
      next.nudgesEnabled ? 1 : 0,
      next.calloutsEnabled ? 1 : 0,
      next.weeklyEnabled ? 1 : 0,
      next.attemptsDoneEnabled ? 1 : 0,
      guildId,
    );
    db.exec('COMMIT');
    return next;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Whether recap and nudge messages may mention this user. Unknown users default to on (opt-out). */
export function getPingsEnabled(db: DatabaseSync, userId: string): boolean {
  const row = db.prepare('SELECT pings_enabled FROM users WHERE user_id = ?').get(userId) as
    | { pings_enabled: number }
    | undefined;
  return row ? row.pings_enabled === 1 : true;
}

/** Set a user's ping preference (creates the user row if needed). */
export function setPingsEnabled(db: DatabaseSync, userId: string, enabled: boolean, now: number): void {
  db.prepare(
    `INSERT INTO users (user_id, pings_enabled, created_at) VALUES (?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET pings_enabled = excluded.pings_enabled`,
  ).run(userId, enabled ? 1 : 0, now);
}

/** Of `userIds`, the ones who have not opted out of pings (for recap `allowedMentions.users`). */
export function pingableUsers(db: DatabaseSync, userIds: readonly string[]): string[] {
  return userIds.filter((id) => getPingsEnabled(db, id));
}

/** Longest display name stored; Discord's own limit is 32, the column allows 100. */
export const MAX_DISPLAY_NAME_LENGTH = 100;

/**
 * Remember a member's display name in one guild (creates the guild and user rows if needed).
 * Writes only when the name changed; blank names are ignored. Returns true if a row was written.
 */
export function rememberMemberName(db: DatabaseSync, guildId: string, userId: string, name: string, now: number): boolean {
  const clean = [...name.trim()].slice(0, MAX_DISPLAY_NAME_LENGTH).join('');
  if (clean === '') return false;
  const row = db.prepare('SELECT display_name FROM member_names WHERE guild_id = ? AND user_id = ?').get(guildId, userId) as
    | { display_name: string }
    | undefined;
  if (row?.display_name === clean) return false;
  ensureGuild(db, guildId, now);
  ensureUser(db, userId, now);
  db.prepare(
    `INSERT INTO member_names (guild_id, user_id, display_name, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (guild_id, user_id) DO UPDATE SET display_name = excluded.display_name, updated_at = excluded.updated_at`,
  ).run(guildId, userId, clean, now);
  return true;
}

/** Saved display names of a guild's members, by user id. */
export function memberNames(db: DatabaseSync, guildId: string): Map<string, string> {
  const rows = db.prepare('SELECT user_id, display_name FROM member_names WHERE guild_id = ?').all(guildId) as unknown as {
    user_id: string;
    display_name: string;
  }[];
  return new Map(rows.map((r) => [r.user_id, r.display_name]));
}
