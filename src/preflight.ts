/**
 * Config check: `npm run preflight [-- --service bot|web]`. Checks what a service needs before it
 * starts, and never prints a value, only names and what's wrong.
 *
 * - bot: the token and application ID look right, the command scope is consistent, and the database
 *   can be opened or created.
 * - web: the database exists and is readable at the code's schema, and no bot token is set (the web
 *   page never needs it).
 */

export type PreflightService = 'bot' | 'web';
export const PREFLIGHT_SERVICES: readonly PreflightService[] = ['bot', 'web'];

/** Filesystem and database facts, injected so tests can fake them. */
export interface PreflightProbe {
  exists(path: string): boolean;
  readable(path: string): boolean;
  writable(path: string): boolean;
  /** The file's schema version, or null when it can't be read as a database. */
  schemaVersion(path: string): number | null;
  /** The folder a path lives in. */
  dirname(path: string): string;
}

export interface PreflightInput {
  service: PreflightService;
  env: (name: string) => string | null;
  probe: PreflightProbe;
  /** migrations.length */
  requiredSchema: number;
  defaultDbPath: string;
}

const SNOWFLAKE = /^\d{17,20}$/;
/** Discord bot tokens are three dot-separated base64url parts. */
const BOT_TOKEN = /^[\w-]{20,}\.[\w-]{4,}\.[\w-]{20,}$/;
/** CODRIVER_WEB_URL, exactly as src/bot/config.ts checks it. */
const WEB_URL = /^https?:\/\/[^\s/]+(\/\S*)?$/;

export function preflight({ service, env, probe, requiredSchema, defaultDbPath }: PreflightInput): string[] {
  const problems: string[] = [];
  const has = (name: string) => env(name) !== null;

  const requireMatch = (name: string, re: RegExp, what: string) => {
    const v = env(name);
    if (v === null) problems.push(`${name} is missing`);
    else if (!re.test(v)) problems.push(`${name} doesn't look like ${what}`);
  };
  const mustNotHave = (name: string, why: string) => {
    if (has(name)) problems.push(`${name} is set, but ${why}`);
  };
  const dbPath = env('CODRIVER_DB') ?? defaultDbPath;
  /** Schema checks for an existing database file. `older` is fine only for the bot, which migrates. */
  const checkSchema = (allowOlder: boolean) => {
    const v = probe.schemaVersion(dbPath);
    if (v === null) problems.push('CODRIVER_DB is not a readable Co-Driver database');
    else if (v > requiredSchema) problems.push(`the database schema (${v}) is newer than this code (${requiredSchema}): update the code`);
    else if (v < requiredSchema && !allowOlder) {
      problems.push(`the database schema (${v}) is older than this code (${requiredSchema}): start the bot first, it migrates`);
    }
  };

  if (service === 'bot') {
    requireMatch('DISCORD_TOKEN', BOT_TOKEN, 'a bot token');
    requireMatch('DISCORD_APP_ID', SNOWFLAKE, 'an application ID');
    const scope = env('DISCORD_COMMAND_SCOPE');
    if (scope !== null && scope !== 'guild' && scope !== 'global') problems.push('DISCORD_COMMAND_SCOPE must be `guild` or `global`');
    const effective = scope ?? (has('DISCORD_DEV_GUILD_ID') ? 'guild' : 'global');
    if (effective === 'global') mustNotHave('DISCORD_DEV_GUILD_ID', 'production (global commands) must not have a dev server');
    else requireMatch('DISCORD_DEV_GUILD_ID', SNOWFLAKE, 'a server ID');
    // Optional: the same rule as src/bot/config.ts, so preflight never rejects what the bot accepts.
    const webUrl = env('CODRIVER_WEB_URL');
    if (webUrl !== null && !WEB_URL.test(webUrl)) problems.push('CODRIVER_WEB_URL must be an http(s) address');

    if (probe.exists(dbPath)) {
      if (!probe.readable(dbPath) || !probe.writable(dbPath)) problems.push('CODRIVER_DB is not readable and writable');
      checkSchema(true);
    } else if (!probe.exists(probe.dirname(dbPath)) || !probe.writable(probe.dirname(dbPath))) {
      problems.push("CODRIVER_DB doesn't exist yet and its folder isn't writable, so the bot can't create it");
    }
  }

  if (service === 'web') {
    mustNotHave('DISCORD_TOKEN', 'the web page never needs the bot token');
    if (!probe.exists(dbPath)) problems.push("CODRIVER_DB doesn't exist: start the bot first, it creates it");
    else {
      if (!probe.readable(dbPath)) problems.push('CODRIVER_DB is not readable');
      checkSchema(false);
    }
  }

  return problems;
}

/** The lines to print for one service: names and problems only, never values. */
export function preflightReport(service: PreflightService, problems: readonly string[]): string[] {
  if (problems.length === 0) return [`Preflight (${service}): OK`];
  return [`Preflight (${service}): ${problems.length} problem${problems.length === 1 ? '' : 's'}`, ...problems.map((p) => `  - ${p}`)];
}
