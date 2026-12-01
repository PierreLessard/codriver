import { InteractionContextType, SlashCommandBuilder, type APIEmbed } from 'discord.js';
import { stageDayOf } from '../../core/clock.js';
import { periodWindow } from '../../core/standings.js';
import { formatGapMs } from '../../core/time.js';
import { versus, type Duel, type Versus } from '../../core/versus.js';
import { runsInWindow } from '../../db/leaderboard.js';
import type { Command } from './types.js';
import { EMBED_COLOUR as COLOUR, FOOTER } from '../ui.js';
import { replyEphemeral } from './reply.js';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** A day's gap from `me`'s side: "ahead by 2.345", "behind by 0.512" or "level". */
export function gapText(duel: Duel): string {
  if (duel.gapMs === 0) return `level (${duel.day})`;
  return `${duel.gapMs < 0 ? 'ahead by' : 'behind by'} ${formatGapMs(Math.abs(duel.gapMs))} (${duel.day})`;
}

/**
 * The public head-to-head embed. `<@id>` inside an embed shows the name and never pings (and the
 * reply sets `allowedMentions: { parse: [] }` anyway). Only for `v.duels.length > 0`.
 */
export function versusEmbed(me: string, them: string, v: Versus): APIEmbed {
  const a = `<@${me}>`;
  const b = `<@${them}>`;
  const streak = v.streak
    ? `${v.streak.holder === 'me' ? a : b} won the last ${v.streak.days === 1 ? 'one' : plural(v.streak.days, 'day')}`
    : 'the last day they both raced was a tie';
  const lines = [
    `${a} vs ${b} · ${plural(v.duels.length, 'stage day')} both raced`,
    `**Wins:** ${a} ${v.wins} · ${b} ${v.losses}${v.ties > 0 ? ` · ${plural(v.ties, 'tie')}` : ''}`,
    `**Best day for ${a}:** ${gapText(v.best!)}`,
    `**Worst day for ${a}:** ${gapText(v.worst!)}`,
    `**Streak:** ${streak}`,
  ];
  return {
    title: '🏁 Head to head',
    description: lines.join('\n'),
    color: COLOUR,
    footer: { text: `Each day compares both drivers' best time. ${FOOTER}` },
  };
}

export const vs: Command = {
  definition: new SlashCommandBuilder()
    .setName('vs')
    .setDescription('Head to head with another driver in this server (unofficial rally52 companion)')
    .setContexts(InteractionContextType.Guild)
    .addUserOption((o) => o.setName('user').setDescription('Who to compare with').setRequired(true))
    .toJSON(),

  async execute(interaction, ctx) {
    const privately = (content: string) =>
      replyEphemeral(interaction, content);
    if (!interaction.guildId) {
      await privately('Head to head is per server: use this in a server.');
      return;
    }
    const other = interaction.options.getUser?.('user') ?? null;
    if (!other) {
      await privately('Pick someone to compare with: `/vs user:@friend`.');
      return;
    }
    if (other.id === interaction.user.id) {
      await privately("That's you. Pick someone else: `/vs user:@friend`.");
      return;
    }
    if (other.bot) {
      await privately("Bots don't race. Pick a person: `/vs user:@friend`.");
      return;
    }

    const runs = runsInWindow(ctx.db, interaction.guildId, periodWindow('all', stageDayOf(ctx.clock.now())));
    const v = versus(runs, interaction.user.id, other.id);
    if (v.duels.length === 0) {
      await privately(`You and <@${other.id}> haven't raced the same stage day here yet. Race today's and try again!`);
      return;
    }
    // Public, so the channel can see it; nobody is pinged.
    await interaction.reply({ embeds: [versusEmbed(interaction.user.id, other.id, v)], allowedMentions: { parse: [] } });
  },
};
