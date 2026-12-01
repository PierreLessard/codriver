/**
 * The optional afternoon nudge (off by default, `/setup nudges:true`): one message per guild and
 * stage day, mentioning people who raced yesterday but have no counted run today yet.
 *
 * Timing: due at NUDGE_UTC_MINUTES after 00:00 UTC of the stage day it is for, and only within
 * NUDGE_MAX_LATE_MS of that. If the box was down past that window, today's nudge is skipped (a
 * late-evening ping is worse than none). The window ends well before 00:00 UTC, so a nudge can
 * never fire for a stale day.
 */
import { addDays, stageDayOf, startOfStageDay } from './clock.js';
import { MORE_MENTIONS_RESERVE, moreMentions } from './limits.js';
import { MAX_SLEEP_MS, type SchedulePlan } from './schedule.js';
import type { GuildSettings, StageDay } from './types.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** 18:00 UTC: 13:00 in winter and 14:00 in summer on US/Canada Eastern time. The same for every guild. */
export const NUDGE_UTC_MINUTES = 18 * 60;
/** A nudge more than this past its time is skipped. */
export const NUDGE_MAX_LATE_MS = 2 * HOUR_MS;
/** Discord limits: message content length and users per allowedMentions. */
const MAX_CONTENT_LENGTH = 2000;
const MAX_MENTIONED_USERS = 100;

/** When the nudge for stage day `day` is due, in epoch ms. */
export function nudgeDueAt(day: StageDay): number {
  return startOfStageDay(day) + NUDGE_UTC_MINUTES * MINUTE_MS;
}

function nudging(guilds: readonly GuildSettings[]): GuildSettings[] {
  return guilds.filter((g) => g.channelId !== null && g.nudgesEnabled);
}

export const nudgePlan: SchedulePlan = {
  /** Today's nudge, for guilds that enabled it and have not claimed it, while inside its window. */
  due(now, guilds, store) {
    const day = stageDayOf(now);
    const dueAt = nudgeDueAt(day);
    if (now < dueAt || now - dueAt > NUDGE_MAX_LATE_MS) return [];
    return nudging(guilds)
      .filter((g) => {
        const last = store.lastClaimedDay(g.guildId);
        return last === null || last < day;
      })
      .map((g) => ({ guildId: g.guildId, day }));
  },

  /** The next nudge time strictly after now, capped at MAX_SLEEP_MS; no nudging guild: the cap. */
  nextWakeAt(now, guilds) {
    const cap = now + MAX_SLEEP_MS;
    if (nudging(guilds).length === 0) return cap;
    const today = stageDayOf(now);
    const next = nudgeDueAt(today) > now ? nudgeDueAt(today) : nudgeDueAt(addDays(today, 1));
    return Math.min(cap, next);
  },
};

const HEAD = ': you raced yesterday, but not today yet.';

export interface NudgeInput {
  /** Who to nudge, already filtered (raced yesterday, nothing today, pings on), in display order. */
  userIds: readonly string[];
  /** Time left until the 00:00 UTC reset, in ms. */
  msUntilReset: number;
}

export interface NudgeMessage {
  content: string;
  /** Exactly the users mentioned in `content`; pass as allowedMentions.users. */
  pingUserIds: string[];
}

/** The nudge text, or null when nobody qualifies (send nothing). */
export function buildNudge({ userIds, msUntilReset }: NudgeInput): NudgeMessage | null {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return null;
  const hours = Math.max(1, Math.round(msUntilReset / HOUR_MS));
  const tail =
    `\nToday's stage is still open for about ${hours} hour${hours === 1 ? '' : 's'} (until 00:00 UTC).` +
    '\n-# Co-Driver · unofficial · `/pings off` to stop these';
  const pingUserIds: string[] = [];
  let mentions = '';
  for (const id of unique) {
    const next = `${mentions} <@${id}>`;
    // If others would still be left out, keep room for " …and n more".
    const room =
      MAX_CONTENT_LENGTH - (unique.length > pingUserIds.length + 1 ? MORE_MENTIONS_RESERVE : 0);
    if (pingUserIds.length >= MAX_MENTIONED_USERS || `⏰${next}${HEAD}${tail}`.length > room) break;
    mentions = next;
    pingUserIds.push(id);
  }
  return { content: `⏰${mentions}${moreMentions(unique.length - pingUserIds.length)}${HEAD}${tail}`, pingUserIds };
}
