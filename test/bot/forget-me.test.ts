import type { DatabaseSync } from 'node:sqlite';
import { MessageFlags, type InteractionReplyOptions } from 'discord.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { FORGET_ME } from '../../src/bot/commands/forget-me.js';
import { commands } from '../../src/bot/commands/index.js';
import type { CommandInteraction } from '../../src/bot/commands/types.js';
import { dispatchCommand } from '../../src/bot/dispatch.js';
import { submissionsFor } from '../../src/bot/submissions.js';
import { FakeClock, toStageDay } from '../../src/core/clock.js';
import { dayStandings } from '../../src/core/standings.js';
import { openDb } from '../../src/db/db.js';
import { NO_DATA, userData } from '../../src/db/forget.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { rememberMemberName, saveGuildSettings } from '../../src/db/settings.js';

let clock: FakeClock;
let db: DatabaseSync;
const DAY = toStageDay('2026-11-14');

beforeEach(() => {
  clock = new FakeClock('2026-11-14T18:00:00Z');
  db = openDb(':memory:', clock);
  for (const g of ['g1', 'g2']) saveGuildSettings(db, g, { channelId: 'c' }, 0);
  const subs = submissionsFor(db, clock);
  subs.fromCommand('g1', 'u1', '1:30.000');
  subs.fromCommand('g2', 'u1', '1:31.000');
  subs.fromCommand('g1', 'u2', '1:35.000');
  rememberMemberName(db, 'g1', 'u1', 'Ana', 0);
  rememberMemberName(db, 'g1', 'u2', 'Bo', 0);
});

async function forgetMe(confirm: boolean | null, opts: { userId?: string; guildId?: string | null } = {}) {
  const replies: InteractionReplyOptions[] = [];
  const interaction: CommandInteraction = {
    commandName: FORGET_ME,
    createdTimestamp: clock.now(),
    guildId: opts.guildId === undefined ? 'g1' : opts.guildId,
    user: { id: opts.userId ?? 'u1' },
    options: { getString: () => null, getBoolean: (name) => (name === 'confirm' ? confirm : null) },
    reply: async (o) => {
      replies.push(o);
    },
  };
  expect(await dispatchCommand(interaction, { clock, db, wsPingMs: 0 })).toBe(true);
  expect(replies).toHaveLength(1);
  const reply = replies[0]!;
  expect(reply.flags).toBe(MessageFlags.Ephemeral);
  expect(reply.allowedMentions).toEqual({ parse: [] });
  return String(reply.content);
}

describe('/forget-me', () => {
  it('without confirm, spells out what would go and deletes nothing', async () => {
    for (const confirm of [null, false]) {
      const text = await forgetMe(confirm);
      expect(text).toContain('permanently deletes all your Co-Driver data, in every server');
      expect(text).toContain('• 2 times (with any share details');
      expect(text).toContain('in 2 servers');
      expect(text).toContain('• 1 saved display name');
      expect(text).toContain('• your ping setting');
      expect(text).toContain('`/forget-me confirm:True`');
      expect(userData(db, 'u1').runs).toBe(2);
    }
  });

  it('with confirm:True, hard-deletes everything in every server and says so', async () => {
    const text = await forgetMe(true);
    expect(text).toMatch(/^🗑️ Done\. Deleted:/);
    expect(text).toContain('• 2 times');
    expect(text).toContain('store that again');
    expect(userData(db, 'u1')).toEqual(NO_DATA);
  });

  it("leaves other players' data alone, and standings recompute without the user", async () => {
    await forgetMe(true);
    expect(userData(db, 'u2')).toMatchObject({ runs: 1, names: 1, account: true });
    const board = dayStandings(runsInWindow(db, 'g1', { from: DAY, to: DAY }), DAY);
    expect(board.map((s) => [s.userId, s.rank])).toEqual([['u2', 1]]);
  });

  it('works from a DM too (the deletion is not tied to one server)', async () => {
    expect(await forgetMe(null, { guildId: null })).toContain('in 2 servers');
    await forgetMe(true, { guildId: null });
    expect(userData(db, 'u1')).toEqual(NO_DATA);
  });

  it('says so when nothing is stored, and a second confirm is harmless', async () => {
    expect(await forgetMe(null, { userId: 'stranger' })).toBe('Co-Driver has nothing stored about you. Nothing to delete.');
    await forgetMe(true);
    expect(await forgetMe(true)).toBe('Co-Driver has nothing stored about you. Nothing was deleted.');
  });

  it('is defined for servers and bot DMs, with an optional boolean confirm, and says unofficial', () => {
    const def = commands.find((c) => c.definition.name === FORGET_ME)!.definition;
    expect(def.contexts).toEqual([0, 1]);
    expect(def.options).toEqual([expect.objectContaining({ name: 'confirm', type: 5 })]);
    expect((def.options![0] as { required?: boolean }).required).toBeFalsy();
    expect(def.description).toContain('unofficial');
    expect(def.description.length).toBeLessThanOrEqual(100);
  });
});
