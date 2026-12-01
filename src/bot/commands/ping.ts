import { SlashCommandBuilder } from 'discord.js';
import type { Command } from './types.js';

export const ping: Command = {
  definition: new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Check that Co-Driver (unofficial rally52 companion) is awake')
    .toJSON(),

  async execute(interaction, ctx) {
    const roundTrip = Math.max(0, ctx.clock.now() - interaction.createdTimestamp);
    const ws = ctx.wsPingMs >= 0 ? `${Math.round(ctx.wsPingMs)} ms` : 'warming up';
    await interaction.reply({
      content: `🏁 Pong! Co-Driver is awake. (Unofficial bot, not affiliated with rally52.)\nLatency: ${roundTrip} ms, gateway: ${ws}.`,
      allowedMentions: { parse: [] },
    });
  },
};
