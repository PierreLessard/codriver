import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { forgetUser, isEmpty, userData, type UserData } from '../../db/forget.js';
import type { Command } from './types.js';
import { replyEphemeral } from './reply.js';

export const FORGET_ME = 'forget-me';

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function inventory(d: UserData): string {
  return [
    `• ${plural(d.runs, 'time')} (with any share details: attempt, stage info, game rank), in ${plural(d.servers, 'server')}`,
    `• ${plural(d.names, 'saved display name')}`,
    `• your ping setting${d.account ? '' : ' (none saved)'}`,
  ].join('\n');
}

/** The reply to `/forget-me` without `confirm`: what would go, and how to confirm. */
export function describePreview(d: UserData): string {
  if (isEmpty(d)) return 'Co-Driver has nothing stored about you. Nothing to delete.';
  return (
    '**This permanently deletes all your Co-Driver data, in every server this bot is in:**\n' +
    `${inventory(d)}\n\n` +
    "It can't be undone. Leaderboards recompute without you; recaps already posted stay as they are.\n" +
    'To go ahead, run `/forget-me confirm:True`.'
  );
}

/** The reply after deleting. */
export function describeDeleted(d: UserData): string {
  if (isEmpty(d)) return 'Co-Driver has nothing stored about you. Nothing was deleted.';
  return (
    `🗑️ Done. Deleted:\n${inventory(d)}\n\n` +
    'If you post a time or use a Co-Driver command again, it will store that again.'
  );
}

export const forgetMe: Command = {
  definition: new SlashCommandBuilder()
    .setName(FORGET_ME)
    .setDescription('Delete all your data from Co-Driver (unofficial rally52 bot), in every server')
    .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM)
    .addBooleanOption((o) =>
      o.setName('confirm').setDescription('Set to True to delete. Without it, you only see what would be deleted.'),
    )
    .toJSON(),

  async execute(interaction, ctx) {
    const confirmed = interaction.options.getBoolean?.('confirm') === true;
    const userId = interaction.user.id;
    const content = confirmed ? describeDeleted(forgetUser(ctx.db, userId)) : describePreview(userData(ctx.db, userId));
    await replyEphemeral(interaction, content);
  },
};
