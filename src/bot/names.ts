import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../core/clock.js';
import { rememberMemberName } from '../db/settings.js';

/**
 * What discord.js gives us about a member: a cached `GuildMember` has `displayName` (server nickname,
 * else global name, else username). An uncached interaction member (`APIInteractionGuildMember`)
 * only has `nick`.
 */
export interface MemberLike {
  displayName?: string;
  nick?: string | null;
}

/** The name the server sees for this person, or null if there's nothing usable. */
export function displayNameOf(member: MemberLike | null | undefined, user: { displayName?: string }): string | null {
  const name = member?.displayName ?? member?.nick ?? user.displayName ?? null;
  return name?.trim() ? name : null;
}

type Log = (message: string, err?: unknown) => void;
const defaultLog: Log = (message, err) => console.warn(message, err instanceof Error ? err.message : (err ?? ''));

/**
 * Save a member's display name for the web leaderboard. Never throws: a failure here must not stop
 * a time being recorded or a command being answered.
 */
export function recordMemberName(
  db: DatabaseSync,
  clock: Clock,
  guildId: string | null,
  userId: string,
  name: string | null,
  log: Log = defaultLog,
): void {
  if (!guildId || !name) return;
  try {
    rememberMemberName(db, guildId, userId, name, clock.now());
  } catch (err) {
    log(`Could not save the display name of ${userId} in ${guildId}:`, err);
  }
}
