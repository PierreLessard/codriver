import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { MessageFlags, type InteractionReplyOptions } from 'discord.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { commands } from '../../src/bot/commands/index.js';
import type { CommandInteraction } from '../../src/bot/commands/types.js';
import { dispatchCommand } from '../../src/bot/dispatch.js';
import { handleMessageCreate, submissionsFor, type ChatMessage } from '../../src/bot/submissions.js';
import { FakeClock, toStageDay } from '../../src/core/clock.js';
import { openDb } from '../../src/db/db.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { saveGuildSettings } from '../../src/db/settings.js';

let clock: FakeClock;
let db: DatabaseSync;

beforeEach(() => {
  clock = new FakeClock('2026-11-13T18:00:00Z');
  db = openDb(':memory:', clock);
  saveGuildSettings(db, 'g1', { channelId: 'rally' }, 0);
});

const counted = (day = '2026-11-13') =>
  runsInWindow(db, 'g1', { from: toStageDay(day), to: toStageDay(day) }).map((r) => [r.userId, r.source, r.timeMs]);

async function command(commandName: 'time' | 'undo', opts: { input?: string; userId?: string; guildId?: string | null } = {}) {
  const replies: InteractionReplyOptions[] = [];
  const interaction: CommandInteraction = {
    commandName,
    createdTimestamp: clock.now(),
    guildId: opts.guildId === undefined ? 'g1' : opts.guildId,
    user: { id: opts.userId ?? 'u1' },
    options: { getString: (name) => (name === 'time' ? (opts.input ?? null) : null) },
    reply: async (o) => {
      replies.push(o);
    },
  };
  expect(await dispatchCommand(interaction, { clock, db, wsPingMs: 0 })).toBe(true);
  expect(replies).toHaveLength(1);
  // /undo always answers privately; a recorded /time is public.
  expect(replies[0]!.flags).toBe(commandName === 'undo' ? MessageFlags.Ephemeral : undefined);
  expect(replies[0]!.allowedMentions).toEqual({ parse: [] });
  return String(replies[0]!.content);
}

describe('/undo', () => {
  it('is a guild-only command with no options that says it is unofficial', () => {
    const def = commands.find((c) => c.definition.name === 'undo')!.definition;
    expect(def.contexts).toEqual([0]);
    expect(def.options ?? []).toEqual([]);
    expect(def.description).toContain('unofficial');
  });

  it('removes a /time typo and says what the best is now', async () => {
    await command('time', { input: '1:30.000' });
    clock.advance(1_000);
    await command('time', { input: '0:13.456' });
    expect(await command('undo')).toBe(
      '↩️ Removed your `/time` entry **0:13.456** from 2026-11-13. Your best today is now **1:30.000**.',
    );
    expect(counted()).toEqual([['u1', 'command', 90_000]]);
    expect(await command('undo')).toBe('↩️ Removed your `/time` entry **1:30.000** from 2026-11-13. You have no time today now.');
    expect(await command('undo')).toContain('Nothing to undo');
  });

  it("leaves a pasted share and other players' times alone", async () => {
    const share = readFileSync(join(import.meta.dirname, '../fixtures/share/43-attempt3-no-pb.txt'), 'utf8');
    const message: ChatMessage = {
      id: 'm1',
      guildId: 'g1',
      channelId: 'rally',
      createdTimestamp: clock.now(),
      content: share,
      author: { id: 'u1', bot: false },
      webhookId: null,
      react: async () => {},
      reactions: { resolve: () => null },
    };
    await handleMessageCreate(message, submissionsFor(db, clock), () => {});
    await command('time', { input: '1:10.000', userId: 'u2' });

    expect(await command('undo')).toBe(
      'Nothing to undo: you have no `/time` entry left today (2026-11-13). To remove a pasted share, edit or delete its message.',
    );
    expect(counted()).toEqual([
      ['u2', 'command', 70_000],
      ['u1', 'share', 89_674],
    ]);
  });

  it("can't reach back into yesterday after 00:00 UTC", async () => {
    clock.set('2026-11-13T23:59:59.999Z');
    await command('time', { input: '0:13.456' });
    clock.set('2026-11-14T00:00:00.000Z');
    expect(await command('undo')).toContain('(2026-11-14)');
    expect(counted('2026-11-13')).toEqual([['u1', 'command', 13_456]]);
  });

  it('asks to be used in a server when run in a DM', async () => {
    expect(await command('undo', { guildId: null })).toContain('use this in a server');
  });

});

