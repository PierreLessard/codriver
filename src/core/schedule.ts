import { addDays, nextRollover, stageDayOf, startOfStageDay } from './clock.js';
import type { GuildSettings, StageDay } from './types.js';

/**
 * Day-rollover planning. Pure: given "now", guild settings and what has already been claimed,
 * say which recaps are due and when to wake up next. The timer loop lives in src/bot/scheduler.ts.
 *
 * The recap for stage day D is due at (D + 1) 00:00 UTC + the guild's recap delay.
 *
 * Catch-up limit: only the most recent due day is ever posted. If the box was asleep or down
 * across several midnights, older missed days are skipped (a pile of stale recaps would be noise,
 * and the pings would point people at days long gone).
 */

const MINUTE_MS = 60_000;

/** Never sleep longer than this, so drift and suspend are corrected by re-checking the clock. */
export const MAX_SLEEP_MS = 15 * MINUTE_MS;

/** Persisted record of which recaps have been claimed. Implemented in src/db/recaps.ts. */
export interface RecapStore {
  /** The latest stage day claimed for this guild (posted or not), or null if none. */
  lastClaimedDay(guildId: string): StageDay | null;
  /** Atomically claim (guild, day). Returns false if it was already claimed. */
  claim(guildId: string, day: StageDay, now: number): boolean;
  /** Undo a claim whose recap was never sent, so a later wake retries it. Never removes a posted or failed row. */
  release(guildId: string, day: StageDay): void;
  markPosted(guildId: string, day: StageDay, now: number): void;
  markFailed(guildId: string, day: StageDay, now: number, error: string): void;
  /**
   * Claims neither posted nor failed, claimed before `claimedBefore`: left unfinished by a process
   * that stopped between the claim and the send. Oldest first.
   */
  unfinished(claimedBefore: number): UnfinishedClaim[];
}

export interface UnfinishedClaim {
  guildId: string;
  day: StageDay;
  claimedAt: number;
}

/**
 * Options for a post function. `resumingSince`: this post's claim was left unfinished by a restart
 * at that time, so the post function must first check the channel for it and return
 * 'already-posted' instead of sending again (sendToGuildChannel's AlreadyPostedCheck).
 */
export interface PostOptions {
  resumingSince?: number;
}

/** What a post function reports: void when it sent (or had nothing to send), or 'already-posted'. */
export type PostResult = void | 'already-posted';

/**
 * Thrown by a postRecap implementation when it is certain nothing reached Discord (no channel,
 * channel not fetchable or not sendable, or a send rejected for access/permissions). The scheduler
 * releases the claim and retries on its next wake. Any other error is treated as "maybe sent".
 */
export class RecapNotSentError extends Error {
  override name = 'RecapNotSentError';
}

/**
 * Thrown when Discord's answer doesn't say whether the message was posted, but a retry is worth it
 * (502/503 from its edge: often not processed, sometimes processed anyway). The claim is **kept**
 * (no outcome), and the retry goes through the resume path: it reads the channel first and only
 * sends if the post isn't there, so it is never posted twice, even across a restart.
 */
export class RecapUnconfirmedError extends Error {
  override name = 'RecapUnconfirmedError';
}

/**
 * Thrown when the guild itself is gone for the bot: it was removed from the server, or Discord
 * answers Unknown Guild. Final: the claim is marked failed and never retried,
 * and the guild's data is kept.
 */
export class GuildGoneError extends Error {
  override name = 'GuildGoneError';
}

export interface DueRecap {
  guildId: string;
  day: StageDay;
}

function delayMs(settings: GuildSettings): number {
  return Math.max(0, settings.recapDelayMinutes) * MINUTE_MS;
}

/** When the recap for `day` is due for this guild, in epoch ms. */
export function recapDueAt(day: StageDay, settings: GuildSettings): number {
  return startOfStageDay(addDays(day, 1)) + delayMs(settings);
}

/** The most recent stage day whose recap is due at or before `now`. */
export function latestDueDay(now: number, settings: GuildSettings): StageDay {
  return addDays(stageDayOf(now - delayMs(settings)), -1);
}

/** The next instant strictly after `now` at which a recap becomes due for this guild. */
export function nextRecapAt(now: number, settings: GuildSettings): number {
  const d = delayMs(settings);
  return nextRollover(now - d) + d;
}

/** Guilds without a recap channel are not scheduled. */
function scheduled(guilds: readonly GuildSettings[]): GuildSettings[] {
  return guilds.filter((g) => g.channelId !== null);
}

/** Recaps due now that have not been claimed yet (at most one per guild, see catch-up limit). */
export function dueRecaps(
  now: number,
  guilds: readonly GuildSettings[],
  store: Pick<RecapStore, 'lastClaimedDay'>,
): DueRecap[] {
  const due: DueRecap[] = [];
  for (const g of scheduled(guilds)) {
    const day = latestDueDay(now, g);
    const last = store.lastClaimedDay(g.guildId);
    if (last === null || last < day) due.push({ guildId: g.guildId, day });
  }
  return due;
}

/** When the scheduler should next wake up: the earliest upcoming recap, capped at MAX_SLEEP_MS. */
export function nextWakeAt(now: number, guilds: readonly GuildSettings[]): number {
  let next = now + MAX_SLEEP_MS;
  for (const g of scheduled(guilds)) next = Math.min(next, nextRecapAt(now, g));
  return next;
}

/**
 * What a scheduler instance schedules: which (guild, day) jobs are due now, and when to wake up
 * next. The recap is one plan; the afternoon nudge (src/core/nudge.ts) is another.
 */
export interface SchedulePlan {
  due(now: number, guilds: readonly GuildSettings[], store: Pick<RecapStore, 'lastClaimedDay'>): DueRecap[];
  nextWakeAt(now: number, guilds: readonly GuildSettings[]): number;
}

export const recapPlan: SchedulePlan = { due: dueRecaps, nextWakeAt };
