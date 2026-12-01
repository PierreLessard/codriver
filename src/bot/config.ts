import { DEFAULT_DB_PATH } from '../db/db.js';

/**
 * Where slash commands are registered. `guild`: only in DISCORD_DEV_GUILD_ID, updates instantly
 * (development). `global`: every server the bot is in (production; Discord may take a while to
 * propagate changes).
 */
export type CommandScope = 'guild' | 'global';

export interface BotConfig {
  token: string;
  appId: string;
  /** The dev server; required for `guild` scope, optional for `global` (used by --clear-guild). */
  devGuildId: string | null;
  commandScope: CommandScope;
  dbPath: string;
  /**
   * CODRIVER_WEB_URL: the public base address of the web leaderboard (e.g. https://codriver.example.com),
   * for the weekly recap's "Full leaderboard" button. Unset: no link.
   */
  webUrl: string | null;
}

const LOAD_HINT = 'Copy .env.example to .env and fill it in.';

/**
 * Read config from the environment. Error messages name missing variables but never print values.
 * DISCORD_COMMAND_SCOPE defaults to `guild` when DISCORD_DEV_GUILD_ID is set, else `global`.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): BotConfig {
  const value = (k: string) => env[k]?.trim() || null;
  const devGuildId = value('DISCORD_DEV_GUILD_ID');

  const scopeRaw = value('DISCORD_COMMAND_SCOPE');
  if (scopeRaw !== null && scopeRaw !== 'guild' && scopeRaw !== 'global') {
    throw new Error('DISCORD_COMMAND_SCOPE must be `guild` or `global`.');
  }
  const commandScope: CommandScope = scopeRaw ?? (devGuildId ? 'guild' : 'global');

  const webUrl = value('CODRIVER_WEB_URL');
  if (webUrl !== null && !/^https?:\/\/[^\s/]+(\/\S*)?$/.test(webUrl)) {
    throw new Error('CODRIVER_WEB_URL must be an http(s) address, e.g. https://codriver.example.com.');
  }

  const required = ['DISCORD_TOKEN', 'DISCORD_APP_ID', ...(commandScope === 'guild' ? ['DISCORD_DEV_GUILD_ID'] : [])];
  const missing = required.filter((k) => !value(k));
  if (missing.length > 0) {
    throw new Error(`Missing environment variable(s): ${missing.join(', ')}. ${LOAD_HINT}`);
  }
  return {
    token: value('DISCORD_TOKEN')!,
    appId: value('DISCORD_APP_ID')!,
    devGuildId,
    commandScope,
    dbPath: value('CODRIVER_DB') ?? DEFAULT_DB_PATH,
    webUrl: webUrl?.replace(/\/+$/, '') ?? null,
  };
}
