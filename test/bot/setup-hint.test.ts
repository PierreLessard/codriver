import type { DatabaseSync } from 'node:sqlite';
import { MessageFlags, type InteractionReplyOptions } from 'discord.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { SETUP_HINT, setupHint, withSetupHint } from '../../src/bot/commands/setup-hint.js';
import type { CommandInteraction } from '../../src/bot/commands/types.js';
import { dispatchCommand } from '../../src/bot/dispatch.js';
import { FakeClock } from '../../src/core/clock.js';
import { openDb } from '../../src/db/db.js';
import { ensureGuild, saveGuildSettings } from '../../src/db/settings.js';
import { handleRequest } from '../../src/web/app.js';

const clock = new FakeClock('2026-11-13T18:00:00Z');
let db: DatabaseSync;

beforeEach(() => {
  db = openDb(':memory:', clock);
});

async function run(commandName: string, opts: { time?: string } = {}) {
  const replies: InteractionReplyOptions[] = [];
  const interaction: CommandInteraction = {
    commandName,
    createdTimestamp: clock.now(),
    guildId: 'g1',
    user: { id: 'u1' },
    options: { getString: (name) => (name === 'time' ? (opts.time ?? null) : null) },
    reply: async (o) => {
      replies.push(o);
    },
  };
  expect(await dispatchCommand(interaction, { clock, db, wsPingMs: 0 })).toBe(true);
  expect(replies).toHaveLength(1);
  expect(replies[0]!.allowedMentions).toEqual({ parse: [] });
  return replies[0]!;
}

const runCount = () => (db.prepare('SELECT COUNT(*) AS n FROM runs WHERE deleted_at IS NULL').get() as { n: number }).n;

describe('setup hint helper', () => {
  it('is shown until the guild has a channel, including for unknown guilds', () => {
    expect(setupHint(db, 'g1')).toBe(SETUP_HINT);
    ensureGuild(db, 'g1', 0);
    expect(setupHint(db, 'g1')).toBe(SETUP_HINT);
    saveGuildSettings(db, 'g1', { channelId: 'c1' }, 0);
    expect(setupHint(db, 'g1')).toBeUndefined();
    expect(withSetupHint(db, 'g1', 'x')).toBe('x');
    expect(withSetupHint(db, 'g2', 'x')).toBe(`x\n${SETUP_HINT}`);
  });

  it('names /setup and Manage Server, and pings nobody', () => {
    expect(SETUP_HINT).toContain('`/setup channel:#your-rally-channel`');
    expect(SETUP_HINT).toContain('**Manage Server**');
    expect(SETUP_HINT).not.toMatch(/<@|@everyone|@here/);
  });
});

describe.each([
  ['before /setup', false],
  ['after /setup', true],
])('commands %s', (_label, isSetUp) => {
  beforeEach(() => {
    if (isSetUp) saveGuildSettings(db, 'g1', { channelId: 'c1' }, 0);
  });
  const expectHint = (text: unknown) =>
    isSetUp ? expect(String(text ?? '')).not.toContain(SETUP_HINT) : expect(String(text)).toContain(SETUP_HINT);

  it('/time still records, and adds the hint to its public reply', async () => {
    const reply = await run('time', { time: '1:23.456' });
    expect(runCount()).toBe(1);
    expect(reply.flags).toBeUndefined();
    expect(String(reply.content)).toMatch(/^✅ <@u1> recorded \*\*1:23.456\*\*/);
    expectHint(reply.content);
  });

  it('/time with a bad time records nothing and adds the hint to its ephemeral reply', async () => {
    const reply = await run('time', { time: 'fast' });
    expect(runCount()).toBe(0);
    expect(reply.flags).toBe(MessageFlags.Ephemeral);
    expectHint(reply.content);
  });

  it('/undo adds the hint to its ephemeral reply', async () => {
    await run('time', { time: '1:23.456' });
    const reply = await run('undo');
    expect(runCount()).toBe(0);
    expect(reply.flags).toBe(MessageFlags.Ephemeral);
    expect(String(reply.content)).toMatch(/^↩️ Removed/);
    expectHint(reply.content);
  });

  it('/leaderboard keeps its public embed and adds the hint as content', async () => {
    const reply = await run('leaderboard');
    expect(reply.flags).toBeUndefined();
    expect(reply.embeds).toHaveLength(1);
    if (isSetUp) expect(reply).not.toHaveProperty('content');
    else expect(reply.content).toBe(SETUP_HINT);
  });

  it('/me shows its embed publicly and adds the hint as content', async () => {
    const reply = await run('me');
    expect(reply.flags).toBeUndefined();
    expect(reply.embeds).toHaveLength(1);
    if (isSetUp) expect(reply).not.toHaveProperty('content');
    else expect(reply.content).toBe(SETUP_HINT);
  });
});

describe('web 404', () => {
  it('stays a 404 for a guild with no row, and says to run /setup', () => {
    const res = handleRequest('GET', '/g/123456789012345678', { db, clock });
    expect(res.status).toBe(404);
    expect(res.body).toContain('If this is your server, run <code>/setup</code> in Discord first.');
  });
});
