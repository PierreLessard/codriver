import { describe, expect, it } from 'vitest';
import type { InteractionReplyOptions } from 'discord.js';
import { FakeClock } from '../../src/core/clock.js';
import { commands } from '../../src/bot/commands/index.js';
import type { CommandInteraction } from '../../src/bot/commands/types.js';
import { dispatchCommand } from '../../src/bot/dispatch.js';
import { loadConfig } from '../../src/bot/config.js';
import { openDb } from '../../src/db/db.js';

const db = openDb(':memory:', new FakeClock(0));

function fakeInteraction(commandName: string, createdTimestamp: number) {
  const replies: InteractionReplyOptions[] = [];
  const interaction: CommandInteraction = {
    commandName,
    createdTimestamp,
    guildId: 'g1',
    user: { id: 'u1' },
    options: { getString: () => null },
    reply: async (o) => {
      replies.push(o);
    },
  };
  return { interaction, replies };
}

describe('/ping', () => {
  it('replies once, says unofficial, reports latency and mentions nobody', async () => {
    const clock = new FakeClock('2026-11-13T12:00:00.120Z');
    const { interaction, replies } = fakeInteraction('ping', Date.parse('2026-11-13T12:00:00.000Z'));
    expect(await dispatchCommand(interaction, { clock, db, wsPingMs: 42 })).toBe(true);
    expect(replies).toHaveLength(1);
    expect(replies[0]!.content).toMatch(/Pong/);
    expect(replies[0]!.content).toMatch(/[Uu]nofficial/);
    expect(replies[0]!.content).toMatch(/Latency: 120 ms, gateway: 42 ms/);
    expect(replies[0]!.allowedMentions).toEqual({ parse: [] });
  });

  it('copes with an unknown gateway ping', async () => {
    const clock = new FakeClock(1_000);
    const { interaction, replies } = fakeInteraction('ping', 1_000);
    await dispatchCommand(interaction, { clock, db, wsPingMs: -1 });
    expect(replies[0]!.content).toMatch(/gateway: warming up/);
  });

  it('ignores unknown commands', async () => {
    const { interaction, replies } = fakeInteraction('nope', 0);
    expect(await dispatchCommand(interaction, { clock: new FakeClock(0), db, wsPingMs: 0 })).toBe(false);
    expect(replies).toHaveLength(0);
  });

  it('has a valid definition', () => {
    const def = commands.find((c) => c.definition.name === 'ping')!.definition;
    expect(def.description.length).toBeLessThanOrEqual(100);
  });
});

describe('loadConfig', () => {
  it('names missing variables without printing values', () => {
    expect(() => loadConfig({ DISCORD_TOKEN: 'secret-value' })).toThrow(/Missing environment variable\(s\): DISCORD_APP_ID\./);
    expect(() => loadConfig({ DISCORD_TOKEN: 'secret-value', DISCORD_COMMAND_SCOPE: 'guild' })).toThrow(
      /DISCORD_APP_ID, DISCORD_DEV_GUILD_ID/,
    );
    try {
      loadConfig({ DISCORD_TOKEN: 'secret-value' });
    } catch (e) {
      expect((e as Error).message).not.toContain('secret-value');
    }
  });

  it('picks the command scope: guild with a dev guild, global without, or as set', () => {
    const base = { DISCORD_TOKEN: 't', DISCORD_APP_ID: '1' };
    expect(loadConfig({ ...base, DISCORD_DEV_GUILD_ID: '2' })).toMatchObject({ commandScope: 'guild', devGuildId: '2' });
    expect(loadConfig(base)).toMatchObject({ commandScope: 'global', devGuildId: null });
    expect(loadConfig({ ...base, DISCORD_DEV_GUILD_ID: '2', DISCORD_COMMAND_SCOPE: 'global' })).toMatchObject({
      commandScope: 'global',
      devGuildId: '2',
    });
    expect(loadConfig({ ...base, DISCORD_DEV_GUILD_ID: ' ', DISCORD_COMMAND_SCOPE: ' global ' }).commandScope).toBe('global');
    expect(() => loadConfig({ ...base, DISCORD_COMMAND_SCOPE: 'everywhere' })).toThrow(/must be `guild` or `global`/);
  });

  it('defaults the database path', () => {
    const cfg = loadConfig({ DISCORD_TOKEN: 't', DISCORD_APP_ID: '1', DISCORD_DEV_GUILD_ID: '2' });
    expect(cfg.dbPath).toBe('./data/codriver.db');
  });
});
