import { pathToFileURL } from 'node:url';
import { REST, Routes, type RESTPostAPIApplicationCommandsJSONBody } from 'discord.js';
import { commands } from './commands/index.js';
import { loadConfig, type BotConfig } from './config.js';

/** The slice of discord.js REST used here; easy to fake in tests. */
export interface CommandsRest {
  put(route: `/${string}`, options: { body: unknown }): Promise<unknown>;
}

export interface RegisterResult {
  scope: BotConfig['commandScope'];
  /** Our slash commands that were pushed. */
  names: string[];
  /** The dev guild's copies were removed (--clear-guild). */
  clearedGuild: boolean;
}

/**
 * Push our slash command definitions.
 * - `guild`: bulk overwrite in the dev guild (instant).
 * - `global`: bulk overwrite globally. With `clearGuild`, then empty the dev guild's commands so they
 *   don't show twice there.
 */
export async function registerCommands(
  rest: CommandsRest,
  cfg: Pick<BotConfig, 'appId' | 'devGuildId' | 'commandScope'>,
  opts: { clearGuild?: boolean } = {},
  definitions: readonly RESTPostAPIApplicationCommandsJSONBody[] = commands.map((c) => c.definition),
): Promise<RegisterResult> {
  const names = definitions.map((d) => d.name);

  if (cfg.commandScope === 'guild') {
    if (!cfg.devGuildId) throw new Error('Guild scope needs DISCORD_DEV_GUILD_ID.');
    if (opts.clearGuild) throw new Error('--clear-guild only makes sense with DISCORD_COMMAND_SCOPE=global.');
    await rest.put(Routes.applicationGuildCommands(cfg.appId, cfg.devGuildId), { body: definitions });
    return { scope: 'guild', names, clearedGuild: false };
  }

  await rest.put(Routes.applicationCommands(cfg.appId), { body: definitions });

  let clearedGuild = false;
  if (opts.clearGuild) {
    if (!cfg.devGuildId) throw new Error('--clear-guild needs DISCORD_DEV_GUILD_ID.');
    await rest.put(Routes.applicationGuildCommands(cfg.appId, cfg.devGuildId), { body: [] });
    clearedGuild = true;
  }
  return { scope: 'global', names, clearedGuild };
}

export function describeRegistration(r: RegisterResult): string {
  const where = r.scope === 'guild' ? 'in the dev guild' : 'globally (all servers; may take a while to show)';
  const cleared = r.clearedGuild ? '; removed the dev guild copies' : '';
  return `Registered ${r.names.length} command(s) ${where}: /${r.names.join(', /')}${cleared}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cfg = loadConfig();
  const rest = new REST().setToken(cfg.token);
  const result = await registerCommands(rest, cfg, { clearGuild: process.argv.includes('--clear-guild') });
  console.log(describeRegistration(result));
}
