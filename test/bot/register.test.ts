import { describe, expect, it } from 'vitest';
import { commands } from '../../src/bot/commands/index.js';
import { describeRegistration, registerCommands, type CommandsRest } from '../../src/bot/register.js';

const APP = '111';
const GUILD = '222';
const GLOBAL_ROUTE = `/applications/${APP}/commands`;
const GUILD_ROUTE = `/applications/${APP}/guilds/${GUILD}/commands`;

function fakeRest() {
  const calls: { method: 'put'; route: string; body?: unknown }[] = [];
  const rest: CommandsRest = {
    put: async (route, { body }) => {
      calls.push({ method: 'put', route, body });
      return body;
    },
  };
  return { rest, calls };
}

const definitions = commands.map((c) => c.definition);
const names = definitions.map((d) => d.name);

describe('registerCommands', () => {
  it('guild scope: one bulk overwrite in the dev guild, no global calls', async () => {
    const { rest, calls } = fakeRest();
    const r = await registerCommands(rest, { appId: APP, devGuildId: GUILD, commandScope: 'guild' });
    expect(calls).toEqual([{ method: 'put', route: GUILD_ROUTE, body: definitions }]);
    expect(r).toEqual({ scope: 'guild', names, clearedGuild: false });
  });

  it('global scope: one bulk overwrite', async () => {
    const { rest, calls } = fakeRest();
    const r = await registerCommands(rest, { appId: APP, devGuildId: null, commandScope: 'global' });
    expect(calls).toEqual([{ method: 'put', route: GLOBAL_ROUTE, body: definitions }]);
    expect(r).toEqual({ scope: 'global', names, clearedGuild: false });
  });

  it('--clear-guild removes the dev guild copies after the global push', async () => {
    const { rest, calls } = fakeRest();
    const r = await registerCommands(rest, { appId: APP, devGuildId: GUILD, commandScope: 'global' }, { clearGuild: true });
    expect(calls.map((c) => [c.method, c.route])).toEqual([
      ['put', GLOBAL_ROUTE],
      ['put', GUILD_ROUTE],
    ]);
    expect(calls[1]!.body).toEqual([]);
    expect(r.clearedGuild).toBe(true);
  });

  it('refuses meaningless guild-scope combinations before calling Discord', async () => {
    const { rest, calls } = fakeRest();
    await expect(registerCommands(rest, { appId: APP, devGuildId: null, commandScope: 'guild' })).rejects.toThrow(
      /needs DISCORD_DEV_GUILD_ID/,
    );
    await expect(
      registerCommands(rest, { appId: APP, devGuildId: GUILD, commandScope: 'guild' }, { clearGuild: true }),
    ).rejects.toThrow(/only makes sense with DISCORD_COMMAND_SCOPE=global/);
    expect(calls).toEqual([]);
  });

  it('refuses --clear-guild without a dev guild, after the global push succeeded', async () => {
    const { rest, calls } = fakeRest();
    await expect(
      registerCommands(rest, { appId: APP, devGuildId: null, commandScope: 'global' }, { clearGuild: true }),
    ).rejects.toThrow(/--clear-guild needs DISCORD_DEV_GUILD_ID/);
    expect(calls.map((c) => c.method)).toEqual(['put']);
  });

});

describe('describeRegistration', () => {
  it('says where, and what was cleared', () => {
    expect(describeRegistration({ scope: 'guild', names: ['ping'], clearedGuild: false })).toBe(
      'Registered 1 command(s) in the dev guild: /ping',
    );
    expect(describeRegistration({ scope: 'global', names: ['ping', 'me'], clearedGuild: true })).toBe(
      'Registered 2 command(s) globally (all servers; may take a while to show): /ping, /me; removed the dev guild copies',
    );
  });
});
