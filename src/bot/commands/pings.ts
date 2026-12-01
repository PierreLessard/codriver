import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { setPingsEnabled } from '../../db/settings.js';
import type { Command } from './types.js';
import { replyEphemeral } from './reply.js';

const MESSAGES = {
  off: "🔕 Pings off. Co-Driver won't mention you in recaps or nudges, in any server. Your times still count. `/pings on` to undo.",
  on: "🔔 Pings on. Co-Driver will mention you in the daily recap after days you raced. `/pings off` to stop.",
} as const;

export const pings: Command = {
  definition: new SlashCommandBuilder()
    .setName('pings')
    .setDescription('Turn Co-Driver mentions (recaps, nudges) on or off for you (unofficial rally52 bot)')
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((s) => s.setName('off').setDescription("Don't mention me"))
    .addSubcommand((s) => s.setName('on').setDescription('Mention me again (default)'))
    .toJSON(),

  async execute(interaction, ctx) {
    const choice = interaction.options.getSubcommand?.();
    if (choice !== 'on' && choice !== 'off') {
      await replyEphemeral(interaction, 'Use `/pings off` or `/pings on`.');
      return;
    }
    setPingsEnabled(ctx.db, interaction.user.id, choice === 'on', ctx.clock.now());
    await replyEphemeral(interaction, MESSAGES[choice]);
  },
};
