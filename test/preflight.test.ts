import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeClock } from '../src/core/clock.js';
import { openDb, probeSchemaVersion } from '../src/db/db.js';
import { migrations } from '../src/db/migrations/index.js';
import { preflight, preflightReport, type PreflightProbe, type PreflightService } from '../src/preflight.js';

const REQUIRED = migrations.length;
/** The shape of a bot token, and nothing like a real one. */
const TOKEN = ['x'.repeat(26), 'x'.repeat(6), 'x'.repeat(38)].join('.');
const APP = '123456789012345678';
const GUILD = '987654321098765432';
const DB = '/var/lib/codriver/codriver.db';

/** A probe where the DB exists at the code's schema in a writable folder, unless told otherwise. */
function probe(over: Partial<{ exists: boolean; dirExists: boolean; readable: boolean; writable: boolean; dirWritable: boolean; schema: number | null }> = {}): PreflightProbe {
  const o = { exists: true, dirExists: true, readable: true, writable: true, dirWritable: true, schema: REQUIRED, ...over };
  const isDir = (p: string) => p === dirname(DB);
  return {
    exists: (p) => (isDir(p) ? o.dirExists : o.exists),
    readable: () => o.readable,
    writable: (p) => (isDir(p) ? o.dirWritable : o.writable),
    schemaVersion: () => o.schema,
    dirname,
  };
}

const ENVS: Record<PreflightService, Record<string, string>> = {
  bot: { DISCORD_TOKEN: TOKEN, DISCORD_APP_ID: APP, DISCORD_COMMAND_SCOPE: 'global', CODRIVER_DB: DB },
  web: { CODRIVER_DB: DB },
};

function check(service: PreflightService, env: Record<string, string | undefined> = {}, p: PreflightProbe = probe()) {
  const merged = { ...ENVS[service], ...env };
  return preflight({
    service,
    env: (k) => merged[k] ?? null,
    probe: p,
    requiredSchema: REQUIRED,
    defaultDbPath: './data/codriver.db',
  });
}

describe('preflight: a good production config passes for every service', () => {
  it.each(['bot', 'web'] as const)('%s', (service) => {
    expect(check(service)).toEqual([]);
  });
});

describe('preflight: bot', () => {
  it('needs a well-formed token and app id', () => {
    expect(check('bot', { DISCORD_TOKEN: undefined })).toEqual(['DISCORD_TOKEN is missing']);
    expect(check('bot', { DISCORD_TOKEN: 'not a token' })).toEqual(["DISCORD_TOKEN doesn't look like a bot token"]);
    expect(check('bot', { DISCORD_APP_ID: 'abc' })).toEqual(["DISCORD_APP_ID doesn't look like an application ID"]);
  });

  it('checks the command scope: valid value; production has no dev server; guild needs one', () => {
    expect(check('bot', { DISCORD_COMMAND_SCOPE: 'everywhere' })).toContain('DISCORD_COMMAND_SCOPE must be `guild` or `global`');
    expect(check('bot', { DISCORD_DEV_GUILD_ID: GUILD })).toEqual([
      'DISCORD_DEV_GUILD_ID is set, but production (global commands) must not have a dev server',
    ]);
    expect(check('bot', { DISCORD_COMMAND_SCOPE: 'guild' })).toEqual(['DISCORD_DEV_GUILD_ID is missing']);
    expect(check('bot', { DISCORD_COMMAND_SCOPE: 'guild', DISCORD_DEV_GUILD_ID: GUILD })).toEqual([]);
    // No scope set: a dev server means guild scope, as in src/bot/config.ts.
    expect(check('bot', { DISCORD_COMMAND_SCOPE: undefined, DISCORD_DEV_GUILD_ID: GUILD })).toEqual([]);
  });

  it('checks the optional web URL', () => {
    for (const url of ['https://codriver.example.com', 'http://127.0.0.1:8080', 'https://codriver.example.com/']) {
      expect(check('bot', { CODRIVER_WEB_URL: url })).toEqual([]);
    }
    for (const url of ['codriver.example.com', 'ftp://x', 'https://', 'https://a b']) {
      expect(check('bot', { CODRIVER_WEB_URL: url })).toEqual(['CODRIVER_WEB_URL must be an http(s) address']);
    }
  });

  it('can create a missing database only in a writable folder, and an existing one must not be newer than the code', () => {
    expect(check('bot', {}, probe({ exists: false }))).toEqual([]);
    expect(check('bot', {}, probe({ exists: false, dirWritable: false }))).toEqual([
      "CODRIVER_DB doesn't exist yet and its folder isn't writable, so the bot can't create it",
    ]);
    expect(check('bot', {}, probe({ schema: REQUIRED - 1 }))).toEqual([]); // the bot migrates
    expect(check('bot', {}, probe({ schema: REQUIRED + 1 }))).toEqual([
      `the database schema (${REQUIRED + 1}) is newer than this code (${REQUIRED}): update the code`,
    ]);
    expect(check('bot', {}, probe({ writable: false }))).toEqual(['CODRIVER_DB is not readable and writable']);
  });
});

describe('preflight: web', () => {
  it('never has the bot token', () => {
    expect(check('web', { DISCORD_TOKEN: TOKEN })).toEqual([
      'DISCORD_TOKEN is set, but the web page never needs the bot token',
    ]);
  });

  it('needs a readable database at the code schema', () => {
    expect(check('web', {}, probe({ exists: false }))).toEqual(["CODRIVER_DB doesn't exist: start the bot first, it creates it"]);
    expect(check('web', {}, probe({ readable: false }))).toContain('CODRIVER_DB is not readable');
    expect(check('web', {}, probe({ schema: REQUIRED - 1 }))).toEqual([
      `the database schema (${REQUIRED - 1}) is older than this code (${REQUIRED}): start the bot first, it migrates`,
    ]);
    expect(check('web', {}, probe({ schema: null }))).toEqual(['CODRIVER_DB is not a readable Co-Driver database']);
  });
});

describe('preflight output never contains values', () => {
  it('no problem line or report echoes a token, secret, id, URL or path', () => {
    const bad = {
      DISCORD_TOKEN: `${TOKEN}x y`,
      DISCORD_APP_ID: `${APP}z`,
      DISCORD_DEV_GUILD_ID: GUILD,
      CODRIVER_WEB_URL: 'not a url secret-ish',
    };
    for (const service of ['bot', 'web'] as const) {
      const problems = check(service, bad, probe({ schema: null }));
      const out = preflightReport(service, problems).join('\n');
      for (const value of [TOKEN, APP, GUILD, 'secret-ish', DB, '/var/lib']) expect(out).not.toContain(value);
    }
  });

  it('reports OK, or a count and one line per problem', () => {
    expect(preflightReport('web', [])).toEqual(['Preflight (web): OK']);
    expect(preflightReport('bot', ['a', 'b'])).toEqual(['Preflight (bot): 2 problems', '  - a', '  - b']);
  });
});

describe('preflight against a real database file', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('passes web once the bot has created and migrated the file', async () => {
    dir = mkdtempSync(join(tmpdir(), 'codriver-preflight-'));
    const path = join(dir, 'codriver.db');
    const { accessSync, constants, existsSync } = await import('node:fs');
    const can = (p: string, m: number) => {
      try {
        accessSync(p, m);
        return true;
      } catch {
        return false;
      }
    };
    const real: PreflightProbe = {
      exists: existsSync,
      readable: (p) => can(p, constants.R_OK),
      writable: (p) => can(p, constants.W_OK),
      schemaVersion: probeSchemaVersion,
      dirname,
    };
    const run = (service: PreflightService) =>
      preflight({ service, env: (k) => ({ ...ENVS[service], CODRIVER_DB: path })[k] ?? null, probe: real, requiredSchema: REQUIRED, defaultDbPath: path });
    expect(run('web')).toEqual(["CODRIVER_DB doesn't exist: start the bot first, it creates it"]);
    expect(run('bot')).toEqual([]); // the folder is writable, so the bot could create it
    openDb(path, new FakeClock(0)).close();
    expect(run('web')).toEqual([]);
  });
});
