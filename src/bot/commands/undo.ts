import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import type { UndoResult } from '../../core/submit.js';
import { formatTimeMs } from '../../core/time.js';
import { submissionsFor } from '../submissions.js';
import { withSetupHint } from './setup-hint.js';
import type { Command } from './types.js';
import { replyEphemeral } from './reply.js';

/** The ephemeral reply to /undo. */
export function describeUndo(result: UndoResult): string {
  if (!result.ok) {
    return (
      `Nothing to undo: you have no \`/time\` entry left today (${result.day}). ` +
      'To remove a pasted share, edit or delete its message.'
    );
  }
  const head = `↩️ Removed your \`/time\` entry **${formatTimeMs(result.removed.timeMs)}** from ${result.removed.day}.`;
  return result.bestMs === null
    ? `${head} You have no time today now.`
    : `${head} Your best today is now **${formatTimeMs(result.bestMs)}**.`;
}

export const undo: Command = {
  definition: new SlashCommandBuilder()
    .setName('undo')
    .setDescription('Remove your most recent /time entry from today (unofficial rally52 bot)')
    .setContexts(InteractionContextType.Guild)
    .toJSON(),

  async execute(interaction, ctx) {
    const reply = (content: string) =>
      replyEphemeral(interaction, content);
    if (!interaction.guildId) {
      await reply('Times are recorded per server: use this in a server.');
      return;
    }
    const outcome = submissionsFor(ctx.db, ctx.clock).undoLastCommand(interaction.guildId, interaction.user.id);
    await reply(withSetupHint(ctx.db, interaction.guildId, describeUndo(outcome)));
  },
};
