import { InteractionContextType, SlashCommandBuilder } from 'discord.js';
import { ATTEMPTS_PER_DAY, type Recorded } from '../../core/submit.js';
import { formatTimeMs } from '../../core/time.js';
import { submissionsFor } from '../submissions.js';
import { withSetupHint } from './setup-hint.js';
import type { Command } from './types.js';
import { replyEphemeral, replyPublic } from './reply.js';

/**
 * The public confirmation for a recorded time, worded for the channel to read. `<@id>` shows the
 * player's name; it never pings, because every reply sets `allowedMentions: { parse: [] }`.
 */
export function describeRecorded(userId: string, recorded: Recorded): string {
  const time = formatTimeMs(recorded.runs[0]!.timeMs);
  const head = `✅ <@${userId}> recorded **${time}** for ${recorded.day}.`;
  const { previousBestMs, bestMs } = recorded;
  const text =
    previousBestMs === null
      ? `${head} That's their first time today.`
      : bestMs < previousBestMs
        ? `${head} New best today (was ${formatTimeMs(previousBestMs)}).`
        : `${head} Their best today is still **${formatTimeMs(bestMs)}**.`;
  // /setup callouts: only when this run took the lead (off by default, so usually absent).
  return recorded.tookLead ? `${text}\n${LEAD_LINE}` : text;
}

export const LEAD_LINE = "🥇 That's the lead today!";

export const time: Command = {
  definition: new SlashCommandBuilder()
    .setName('time')
    .setDescription("Record your time on today's rally52 stage (unofficial)")
    .setContexts(InteractionContextType.Guild)
    .addStringOption((o) =>
      o.setName('time').setDescription('Your finish time, e.g. 1:23.456').setRequired(true).setMaxLength(16),
    )
    .toJSON(),

  async execute(interaction, ctx) {
    // Errors and refusals only go to the person who ran the command; a recorded time is public.
    const replyPrivately = (content: string) =>
      replyEphemeral(interaction, content);
    const replyPublicly = (content: string) => replyPublic(interaction, { content });

    if (!interaction.guildId) {
      await replyPrivately('Times are recorded per server: use this in a server.');
      return;
    }
    const guildId = interaction.guildId;
    const input = interaction.options.getString('time') ?? '';
    const result = submissionsFor(ctx.db, ctx.clock).fromCommand(guildId, interaction.user.id, input);
    // Before /setup the time is still recorded; the reply also says how to finish setting up.
    if (!result.ok) {
      await replyPrivately(
        withSetupHint(
          ctx.db,
          guildId,
          result.reason === 'attempt-limit'
            ? `You've already logged ${ATTEMPTS_PER_DAY} attempts today (the game's limit), so this time wasn't recorded. Use \`/undo\` to replace your last \`/time\`.`
            : 'That doesn\'t look like a time. Use minutes:seconds.milliseconds, e.g. `/time 1:23.456`.',
        ),
      );
      return;
    }
    await replyPublicly(withSetupHint(ctx.db, guildId, describeRecorded(interaction.user.id, result.recorded)));
  },
};
