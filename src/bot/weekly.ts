import { ButtonStyle, ComponentType, type MessageCreateOptions } from 'discord.js';
import type { Clock } from '../core/clock.js';
import { RecapNotSentError, type PostOptions, type PostResult } from '../core/schedule.js';
import { periodWindow, pointsStandings, type DayWindow } from '../core/standings.js';
import type { GuildSettings, Run, StageDay } from '../core/types.js';
import { buildWeekly, PODIUM_PLACES, webLeaderboardUrl, weeklyDueAt, type WeeklyMessage } from '../core/weekly.js';
import { PLAY_LABEL, PLAY_URL } from '../core/recap.js';
import { resumeCheck, type RecapClient, sendToGuildChannel } from './recap.js';
import { EMBED_COLOUR } from './ui.js';

export const WEB_BUTTON_LABEL = 'Full leaderboard';

export interface WeeklyDeps {
  client: RecapClient;
  clock: Clock;
  settingsOf(guildId: string): GuildSettings | null;
  /** The guild's counted runs on the days in `window`. */
  runsIn(guildId: string, window: DayWindow): Run[];
  /** Of these users, the ones who have not opted out of pings. */
  pingable(userIds: string[]): string[];
  /** Public base address of the web leaderboard (CODRIVER_WEB_URL), or null: no link. */
  webUrl?: string | null;
}

/** The Discord message for a weekly recap. Mentions are limited to exactly `pingUserIds`. */
export function weeklyMessageOptions(weekly: WeeklyMessage, webPage: string | null): MessageCreateOptions {
  const play = { type: ComponentType.Button, style: ButtonStyle.Link, label: PLAY_LABEL, url: PLAY_URL } as const;
  const web = webPage ? [{ type: ComponentType.Button, style: ButtonStyle.Link, label: WEB_BUTTON_LABEL, url: webPage } as const] : [];
  return {
    content: weekly.content,
    embeds: [{ title: weekly.embed.title, description: weekly.embed.description, color: EMBED_COLOUR, footer: { text: weekly.embed.footer } }],
    components: [{ type: ComponentType.ActionRow, components: [...web, play] }],
    allowedMentions: { parse: [], users: [...weekly.pingUserIds] },
  };
}

/**
 * Post function for the weekly scheduler (`plan: weeklyPlan`, `day` = the Sunday ending the week).
 * Sends nothing, and returns normally, when the weekly recap was turned off meanwhile or nobody
 * raced that week. Same RecapNotSentError rules as the daily recap.
 */
export function createPostWeekly(deps: WeeklyDeps) {
  return async (guildId: string, weekEnd: StageDay, options: PostOptions = {}): Promise<PostResult> => {
    const settings = deps.settingsOf(guildId);
    const channelId = settings?.channelId ?? null;
    if (!settings || !channelId) throw new RecapNotSentError('no channel configured');
    if (!settings.weeklyEnabled) return;

    const window = periodWindow('week', weekEnd);
    const standings = pointsStandings(deps.runsIn(guildId, window), window);
    const podium = standings.filter((s) => s.rank <= PODIUM_PLACES).map((s) => s.userId);
    const weekly = buildWeekly({
      weekEnd,
      standings,
      pingable: podium.length > 0 ? deps.pingable(podium) : [],
      lateByMs: deps.clock.now() - weeklyDueAt(weekEnd, settings),
    });
    if (!weekly) return; // nobody raced that week

    const webPage = webLeaderboardUrl(deps.webUrl ?? null, guildId);
    // Resuming after a restart: the embed title names the week, so it's recognisable.
    const check = resumeCheck(options, (m) => m.titles.includes(weekly.embed.title));
    const result = await sendToGuildChannel(deps.client, guildId, channelId, weeklyMessageOptions(weekly, webPage), check);
    return result === 'already-posted' ? result : undefined;
  };
}
