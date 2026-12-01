/**
 * The weekly recap (off by default: `/setup weekly:True`). Pure: the schedule plan and the
 * message, as data; the bot sends it.
 *
 * - **Which week:** the 7 stage days ending on a Sunday (Monday to Sunday, UTC), scored with
 *   pointsStandings, the same as `/leaderboard period:week` on that Sunday.
 * - **When:** Monday, 00:00 UTC + the guild's recap delay + WEEKLY_AFTER_DAILY_MINUTES, so it comes
 *   after Sunday's daily recap.
 * - **Window:** it's only offered until WEEKLY_MAX_LATE_MS after that. A box that was down all Monday
 *   skips the week, rather than posting "last week" mid-week; turning it on mid-week waits for the
 *   next Monday. More than LATE_RECAP_MS late (inside the window) it still posts, without pings.
 * - **Pings:** the podium only (ranks 1 to 3, ties included), minus opt-outs.
 * - Nobody raced that week: nothing is posted.
 */
import { addDays, stageDayOf, startOfStageDay } from './clock.js';
import { DISCORD_LIMITS, fitLines, MORE_MENTIONS_RESERVE, moreMentions } from './limits.js';
import { LATE_RECAP_MS, placeLabel, RECAP_FOOTER } from './recap.js';
import { MAX_SLEEP_MS, type SchedulePlan } from './schedule.js';
import type { GuildSettings, PointsStanding, StageDay } from './types.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Minutes after the daily recap's time (00:00 UTC + delay) that the weekly one is due. */
export const WEEKLY_AFTER_DAILY_MINUTES = 5;
/** Past this after its due time, the week is skipped instead of posted. */
export const WEEKLY_MAX_LATE_MS = 24 * HOUR_MS;
/** Podium places shown and pinged (ties share a place, so there can be more than 3 lines). */
export const PODIUM_PLACES = 3;
/** Podium lines at most (a many-way tie can't flood the embed). */
const MAX_PODIUM_LINES = 15;

function delayMs(settings: GuildSettings): number {
  return Math.max(0, settings.recapDelayMinutes) * MINUTE_MS;
}

/** 0 = Monday … 6 = Sunday. */
function weekdayIndex(day: StageDay): number {
  return (new Date(startOfStageDay(day)).getUTCDay() + 6) % 7;
}

/** The Sunday ending the week that `day` is in. */
export function weekEndingOn(day: StageDay): StageDay {
  return addDays(day, 6 - weekdayIndex(day));
}

/** When the weekly recap for the week ending on Sunday `weekEnd` is due, in epoch ms. */
export function weeklyDueAt(weekEnd: StageDay, settings: GuildSettings): number {
  return startOfStageDay(addDays(weekEnd, 1)) + delayMs(settings) + WEEKLY_AFTER_DAILY_MINUTES * MINUTE_MS;
}

/** The most recent week (its Sunday) whose recap is due at or before `now`. */
export function latestDueWeek(now: number, settings: GuildSettings): StageDay {
  const shifted = stageDayOf(now - delayMs(settings) - WEEKLY_AFTER_DAILY_MINUTES * MINUTE_MS);
  return addDays(weekEndingOn(shifted), -7);
}

function weekly(guilds: readonly GuildSettings[]): GuildSettings[] {
  return guilds.filter((g) => g.channelId !== null && g.weeklyEnabled);
}

export const weeklyPlan: SchedulePlan = {
  /** The latest week, for guilds that turned it on and haven't claimed it, while inside its window. */
  due(now, guilds, store) {
    return weekly(guilds)
      .map((g) => ({ g, day: latestDueWeek(now, g) }))
      .filter(({ g, day }) => now - weeklyDueAt(day, g) <= WEEKLY_MAX_LATE_MS)
      .filter(({ g, day }) => {
        const last = store.lastClaimedDay(g.guildId);
        return last === null || last < day;
      })
      .map(({ g, day }) => ({ guildId: g.guildId, day }));
  },

  /** The next weekly time strictly after now, capped at MAX_SLEEP_MS; no weekly guild: the cap. */
  nextWakeAt(now, guilds) {
    let next = now + MAX_SLEEP_MS;
    for (const g of weekly(guilds)) next = Math.min(next, weeklyDueAt(addDays(latestDueWeek(now, g), 7), g));
    return next;
  },
};

export interface WeeklyInput {
  /** The Sunday ending the week. */
  weekEnd: StageDay;
  /** pointsStandings for the 7 days ending on weekEnd. */
  standings: readonly PointsStanding[];
  /** Of the drivers, those who haven't opted out of pings (any order). */
  pingable: readonly string[];
  /** How long after its due time it's being posted, in ms. */
  lateByMs: number;
}

export interface WeeklyMessage {
  content: string;
  embed: { title: string; description: string; footer: string };
  /** Exactly the users mentioned in `content`; pass as allowedMentions.users. */
  pingUserIds: string[];
  late: boolean;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function podiumLine(s: PointsStanding): string {
  return (
    `${placeLabel(s.rank)} <@${s.userId}> **${plural(s.points, 'pt')}** · ${plural(s.daysRaced, 'day')}` +
    (s.wins > 0 ? ` · ${plural(s.wins, 'win')}` : '')
  );
}

/** The weekly recap, or null when nobody raced that week (post nothing). */
export function buildWeekly({ weekEnd, standings, pingable, lateByMs }: WeeklyInput): WeeklyMessage | null {
  if (standings.length === 0) return null;
  const from = addDays(weekEnd, -6);
  const late = lateByMs > LATE_RECAP_MS;
  const podium = standings.filter((s) => s.rank <= PODIUM_PLACES);
  const others = standings.length - podium.length;

  let content = late
    ? `🏆 **Week ${from} to ${weekEnd}:** the podium (${plural(standings.length, 'driver')} raced). Posted late, so no pings this time.`
    : `🏆 **Week ${from} to ${weekEnd} is done!** ${plural(standings.length, 'driver')} raced. Here's the podium.`;

  const pingUserIds: string[] = [];
  if (!late) {
    const allowed = new Set(pingable);
    const toPing = [...new Set(podium.map((s) => s.userId).filter((id) => allowed.has(id)))];
    let mentions = '';
    for (const id of toPing) {
      const next = `${mentions} <@${id}>`;
      const room =
        DISCORD_LIMITS.content - (toPing.length > pingUserIds.length + 1 ? MORE_MENTIONS_RESERVE : 0);
      if (pingUserIds.length >= DISCORD_LIMITS.mentionedUsers || `${content}\nGG${next}`.length > room) break;
      mentions = next;
      pingUserIds.push(id);
    }
    if (pingUserIds.length > 0) content += `\nGG${mentions}${moreMentions(toPing.length - pingUserIds.length)}`;
  }

  const othersLine = others > 0 ? `\n\n${plural(others, 'other driver')} raced this week.` : '';
  const description =
    fitLines(podium.map(podiumLine), {
      maxLines: MAX_PODIUM_LINES,
      maxChars: DISCORD_LIMITS.embedDescription - othersLine.length,
    }) + othersLine;
  return {
    content,
    embed: {
      title: `🏆 Weekly podium · ${from} to ${weekEnd}`,
      description,
      footer: `Each day: 1 pt for racing + 1 pt per driver you beat or tied. ${RECAP_FOOTER}`,
    },
    pingUserIds,
    late,
  };
}

/** The web leaderboard page for a guild, or null when no public web address is configured. */
export function webLeaderboardUrl(base: string | null, guildId: string): string | null {
  return base ? `${base.replace(/\/+$/, '')}/g/${encodeURIComponent(guildId)}` : null;
}
