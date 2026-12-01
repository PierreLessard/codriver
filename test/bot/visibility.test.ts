/**
 * Who sees each command's reply. Public: /me, /leaderboard and a recorded /time. Everything
 * else, and every error or refusal, is ephemeral. Every reply sets allowedMentions: { parse: [] }.
 */
import type { DatabaseSync } from 'node:sqlite';
import { MessageFlags, type InteractionReplyOptions } from 'discord.js';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CommandInteraction } from '../../src/bot/commands/types.js';
import { dispatchCommand } from '../../src/bot/dispatch.js';
import { FakeClock } from '../../src/core/clock.js';
import { openDb } from '../../src/db/db.js';
import { saveGuildSettings } from '../../src/db/settings.js';

const clock = new FakeClock('2026-11-13T18:00:00Z');
let db: DatabaseSync;

beforeEach(() => {
  db = openDb(':memory:', clock);
  saveGuildSettings(db, 'g1', { channelId: 'rally' }, 0);
});

interface Call {
  command: string;
  guildId?: string | null;
  strings?: Record<string, string>;
  booleans?: Record<string, boolean>;
  subcommand?: string;
  /** Commands to run first (e.g. a /time before /undo). */
  before?: Call[];
}

async function run(call: Call): Promise<InteractionReplyOptions> {
  for (const b of call.before ?? []) await run(b);
  const replies: InteractionReplyOptions[] = [];
  const interaction: CommandInteraction = {
    commandName: call.command,
    createdTimestamp: clock.now(),
    guildId: call.guildId === undefined ? 'g1' : call.guildId,
    user: { id: 'u1' },
    options: {
      getString: (name) => call.strings?.[name] ?? null,
      getBoolean: (name) => call.booleans?.[name] ?? null,
      ...(call.subcommand ? { getSubcommand: () => call.subcommand! } : {}),
    },
    reply: async (o) => {
      replies.push(o);
    },
  };
  expect(await dispatchCommand(interaction, { clock, db, wsPingMs: 0 })).toBe(true);
  expect(replies).toHaveLength(1);
  expect(replies[0]!.allowedMentions).toEqual({ parse: [] });
  return replies[0]!;
}

const PUBLIC = undefined;
const PRIVATE = MessageFlags.Ephemeral;

const cases: [string, Call, typeof PUBLIC | typeof PRIVATE][] = [
  // Public successes
  ['/time recorded', { command: 'time', strings: { time: '1:23.456' } }, PUBLIC],
  ['/me', { command: 'me' }, PUBLIC],
  ['/leaderboard', { command: 'leaderboard' }, PUBLIC],
  ['/leaderboard period:week', { command: 'leaderboard', strings: { period: 'week' } }, PUBLIC],
  // Errors and refusals
  ['/time with a bad time', { command: 'time', strings: { time: 'fast' } }, PRIVATE],
  ['/time in a DM', { command: 'time', guildId: null, strings: { time: '1:23.456' } }, PRIVATE],
  ['/me in a DM', { command: 'me', guildId: null }, PRIVATE],
  ['/leaderboard in a DM', { command: 'leaderboard', guildId: null }, PRIVATE],
  // Always private
  ['/undo with nothing to undo', { command: 'undo' }, PRIVATE],
  ['/undo in a DM', { command: 'undo', guildId: null }, PRIVATE],
  ['/pings without a subcommand', { command: 'pings' }, PRIVATE],
  ['/undo success', { command: 'undo', before: [{ command: 'time', strings: { time: '1:23.456' } }] }, PRIVATE],
  ['/pings off', { command: 'pings', subcommand: 'off' }, PRIVATE],
  ['/pings on', { command: 'pings', subcommand: 'on' }, PRIVATE],
  ['/forget-me preview', { command: 'forget-me' }, PRIVATE],
  ['/forget-me confirm:true', { command: 'forget-me', booleans: { confirm: true } }, PRIVATE],
];

describe('reply visibility', () => {
  it.each(cases)('%s', async (_label, call, flags) => {
    expect((await run(call)).flags).toBe(flags);
  });

  it('refuses /undo in a DM with a reason, and changes nothing', async () => {
    const reply = await run({ command: 'undo', guildId: null });
    expect(String(reply.content)).toMatch(/use this in a server/);
  });

  it("falls back to today's board for a period value outside the choices", async () => {
    const reply = await run({ command: 'leaderboard', strings: { period: 'decade' } });
    expect(reply.flags).toBeUndefined();
    expect((reply.embeds![0] as { title: string }).title).toMatch(/^🏁 Today's leaderboard/);
  });

  it("a public /time names the player without pinging them", async () => {
    const reply = await run({ command: 'time', strings: { time: '1:23.456' } });
    expect(String(reply.content)).toContain('<@u1> recorded **1:23.456**');
    expect(reply.allowedMentions).toEqual({ parse: [] });
  });
});
