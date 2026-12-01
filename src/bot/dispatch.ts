import { commandsByName } from './commands/index.js';
import type { CommandContext, CommandInteraction } from './commands/types.js';

/** Route a slash command to its handler. Returns false for unknown commands. */
export async function dispatchCommand(interaction: CommandInteraction, ctx: CommandContext): Promise<boolean> {
  const command = commandsByName.get(interaction.commandName);
  if (!command) return false;
  await command.execute(interaction, ctx);
  return true;
}
