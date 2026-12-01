import { InteractionContextType, SlashCommandBuilder, type APIEmbed } from 'discord.js';
import { addDays, stageDayOf } from '../../core/clock.js';
import { firstTryDays, formatAttempt } from '../../core/details.js';
import { dayStandings, periodWindow, pointsStandings } from '../../core/standings.js';
import { medalCounts, streakStats, type MedalCounts, type StreakStats } from '../../core/streaks.js';
import { formatTimeMs } from '../../core/time.js';
import type { PointsStanding, Run, RunDetails, StageDay } from '../../core/types.js';
import { runsInWindow } from '../../db/leaderboard.js';
import { setupHintContent } from './setup-hint.js';
import type { Command } from './types.js';
import { EMBED_COLOUR as COLOUR, FOOTER } from '../ui.js';
import { replyEphemeral } from './reply.js';


export function ordinal(n: number): string {
  const tens = n % 100;
  const ones = n % 10;
  const suffix = tens >= 11 && tens <= 13 ? 'th' : ones === 1 ? 'st' : ones === 2 ? 'nd' : ones === 3 ? 'rd' : 'th';
  return `${n}${suffix}`;
}

/** A day-board line on the card. `details` are the counting run's, absent for a `/time`. */
export interface CardDayLine {
  bestMs: number;
  rank: number;
  drivers: number;
  details?: RunDetails;
}

/** Everything /me shows, computed from all of one guild's runs up to today. */
export interface PlayerCard {
  today: StageDay;
  /** Best time and place on a day board, or null if the player didn't race that day. */
  day: CardDayLine | null;
  yesterday: CardDayLine | null;
  week: { standing: PointsStanding; drivers: number } | null;
  all: { standing: PointsStanding; drivers: number } | null;
  streak: StreakStats;
  medals: MedalCounts;
  /** Finished days whose counting run was a first attempt (🎯). */
  firstTries: number;
}

export function playerCard(runs: readonly Run[], userId: string, today: StageDay): PlayerCard {
  const dayLine = (day: StageDay): CardDayLine | null => {
    const board = dayStandings(runs, day);
    const mine = board.find((s) => s.userId === userId);
    if (!mine) return null;
    const line: CardDayLine = { bestMs: mine.bestMs, rank: mine.rank, drivers: board.length };
    if (mine.details) line.details = mine.details;
    return line;
  };
  const pointsLine = (period: 'week' | 'all') => {
    const board = pointsStandings(runs, periodWindow(period, today));
    const mine = board.find((s) => s.userId === userId);
    return mine ? { standing: mine, drivers: board.length } : null;
  };
  return {
    today,
    day: dayLine(today),
    yesterday: dayLine(addDays(today, -1)),
    week: pointsLine('week'),
    all: pointsLine('all'),
    streak: streakStats(runs, userId, today),
    medals: medalCounts(runs, userId, today),
    firstTries: firstTryDays(runs, userId, today),
  };
}

const pts = (n: number) => `${n} pt${n === 1 ? '' : 's'}`;
const daysText = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

export function meEmbed(userId: string, card: PlayerCard): APIEmbed {
  const dayText = (line: PlayerCard['day'], none: string) => {
    if (!line) return none;
    const attempt = formatAttempt(line.details);
    return `**${formatTimeMs(line.bestMs)}**${attempt ? ` (${attempt})` : ''} · ${ordinal(line.rank)} of ${line.drivers}`;
  };
  const pointsText = (line: PlayerCard['week']) =>
    line ? `**${pts(line.standing.points)}** · ${ordinal(line.standing.rank)} of ${line.drivers} · ${daysText(line.standing.daysRaced)}` : 'No races yet';

  const { current, longest, racedToday } = card.streak;
  let streak = current > 0 ? `🔥 **${daysText(current)}**` : 'No current streak';
  if (current > 0 && !racedToday) streak += ' · race today to keep it going';
  streak += `\nLongest: ${daysText(longest)}`;

  const { gold, silver, bronze } = card.medals;

  return {
    title: '🏁 Rally card',
    description: `<@${userId}> in this server, ${card.today} (UTC)`,
    color: COLOUR,
    fields: [
      { name: 'Today', value: dayText(card.day, 'Not raced yet. Paste your share text or use `/time`.'), inline: true },
      { name: 'Yesterday (final)', value: dayText(card.yesterday, "Didn't race"), inline: true },
      { name: '​', value: '​', inline: true },
      { name: 'This week', value: pointsText(card.week), inline: true },
      { name: 'All time', value: pointsText(card.all), inline: true },
      { name: '​', value: '​', inline: true },
      { name: 'Streak', value: streak, inline: true },
      { name: 'Medals (finished days)', value: `🥇 ${gold} · 🥈 ${silver} · 🥉 ${bronze}`, inline: true },
      { name: '🎯 First-try finishes', value: daysText(card.firstTries), inline: true },
    ],
    footer: { text: FOOTER },
  };
}

export const me: Command = {
  definition: new SlashCommandBuilder()
    .setName('me')
    .setDescription('Your times, points, streak and medals in this server (unofficial rally52 companion)')
    .setContexts(InteractionContextType.Guild)
    .toJSON(),

  async execute(interaction, ctx) {
    if (!interaction.guildId) {
      await replyEphemeral(interaction, 'Stats are per server: use this in a server.');
      return;
    }
    const today = stageDayOf(ctx.clock.now());
    const runs = runsInWindow(ctx.db, interaction.guildId, periodWindow('all', today));
    const card = playerCard(runs, interaction.user.id, today);
    // Public: the card is for the server to see (only the DM refusal above is ephemeral).
    await interaction.reply({
      ...setupHintContent(ctx.db, interaction.guildId),
      embeds: [meEmbed(interaction.user.id, card)],
      allowedMentions: { parse: [] },
    });
  },
};
