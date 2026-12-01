/** /time can't go past the game's 3 attempts a day. Shares themselves are never refused. */
import type { DatabaseSync } from 'node:sqlite';
import { MessageFlags, type InteractionReplyOptions } from 'discord.js';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CommandInteraction } from '../../src/bot/commands/types.js';
import { dispatchCommand } from '../../src/bot/dispatch.js';
import { submissionsFor } from '../../src/bot/submissions.js';
import { FakeClock } from '../../src/core/clock.js';
import { periodWindow } from '../../src/core/standings.js';
import { ATTEMPTS_PER_DAY, attemptsUsed, type Submissions } from '../../src/core/submit.js';
import { openDb } from '../../src/db/db.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { saveGuildSettings } from '../../src/db/settings.js';

/** A share text in the format of test/fixtures/share. */
function share(time: string, attempt: number, stage = 45) {
  return [
    `🏁 RALLY52 #${stage}`,
    `⏱️ ${time}`,
    '🟩🟩🟩🟩🟩',
    `🗺️ Snow • Sweden • Sunset • 17 turns • 2.1 km • attempt ${attempt}/3`,
  ].join('\n');
}

let clock: FakeClock;
let db: DatabaseSync;
let subs: Submissions;
let n = 0;

beforeEach(() => {
  clock = new FakeClock('2026-11-16T15:00:00Z');
  db = openDb(':memory:', clock);
  saveGuildSettings(db, 'g1', { channelId: 'rally' }, 0);
  saveGuildSettings(db, 'g2', { channelId: 'rally2' }, 0);
  subs = submissionsFor(db, clock);
});

async function command(commandName: 'time' | 'undo', input: string | null = null, opts: { userId?: string; guildId?: string } = {}) {
  const replies: InteractionReplyOptions[] = [];
  const interaction: CommandInteraction = {
    commandName,
    createdTimestamp: clock.now(),
    guildId: opts.guildId ?? 'g1',
    user: { id: opts.userId ?? 'u1' },
    options: { getString: (name) => (name === 'time' ? input : null) },
    reply: async (o) => void replies.push(o),
  };
  expect(await dispatchCommand(interaction, { clock, db, wsPingMs: 0 })).toBe(true);
  return replies[0]!;
}

const time = (input: string, opts: { userId?: string; guildId?: string } = {}) => command('time', input, opts);
const paste = (time: string, attempt: number, userId = 'u1') =>
  subs.fromMessage({ guildId: 'g1', channelId: 'rally', messageId: `m${++n}`, userId, content: share(time, attempt), createdAt: clock.now() });
const counted = (userId = 'u1', guildId = 'g1') =>
  runsInWindow(db, guildId, periodWindow('day', '2026-11-16' as never)).filter((r) => r.userId === userId);
const recorded = (reply: InteractionReplyOptions) => reply.flags === undefined && String(reply.content).includes('recorded');
const refused = (reply: InteractionReplyOptions) =>
  reply.flags === MessageFlags.Ephemeral && /already logged 3 attempts today/.test(String(reply.content));

describe('/time and the 3-attempt limit', () => {
  it('the limit is the game\'s 3', () => {
    expect(ATTEMPTS_PER_DAY).toBe(3);
    expect(attemptsUsed({ runs: 2, highestAttempt: null })).toBe(2);
    expect(attemptsUsed({ runs: 1, highestAttempt: 3 })).toBe(3);
    expect(attemptsUsed({ runs: 3, highestAttempt: 1 })).toBe(3);
  });

  it('refuses the 4th /time privately, with the reason and /undo, and records nothing', async () => {
    for (const t of ['1:10.000', '1:09.000', '1:08.000']) expect(recorded(await time(t))).toBe(true);
    const fourth = await time('1:05.000');
    expect(refused(fourth)).toBe(true);
    expect(String(fourth.content)).toContain('/undo');
    expect(fourth.allowedMentions).toEqual({ parse: [] });
    expect(counted()).toHaveLength(3);
  });

  it('/undo frees a slot, then /time is accepted again', async () => {
    for (const t of ['1:10.000', '1:09.000', '1:08.000']) await time(t);
    expect((await command('undo')).content).toMatch(/Removed/);
    expect(recorded(await time('1:05.000'))).toBe(true);
    expect(refused(await time('1:04.000'))).toBe(true);
  });

  it('counts every source: 2 pasted shares and 1 /time use up the day', async () => {
    paste('1:12.000', 1);
    paste('1:11.000', 2);
    expect(recorded(await time('1:10.000'))).toBe(true);
    expect(refused(await time('1:09.000'))).toBe(true);
  });

  it('a pasted 3/3 share alone uses up the day (the game says so)', async () => {
    paste('1:08.000', 3);
    expect(refused(await time('1:07.000'))).toBe(true);
  });

  it("deleted runs don't count: a deleted share message frees its slot", async () => {
    paste('1:12.000', 1);
    const second = `m${n + 1}`;
    paste('1:11.000', 2);
    await time('1:10.000');
    expect(refused(await time('1:09.000'))).toBe(true);
    subs.onDelete(second);
    expect(recorded(await time('1:09.000'))).toBe(true);
  });

  it('other players and other guilds are independent', async () => {
    for (const t of ['1:10.000', '1:09.000', '1:08.000']) await time(t);
    expect(recorded(await time('1:10.000', { userId: 'u2' }))).toBe(true);
    expect(recorded(await time('1:10.000', { guildId: 'g2' }))).toBe(true);
  });

  it('a new stage day starts a new count', async () => {
    for (const t of ['1:10.000', '1:09.000', '1:08.000']) await time(t);
    clock.set('2026-11-17T00:00:00.000Z');
    expect(recorded(await time('1:10.000'))).toBe(true);
  });

  it('shares are never refused (the game enforces its own limit there)', async () => {
    for (const t of ['1:10.000', '1:09.000', '1:08.000']) await time(t);
    expect(paste('1:07.000', 3)?.recorded).not.toBeNull();
    expect(counted()).toHaveLength(4);
  });
});
