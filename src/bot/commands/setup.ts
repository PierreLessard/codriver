import {
  ChannelType,
  InteractionContextType,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { NUDGE_UTC_MINUTES } from '../../core/nudge.js';
import {
  DEFAULT_RECAP_DELAY_MINUTES,
  isValidRecapDelay,
  MAX_RECAP_DELAY_MINUTES,
  MIN_RECAP_DELAY_MINUTES,
} from '../../core/settings.js';
import { WEEKLY_AFTER_DAILY_MINUTES } from '../../core/weekly.js';
import { getGuildSettings, saveGuildSettings, type GuildSettingsPatch } from '../../db/settings.js';
import type { Command, CommandInteraction } from './types.js';
import { replyEphemeral } from './reply.js';

/** `5` → `00:05 UTC`. */
export function recapClock(delayMinutes: number): string {
  const h = Math.floor(delayMinutes / 60);
  const m = delayMinutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')} UTC`;
}

function ephemeral(interaction: CommandInteraction, content: string) {
  return replyEphemeral(interaction, content);
}

export const setup: Command = {
  definition: new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Set up Co-Driver: channel, recap delay and optional extras (Manage Server; unofficial rally52 bot)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setContexts(InteractionContextType.Guild)
    .addChannelOption((o) =>
      o
        .setName('channel')
        .setDescription('Where players post their times and where the daily recap goes')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(true),
    )
    .addIntegerOption((o) =>
      o
        .setName('recap_delay')
        .setDescription(`Minutes after the 00:00 UTC reset to post the recap (default ${DEFAULT_RECAP_DELAY_MINUTES})`)
        .setMinValue(MIN_RECAP_DELAY_MINUTES)
        .setMaxValue(MAX_RECAP_DELAY_MINUTES),
    )
    .addBooleanOption((o) =>
      o
        .setName('nudges')
        .setDescription(`Afternoon nudge at ${recapClock(NUDGE_UTC_MINUTES)} for people who raced yesterday but not today (default off)`),
    )
    .addBooleanOption((o) =>
      o.setName('callouts').setDescription("🥇 on a run that takes the lead on today's board (default off)"),
    )
    .addBooleanOption((o) =>
      o.setName('weekly').setDescription("Monday post with last week's podium, after the daily recap (default off)"),
    )
    .addBooleanOption((o) =>
      o
        .setName('attempts_done')
        .setDescription("Post when a player finishes their last attempt of the day, with today's top 5 (default on)"),
    )
    .toJSON(),

  async execute(interaction, ctx) {
    const guildId = interaction.guildId;
    if (!guildId) {
      await ephemeral(interaction, '`/setup` only works in a server.');
      return;
    }
    // Manage Server is only the *default* permission: server admins can open the command to others in
    // Server Settings -> Integrations. /setup changes the whole server's settings, so check it here too.
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
      await ephemeral(interaction, 'Only people with Manage Server can run /setup.');
      return;
    }
    const channel = interaction.options.getChannel?.('channel') ?? null;
    if (!channel) {
      await ephemeral(interaction, 'Pick a channel: `/setup channel:#rally`.');
      return;
    }
    const delay = interaction.options.getInteger?.('recap_delay') ?? null;
    if (delay !== null && !isValidRecapDelay(delay)) {
      await ephemeral(interaction, `The recap delay must be ${MIN_RECAP_DELAY_MINUTES} to ${MAX_RECAP_DELAY_MINUTES} minutes.`);
      return;
    }

    const nudges = interaction.options.getBoolean?.('nudges') ?? null;
    const callouts = interaction.options.getBoolean?.('callouts') ?? null;
    const weekly = interaction.options.getBoolean?.('weekly') ?? null;
    const attemptsDone = interaction.options.getBoolean?.('attempts_done') ?? null;

    const previous = getGuildSettings(ctx.db, guildId)?.channelId ?? null;
    const patch: GuildSettingsPatch = { channelId: channel.id };
    if (delay !== null) patch.recapDelayMinutes = delay;
    if (nudges !== null) patch.nudgesEnabled = nudges;
    if (callouts !== null) patch.calloutsEnabled = callouts;
    if (weekly !== null) patch.weeklyEnabled = weekly;
    if (attemptsDone !== null) patch.attemptsDoneEnabled = attemptsDone;
    const saved = saveGuildSettings(ctx.db, guildId, patch, ctx.clock.now());
    ctx.onSettingsChanged?.(guildId);

    const lines = [
      `✅ Co-Driver will collect times in <#${saved.channelId}>` +
        (previous && previous !== saved.channelId ? ` (was <#${previous}>)` : '') +
        ` and post the daily recap there at **${recapClock(saved.recapDelayMinutes)}**, ` +
        `${saved.recapDelayMinutes} min after the daily reset.`,
    ];
    lines.push(
      saved.nudgesEnabled
        ? `⏰ Afternoon nudge is **on**: at ${recapClock(NUDGE_UTC_MINUTES)} I mention people who raced yesterday but not today yet (\`/pings off\` opts out).`
        : '⏰ Afternoon nudge is off (`/setup nudges:True` to turn it on).',
    );
    lines.push(
      saved.calloutsEnabled
        ? "🥇 Lead callouts are **on**: a run that takes the lead on today's board gets 🥇 (a reaction, or a line in the reply). No pings."
        : '🥇 Lead callouts are off (`/setup callouts:True` to turn them on).',
    );
    lines.push(
      saved.weeklyEnabled
        ? `🏆 Weekly recap is **on**: Mondays at ${recapClock(saved.recapDelayMinutes + WEEKLY_AFTER_DAILY_MINUTES)}, last week's podium (\`/pings off\` opts out).`
        : '🏆 Weekly recap is off (`/setup weekly:True` to turn it on).',
    );
    lines.push(
      saved.attemptsDoneEnabled
        ? "🏁 \"All attempts done\" is **on**: when someone finishes their last attempt of the day, I post their attempts and today's top 5 here. No pings (`/setup attempts_done:False` turns it off)."
        : '🏁 "All attempts done" is off (`/setup attempts_done:True` to turn it on).',
    );
    const missing = ctx.missingBotPermissions?.(channel.id) ?? null;
    if (missing && missing.length > 0) {
      lines.push(`⚠️ I'm missing these permissions in <#${channel.id}>: ${missing.join(', ')}. Give my role access there.`);
    }
    lines.push('Co-Driver is an unofficial fan bot, not affiliated with rally52.');
    await ephemeral(interaction, lines.join('\n'));
  },
};
