import type { InteractionReplyOptions, RESTPostAPIChatInputApplicationCommandsJSONBody } from 'discord.js';
import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../../core/clock.js';

/**
 * The slice of a chat-input interaction that command handlers use. Easy to fake in tests.
 * The optional option getters are always present on a real discord.js interaction; they are
 * optional only so that test fakes need not provide them.
 */
export interface CommandInteraction {
  commandName: string;
  createdTimestamp: number;
  /** null when the command is used outside a server (DMs). */
  guildId: string | null;
  /** Who ran the command. */
  user: { id: string };
  /**
   * The member's permissions in the channel, or null outside a server. Always present on a real
   * interaction; optional only so other fakes need not provide it (commands that check it treat a
   * missing value as "not allowed").
   */
  memberPermissions?: { has(permission: bigint): boolean } | null;
  options: {
    getString(name: string): string | null;
    getInteger?(name: string): number | null;
    getBoolean?(name: string): boolean | null;
    getChannel?(name: string): { id: string } | null;
    getUser?(name: string): { id: string; bot: boolean } | null;
    getSubcommand?(): string;
  };
  reply(options: InteractionReplyOptions): Promise<unknown>;
}

export interface CommandContext {
  clock: Clock;
  db: DatabaseSync;
  /** Gateway websocket heartbeat in ms, or -1 if not known yet. */
  wsPingMs: number;
  /** Called after a guild's settings were saved (e.g. so the recap scheduler re-checks now). */
  onSettingsChanged?(guildId: string): void;
  /**
   * Names of the permissions the bot is missing in a channel, or null if that cannot be checked
   * (channel not cached). Empty means all good.
   */
  missingBotPermissions?(channelId: string): string[] | null;
  /** /board previews waiting for Confirm. Absent: the bot's shared one. */
  boardSessions?: import('../board.js').BoardSessions;
}

export interface Command {
  definition: RESTPostAPIChatInputApplicationCommandsJSONBody;
  execute(interaction: CommandInteraction, ctx: CommandContext): Promise<void>;
}
