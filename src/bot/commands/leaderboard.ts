import { InteractionContextType, SlashCommandBuilder, type APIEmbed } from 'discord.js';
import { addDays, stageDayOf } from '../../core/clock.js';
import {
  MAX_STAGE_LINE,
  plainDetail,
  runDetailsSuffix,
  stageLine,
  stageSummary,
  type StageSummary,
} from '../../core/details.js';
import {
  dayStandings,
  LEADERBOARD_PERIODS,
  periodWindow,
  pointsStandings,
  WEEK_DAYS,
  type LeaderboardPeriod,
} from '../../core/standings.js';
import { DISCORD_LIMITS, fitLines } from '../../core/limits.js';
import { formatGapMs, formatTimeMs } from '../../core/time.js';
import type { PointsStanding, StageDay, Standing } from '../../core/types.js';
import { runsInWindow } from '../../db/leaderboard.js';
import { setupHintContent } from './setup-hint.js';
import type { Command } from './types.js';
import { EMBED_COLOUR as COLOUR, FOOTER } from '../ui.js';
import { replyEphemeral } from './reply.js';

/** Lines shown in the embed; the rest are summarised as "+n more". */
export const MAX_LINES = 20;
const MEDALS = ['🥇', '🥈', '🥉'] as const;

function place(rank: number): string {
  return MEDALS[rank - 1] ?? `\`${String(rank).padStart(2)}.\``;
}

/** At most MAX_LINES lines, inside Discord's description limit after `prefix`; the rest as "…and n more". */
function boardLines(lines: readonly string[], prefix = ''): string {
  return fitLines(lines, { maxLines: MAX_LINES, maxChars: DISCORD_LIMITS.embedDescription - prefix.length });
}

/**
 * The day board. Each line: place, player, time, gap, then the counting run's attempt (🎯 on a
 * first try) and game rank when it was a share. `stage` is the day's stage line (stageSummary).
 * `<@id>` renders as the member's name inside an embed and never pings.
 */
export function dayEmbed(
  day: StageDay,
  standings: readonly Standing[],
  when: 'today' | 'yesterday' = 'today',
  stage: StageSummary | null = null,
): APIEmbed {
  const lines = standings.map(
      (s) =>
        `${place(s.rank)} <@${s.userId}> **${formatTimeMs(s.bestMs)}**${s.gapMs > 0 ? ` (+${formatGapMs(s.gapMs)})` : ''}` +
        runDetailsSuffix(s.details),
    );
  // Surface, location and conditions are player-supplied: plainDetail strips anything Discord could
  // render as a link, mention or markdown (escapeMarkdown leaves masked links and mentions alone).
  const stageText = stage ? `${stageLine(stage, MAX_STAGE_LINE, plainDetail)}\n\n` : '';
  return {
    title: when === 'today' ? `🏁 Today's leaderboard (${day})` : `🏁 Yesterday's final standings (${day})`,
    description:
      lines.length > 0
        ? stageText + boardLines(lines, stageText)
        : when === 'today'
          ? 'No times yet today. Paste your share text or use `/time`. (`/leaderboard period:yesterday` shows the last stage.)'
          : 'No times were posted yesterday.',
    color: COLOUR,
    footer: { text: FOOTER },
  };
}

export function pointsEmbed(period: 'week' | 'all', to: StageDay, from: StageDay | null, standings: readonly PointsStanding[]): APIEmbed {
  const title = period === 'week' ? `🏁 This week (${from} to ${to})` : '🏁 All-time leaderboard';
  const lines = standings.map(
      (s) =>
        `${place(s.rank)} <@${s.userId}> **${s.points} pt${s.points === 1 ? '' : 's'}** · ${s.daysRaced} day${s.daysRaced === 1 ? '' : 's'}` +
        (s.wins > 0 ? ` · ${s.wins} win${s.wins === 1 ? '' : 's'}` : ''),
    );
  return {
    title,
    description:
      lines.length > 0
        ? boardLines(lines)
        : `No times ${period === 'week' ? 'in the last ' + WEEK_DAYS + ' days' : 'yet'}.`,
    color: COLOUR,
    footer: { text: `Each day: 1 pt for racing + 1 pt per driver you beat or tied. ${FOOTER}` },
  };
}

/** The command's choices: the core periods plus `yesterday` (the day board for the previous stage day). */
type Choice = LeaderboardPeriod | 'yesterday';

function asChoice(value: string | null): Choice {
  if (value === 'yesterday') return value;
  return (LEADERBOARD_PERIODS as readonly string[]).includes(value ?? '') ? (value as LeaderboardPeriod) : 'day';
}

export const leaderboard: Command = {
  definition: new SlashCommandBuilder()
    .setName('leaderboard')
    .setDescription("This server's rally52 leaderboard (unofficial)")
    .setContexts(InteractionContextType.Guild)
    .addStringOption((o) =>
      o
        .setName('period')
        .setDescription('Which leaderboard (default: today)')
        .addChoices(
          { name: 'today', value: 'day' },
          { name: 'yesterday (final)', value: 'yesterday' },
          { name: `week (last ${WEEK_DAYS} days, points)`, value: 'week' },
          { name: 'all time (points)', value: 'all' },
        ),
    )
    .toJSON(),

  async execute(interaction, ctx) {
    if (!interaction.guildId) {
      await replyEphemeral(interaction, 'Leaderboards are per server: use this in a server.');
      return;
    }
    const choice = asChoice(interaction.options.getString('period'));
    const today = stageDayOf(ctx.clock.now());
    let embed: APIEmbed;
    if (choice === 'day' || choice === 'yesterday') {
      const day = choice === 'day' ? today : addDays(today, -1);
      const runs = runsInWindow(ctx.db, interaction.guildId, periodWindow('day', day));
      embed = dayEmbed(day, dayStandings(runs, day), choice === 'day' ? 'today' : 'yesterday', stageSummary(runs, day));
    } else {
      const window = periodWindow(choice, today);
      embed = pointsEmbed(choice, today, window.from, pointsStandings(runsInWindow(ctx.db, interaction.guildId, window), window));
    }
    const { content } = setupHintContent(ctx.db, interaction.guildId);
    await interaction.reply({
      ...(content !== undefined ? { content } : {}),
      embeds: [embed],
      allowedMentions: { parse: [] },
    });
  },
};
