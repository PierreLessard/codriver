/** Guild settings rules: the database stores the settings, /setup offers them. */
import type { GuildSettings } from './types.js';

/** Recap delay bounds for /setup, in minutes after 00:00 UTC (the DB only enforces >= 0). */
export const MIN_RECAP_DELAY_MINUTES = 0;
export const MAX_RECAP_DELAY_MINUTES = 720;
/** Matches the column default. */
export const DEFAULT_RECAP_DELAY_MINUTES = 5;

/**
 * A guild's settings before /setup changes anything. The `guilds` column defaults give the same
 * values (test/db/settings.test.ts checks), so a new guild reads back as exactly this.
 */
export const DEFAULT_GUILD_SETTINGS: Readonly<Omit<GuildSettings, 'guildId'>> = {
  channelId: null,
  recapDelayMinutes: DEFAULT_RECAP_DELAY_MINUTES,
  nudgesEnabled: false,
  calloutsEnabled: false,
  weeklyEnabled: false,
  attemptsDoneEnabled: true,
};

/** Whether `minutes` is a recap delay /setup accepts: a whole number within the bounds. */
export function isValidRecapDelay(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes >= MIN_RECAP_DELAY_MINUTES && minutes <= MAX_RECAP_DELAY_MINUTES;
}
