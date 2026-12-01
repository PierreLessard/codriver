/**
 * The daily recap message, as plain data. Pure: standings in, text out. src/bot/recap.ts turns it
 * into a Discord message (embed colour, link button, allowedMentions).
 *
 * - Mentions go in `content` (mentions inside embeds never ping). Only `pingUserIds` are listed
 *   there, and the bot passes exactly that list as `allowedMentions.users`.
 * - A recap more than LATE_RECAP_MS after it was due still shows the standings, but pings nobody.
 */
import { formatAttempt } from './details.js';
import { DISCORD_LIMITS, fitLines, MORE_MENTIONS_RESERVE, moreMentions } from './limits.js';
import { formatGapMs, formatTimeMs } from './time.js';
import type { StageDay, Standing } from './types.js';

const HOUR_MS = 3_600_000;

/** A recap posted later than this after its due time is "late": standings only, no pings. */
export const LATE_RECAP_MS = 6 * HOUR_MS;
/** Standings lines in the embed; the rest are summarised as "…and n more". */
export const RECAP_MAX_LINES = 20;
/** Discord limits: message content length and users per allowedMentions. */
export const MAX_CONTENT_LENGTH = 2000;
export const MAX_MENTIONED_USERS = 100;

export const PLAY_URL = 'https://rally52.com';
export const PLAY_LABEL = "Play today's stage";
export const RECAP_FOOTER = 'Co-Driver · unofficial, not affiliated with rally52';

const MEDALS = ['🥇', '🥈', '🥉'] as const;

/** Medal for ranks 1 to 3 (ties share a rank, so they share the medal), else `n.` */
export function placeLabel(rank: number): string {
  return MEDALS[rank - 1] ?? `\`${String(rank).padStart(2)}.\``;
}

export interface RecapInput {
  day: StageDay;
  /** From dayStandings: one line per driver, fastest first. */
  standings: readonly Standing[];
  /** Drivers who have not opted out of pings (any order). */
  pingable: readonly string[];
  /** How long after its due time the recap is being posted, in ms (0 or less = on time). */
  lateByMs: number;
  /**
   * The day's stage line, already made safe for Discord by the caller
   * (`stageLine(summary, MAX_STAGE_LINE, plainDetail)` from details.ts). Null or omitted when the
   * day had no share runs.
   */
  stageLine?: string | null | undefined;
}

export interface RecapMessage {
  content: string;
  embed: { title: string; description: string; footer: string };
  /** Exactly the users mentioned in `content`; pass as allowedMentions.users. */
  pingUserIds: string[];
  late: boolean;
}

/** `· 2/3`, or `· 1/3 🎯` for a first-attempt run; nothing for `/time` runs (no share details). */
function attemptSuffix(s: Standing): string {
  const a = formatAttempt(s.details);
  return a ? ` · ${a}` : '';
}

function standingLine(s: Standing): string {
  return (
    `${placeLabel(s.rank)} <@${s.userId}> **${formatTimeMs(s.bestMs)}**` +
    `${s.gapMs > 0 ? ` (+${formatGapMs(s.gapMs)})` : ''}${attemptSuffix(s)}`
  );
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Build the recap for a finished stage day, or null when nobody raced (post nothing). */
export function buildRecap({ day, standings, pingable, lateByMs, stageLine }: RecapInput): RecapMessage | null {
  if (standings.length === 0) return null;
  const late = lateByMs > LATE_RECAP_MS;
  const drivers = plural(standings.length, 'driver');
  const stage = stageLine ? `\n${stageLine}` : '';

  let content: string;
  const pingUserIds: string[] = [];
  if (late) {
    const hours = Math.max(1, Math.round(lateByMs / HOUR_MS));
    content = `🏁 **Final standings for stage day ${day}** (${drivers}). Posted about ${plural(hours, 'hour')} late, so no pings this time.${stage}`;
  } else {
    content = `🏁 **Stage day ${day} is done!** ${drivers} raced. Here are the final standings.${stage}`;
    // Ping in finishing order, staying inside Discord's content and mention limits. If the list has
    // to stop early, it says how many were left out (they're still on the board below).
    const allowed = new Set(pingable);
    const toPing = [...new Set(standings.map((s) => s.userId).filter((id) => allowed.has(id)))];
    let mentions = '';
    for (const id of toPing) {
      const next = `${mentions} <@${id}>`;
      const room =
        MAX_CONTENT_LENGTH - (toPing.length > pingUserIds.length + 1 ? MORE_MENTIONS_RESERVE : 0);
      if (pingUserIds.length >= MAX_MENTIONED_USERS || (content + '\nGG' + next).length > room) break;
      mentions = next;
      pingUserIds.push(id);
    }
    if (pingUserIds.length > 0) content += `\nGG${mentions}${moreMentions(toPing.length - pingUserIds.length)}`;
  }

  const description = fitLines(standings.map(standingLine), {
    maxLines: RECAP_MAX_LINES,
    maxChars: DISCORD_LIMITS.embedDescription,
  });
  return {
    content,
    embed: { title: `🏁 Final standings · stage day ${day}`, description, footer: RECAP_FOOTER },
    pingUserIds,
    late,
  };
}
