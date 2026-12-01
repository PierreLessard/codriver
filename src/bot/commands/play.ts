import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { stageDayOf } from '../../core/clock.js';
import { RECAP_FOOTER } from '../../core/recap.js';
import { periodWindow } from '../../core/standings.js';
import { runsInWindow } from '../../db/leaderboard.js';
import { safeStageLine } from '../recap.js';
import { PLAY_BUTTON_ROW } from '../ui.js';
import type { Command } from './types.js';
import { replyEphemeral } from './reply.js';

/** The public /play message: today's stage when someone has already shared a run, else a plain line. */
export function playText(stageLine: string | null): string {
  const head = stageLine ? `🏁 Today's stage: ${stageLine}.` : "🏁 Today's stage is up.";
  return `${head}\n-# ${RECAP_FOOTER}`;
}

export const play: Command = {
  definition: new SlashCommandBuilder()
    .setName('play')
    .setDescription("Post a link to today's rally52 stage (unofficial)")
    .setContexts(InteractionContextType.Guild)
    .toJSON(),

  async execute(interaction, ctx) {
    if (!interaction.guildId) {
      await replyEphemeral(interaction, '`/play` works in a server.');
      return;
    }
    const today = stageDayOf(ctx.clock.now());
    const line = safeStageLine(runsInWindow(ctx.db, interaction.guildId, periodWindow('day', today)), today);
    await interaction.reply({
      content: playText(line),
      components: [PLAY_BUTTON_ROW],
      allowedMentions: { parse: [] },
    });
  },
};
