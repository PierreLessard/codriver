import { MessageFlags, type InteractionReplyOptions } from 'discord.js';
import type { CommandInteraction } from './types.js';

/**
 * Command replies. Every reply mentions nobody (`allowedMentions: { parse: [] }`), so a
 * `<@id>` in it shows the name without pinging. Errors, refusals and private info are ephemeral;
 * only results meant for the channel are public.
 */
export function replyEphemeral(interaction: Pick<CommandInteraction, 'reply'>, content: string, extra: Omit<InteractionReplyOptions, 'content' | 'flags'> = {}) {
  return interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] }, ...extra });
}

/** A reply the channel sees. Still mentions nobody unless `allowedMentions` is given. */
export function replyPublic(interaction: Pick<CommandInteraction, 'reply'>, options: InteractionReplyOptions) {
  return interaction.reply({ allowedMentions: { parse: [] }, ...options });
}
