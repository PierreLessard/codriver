import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PermissionFlagsBits, type InteractionReplyOptions } from 'discord.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { commandsByName } from '../../src/bot/commands/index.js';
import { describeRecorded, LEAD_LINE } from '../../src/bot/commands/time.js';
import type { CommandInteraction } from '../../src/bot/commands/types.js';
import { dispatchCommand } from '../../src/bot/dispatch.js';
import {
  handleMessageCreate,
  handleMessageUpdate,
  LEAD_EMOJI,
  RECORDED_EMOJI,
  submissionsFor,
  type ChatMessage,
} from '../../src/bot/submissions.js';
import { FakeClock } from '../../src/core/clock.js';
import type { Submissions } from '../../src/core/submit.js';
import { openDb } from '../../src/db/db.js';
import { getGuildSettings, saveGuildSettings } from '../../src/db/settings.js';

const S44 = readFileSync(join(import.meta.dirname, '../fixtures/share/44-attempt1-with-chat.txt'), 'utf8');
const share = (time: string) => S44.replace('1:27.964', time);

let clock: FakeClock;
let db: DatabaseSync;
let subs: Submissions;
const quiet = () => {};

beforeEach(() => {
  clock = new FakeClock('2026-11-14T15:00:00Z');
  db = openDb(':memory:', clock);
  saveGuildSettings(db, 'g1', { channelId: 'rally', calloutsEnabled: true }, 0);
  subs = submissionsFor(db, clock);
});

/** A fake discord.js Message that tracks the bot's own reactions, as in submissions.test.ts. */
function fakeMessage(id: string, userId: string, content: string) {
  const mine = new Set<string>();
  const reacted: string[] = [];
  const message: ChatMessage = {
    id,
    guildId: 'g1',
    channelId: 'rally',
    createdTimestamp: clock.now(),
    content,
    author: { id: userId, bot: false },
    webhookId: null,
    react: async (emoji) => {
      reacted.push(emoji);
      mine.add(emoji);
    },
    reactions: {
      resolve: (emoji) => (mine.has(emoji) ? { me: true, users: { remove: async () => void mine.delete(emoji) } } : null),
    },
  };
  return { message, mine, reacted };
}

describe('🥇 on share messages', () => {
  it('reacts 🥇 (with ✅) on a share that takes the lead, and not on one that does not', async () => {
    const first = fakeMessage('m1', 'a', share('1:30.000'));
    await handleMessageCreate(first.message, subs, quiet);
    expect(first.reacted).toEqual([RECORDED_EMOJI, LEAD_EMOJI]);

    const slower = fakeMessage('m2', 'b', share('1:35.000'));
    await handleMessageCreate(slower.message, subs, quiet);
    expect(slower.reacted).toEqual([RECORDED_EMOJI]);

    const overtake = fakeMessage('m3', 'b', share('1:29.000'));
    await handleMessageCreate(overtake.message, subs, quiet);
    expect(overtake.reacted).toEqual([RECORDED_EMOJI, LEAD_EMOJI]);
  });

  it('no 🥇 at all when callouts are off (the default)', async () => {
    saveGuildSettings(db, 'g1', { calloutsEnabled: false }, 0);
    const f = fakeMessage('m1', 'a', share('1:30.000'));
    await handleMessageCreate(f.message, subs, quiet);
    expect(f.reacted).toEqual([RECORDED_EMOJI]);
  });

  it('edits: 🥇 is re-judged when the runs change, and removed when the share is edited out', async () => {
    const lead = fakeMessage('m1', 'a', share('1:30.000'));
    await handleMessageCreate(lead.message, subs, quiet);
    const other = fakeMessage('m2', 'b', share('1:40.000'));
    await handleMessageCreate(other.message, subs, quiet);
    expect([...other.mine]).toEqual([RECORDED_EMOJI]);

    other.message.content = share('1:20.000'); // b's edit now leads
    await handleMessageUpdate(other.message, subs, quiet);
    expect(other.mine.has(LEAD_EMOJI)).toBe(true);

    other.message.content = 'oops, wrong paste';
    await handleMessageUpdate(other.message, subs, quiet);
    expect([...other.mine]).toEqual([]);
  });

  it('an unchanged edit (e.g. a link unfurl) leaves 🥇 alone', async () => {
    const f = fakeMessage('m1', 'a', share('1:30.000'));
    await handleMessageCreate(f.message, subs, quiet);
    await handleMessageUpdate(f.message, subs, quiet);
    expect(f.mine.has(LEAD_EMOJI)).toBe(true);
  });
});

describe('🥇 in the /time reply', () => {
  it('/time adds the lead line only when the run took the lead', () => {
    const lead = subs.fromCommand('g1', 'a', '1:30.000');
    const slower = subs.fromCommand('g1', 'b', '1:35.000');
    expect(lead.ok && describeRecorded('a', lead.recorded)).toBe(
      `✅ <@a> recorded **1:30.000** for 2026-11-14. That's their first time today.\n${LEAD_LINE}`,
    );
    expect(slower.ok && describeRecorded('b', slower.recorded)).not.toContain('🥇');
  });

});

describe('/setup callouts', () => {
  async function setup(callouts: boolean | null) {
    const replies: InteractionReplyOptions[] = [];
    const interaction: CommandInteraction = {
      commandName: 'setup',
      createdTimestamp: clock.now(),
      guildId: 'g2',
      user: { id: 'admin' },
      memberPermissions: { has: (p: bigint) => p === PermissionFlagsBits.ManageGuild },
      options: {
        getString: () => null,
        getInteger: () => null,
        getBoolean: (name) => (name === 'callouts' ? callouts : null),
        getChannel: (name) => (name === 'channel' ? { id: 'c2' } : null),
      },
      reply: async (o) => void replies.push(o),
    };
    expect(await dispatchCommand(interaction, { clock, db, wsPingMs: 0 })).toBe(true);
    return String(replies[0]!.content);
  }

  it('is off by default, turns on with callouts:True, and is kept when not given', async () => {
    expect(await setup(null)).toContain('🥇 Lead callouts are off (`/setup callouts:True` to turn them on).');
    expect(getGuildSettings(db, 'g2')?.calloutsEnabled).toBe(false);
    expect(await setup(true)).toContain('🥇 Lead callouts are **on**');
    expect(getGuildSettings(db, 'g2')?.calloutsEnabled).toBe(true);
    await setup(null);
    expect(getGuildSettings(db, 'g2')?.calloutsEnabled).toBe(true);
    await setup(false);
    expect(getGuildSettings(db, 'g2')?.calloutsEnabled).toBe(false);
  });

  it('is an optional boolean option with a short description', () => {
    const opt = (commandsByName.get('setup')!.definition.options as { name: string; type: number; required?: boolean; description: string }[]).find(
      (o) => o.name === 'callouts',
    )!;
    expect(opt).toMatchObject({ type: 5 });
    expect(opt.required).toBeFalsy();
    expect(opt.description.length).toBeLessThanOrEqual(100);
  });
});
