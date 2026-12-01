import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { InteractionReplyOptions } from 'discord.js';
import { MessageFlags } from 'discord.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { commands } from '../../src/bot/commands/index.js';
import type { CommandInteraction } from '../../src/bot/commands/types.js';
import { dispatchCommand } from '../../src/bot/dispatch.js';
import {
  handleMessageCreate,
  handleMessageDelete,
  handleMessageUpdate,
  RECORDED_EMOJI,
  STALE_EMOJI,
  UNREADABLE_EMOJI,
  submissionsFor,
  type ChatMessage,
} from '../../src/bot/submissions.js';
import { runDetailsSuffix, stageSummary } from '../../src/core/details.js';
import { periodWindow } from '../../src/core/standings.js';
import { FakeClock, toStageDay } from '../../src/core/clock.js';
import type { Submissions } from '../../src/core/submit.js';
import { openDb } from '../../src/db/db.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { saveGuildSettings } from '../../src/db/settings.js';

const share = (file: string) => readFileSync(join(import.meta.dirname, '../fixtures/share', file), 'utf8');
const S43 = share('43-attempt3-no-pb.txt'); // 1:29.674
const S43B = share('43-pb-rank.txt'); // 1:35.045

let clock: FakeClock;
let db: DatabaseSync;
let subs: Submissions;
let logs: string[];
const log = (m: string) => void logs.push(m);

beforeEach(() => {
  clock = new FakeClock('2026-11-13T18:00:00Z');
  db = openDb(':memory:', clock);
  saveGuildSettings(db, 'g1', { channelId: 'rally' }, 0);
  subs = submissionsFor(db, clock);
  logs = [];
});

const periodWindowToday = () => ({ from: toStageDay('2026-11-13'), to: toStageDay('2026-11-13') });
const today = () => runsInWindow(db, 'g1', periodWindowToday());

/**
 * A fake discord.js Message. `reacted` / `unreacted` log the API calls; `mine` is the bot's current
 * reactions, which `reactions.resolve(...).me` reports like discord.js does.
 */
function fakeMessage(content: string, over: Partial<ChatMessage> = {}) {
  const reacted: string[] = [];
  const unreacted: string[] = [];
  const mine = new Set<string>();
  let failReact = false;
  const message: ChatMessage = {
    id: 'm1',
    guildId: 'g1',
    channelId: 'rally',
    createdTimestamp: clock.now(),
    content,
    author: { id: 'u1', bot: false },
    webhookId: null,
    react: async (emoji) => {
      if (failReact) throw new Error('Missing Permissions');
      reacted.push(emoji);
      mine.add(emoji);
    },
    reactions: {
      resolve: (emoji) =>
        mine.has(emoji)
          ? {
              me: true,
              users: {
                remove: async () => {
                  unreacted.push(emoji);
                  mine.delete(emoji);
                },
              },
            }
          : null,
    },
    ...over,
  };
  return { message, reacted, unreacted, mine, failReactions: () => (failReact = true) };
}

describe('share listener', () => {
  it('records a share in the configured channel and reacts ✅', async () => {
    const { message, reacted } = fakeMessage(`gg\n${S43}`);
    expect(await handleMessageCreate(message, subs, log)).toBe(true);
    expect(reacted).toEqual([RECORDED_EMOJI]);
    expect(today().map((r) => [r.userId, r.timeMs, r.messageId])).toEqual([['u1', 89_674, 'm1']]);
  });

  it('stores the share details with the run (and an edit replaces them); /time has none', async () => {
    const f = fakeMessage(S43); // attempt 3/3, no rank
    await handleMessageCreate(f.message, subs, log);
    expect(today()[0]!.details).toMatchObject({ attempt: 3, attemptsMax: 3, location: 'Germany', gameRank: null });

    f.message.content = S43B; // rank #153
    await handleMessageUpdate(f.message, subs, log);
    expect(today().map((r) => r.details?.gameRank)).toEqual([153]);

    subs.fromCommand('g1', 'u2', '1:20.000');
    expect(today().find((r) => r.source === 'command')).not.toHaveProperty('details');
  });

  it.each([
    ['another channel', { channelId: 'general' }],
    ['a DM', { guildId: null }],
    ['a bot', { author: { id: 'b', bot: true } }],
    ['a webhook', { webhookId: 'w1' }],
  ] as [string, Partial<ChatMessage>][])('ignores share text from %s', async (_name, over) => {
    const { message, reacted } = fakeMessage(S43, over);
    expect(await handleMessageCreate(message, subs, log)).toBe(false);
    expect(reacted).toEqual([]);
    expect(today()).toEqual([]);
  });

  it.each([
    ['another channel', { channelId: 'general' }],
    ['a DM', { guildId: null }],
    ['a bot', { author: { id: 'b', bot: true } }],
    ['a webhook', { webhookId: 'w1' }],
    ['a guild without /setup', { guildId: 'g-new' }],
  ] as [string, Partial<ChatMessage>][])('ignores an edit that adds share text, from %s', async (_name, over) => {
    const { message, reacted, unreacted } = fakeMessage('hello', over);
    await handleMessageCreate(message, subs, log);
    message.content = S43;
    await handleMessageUpdate(message, subs, log);
    expect(reacted).toEqual([]);
    expect(unreacted).toEqual([]);
    expect(runsInWindow(db, message.guildId ?? 'g1', periodWindowToday())).toEqual([]);
  });

  it('ignores a guild without /setup', async () => {
    const { message } = fakeMessage(S43, { guildId: 'g-new' });
    expect(await handleMessageCreate(message, subs, log)).toBe(false);
  });

  it('ignores chat and a quoted share, without reacting', async () => {
    const quoted = S43.split('\n').map((l) => (l ? `> ${l}` : l)).join('\n');
    for (const text of ['RALLY52 was hard today', quoted]) {
      const { message, reacted } = fakeMessage(text);
      expect(await handleMessageCreate(message, subs, log)).toBe(false);
      expect(reacted).toEqual([]);
    }
    expect(today()).toEqual([]);
  });

  it('reacts ❓ with one value-free line to a share header that no longer parses', async () => {
    const drifted = S43.replace('1:29.674', '1m29s');
    const { message, reacted } = fakeMessage(drifted);
    expect(await handleMessageCreate(message, subs, log)).toBe(false);
    expect(reacted).toEqual([UNREADABLE_EMOJI]);
    expect(today()).toEqual([]);
    expect(logs).toEqual([
      'Message m1: unrecognised share (4 lines, header yes, time no): ' +
        "rally52's share format may have changed",
    ]);
  });

  it('stays silent on a broken share outside the configured channel', async () => {
    const drifted = S43.replace('1:29.674', '1m29s');
    const { message, reacted } = fakeMessage(drifted, { channelId: 'elsewhere' });
    expect(await handleMessageCreate(message, subs, log)).toBe(false);
    expect(reacted).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('keeps the time when the ✅ reaction fails, and logs it', async () => {
    const { message, failReactions } = fakeMessage(S43);
    failReactions();
    expect(await handleMessageCreate(message, subs, log)).toBe(true);
    expect(today()).toHaveLength(1);
    expect(logs).toEqual(['Could not add ✅ on message m1:']);
  });

  it('records a share with only a name and part of the stage line', async () => {
    const text = readFileSync(join(import.meta.dirname, '../fixtures/share/55-name-watch-link.txt'), 'utf8');
    const { message, reacted } = fakeMessage(text);
    expect(await handleMessageCreate(message, subs, log)).toBe(true);
    expect(reacted).toEqual([RECORDED_EMOJI]);
    const run = runsInWindow(db, 'g1', periodWindow('all', toStageDay('2026-11-13')))[0]!;
    expect(run).toMatchObject({ timeMs: 63_319, stageNumber: 55 });
    expect(run.details).toMatchObject({ surface: 'Gravel', location: 'Finland', conditions: 'Sunny', distanceKm: 1.9, turns: null, attempt: null, splits: [] });
    expect(stageSummary([run], run.day)?.text).toBe('Stage #55 · Gravel · Finland · Sunny · 1.9 km');
    expect(runDetailsSuffix(run.details)).toBe('');
  });

  it('records every run in a message with several shares', async () => {
    const { message, reacted } = fakeMessage(`${S43B}\n${S43}`);
    await handleMessageCreate(message, subs, log);
    expect(reacted).toEqual([RECORDED_EMOJI]);
    expect(today().map((r) => r.timeMs)).toEqual([89_674, 95_045]);
  });
});

describe('edits and deletes', () => {
  it('re-reads an edited message, and removes ✅ when the share is edited out', async () => {
    const f = fakeMessage(S43B);
    await handleMessageCreate(f.message, subs, log);

    f.message.content = S43;
    await handleMessageUpdate(f.message, subs, log);
    expect(today().map((r) => r.timeMs)).toEqual([89_674]);

    f.message.content = 'never mind';
    await handleMessageUpdate(f.message, subs, log);
    expect(today()).toEqual([]);
    expect(f.unreacted).toEqual([RECORDED_EMOJI]);
  });

  it('reacts when an edit adds a share', async () => {
    const f = fakeMessage('one sec');
    await handleMessageCreate(f.message, subs, log);
    f.message.content = S43;
    await handleMessageUpdate(f.message, subs, log);
    expect(f.reacted).toEqual([RECORDED_EMOJI]);
    expect(today()).toHaveLength(1);
  });

  it('does not touch yesterday’s run when its message is edited after midnight', async () => {
    clock.set('2026-11-13T23:59:00Z');
    const f = fakeMessage(S43);
    await handleMessageCreate(f.message, subs, log);
    clock.set('2026-11-14T00:00:30Z');
    f.message.content = 'edited';
    await handleMessageUpdate(f.message, subs, log);
    expect(today().map((r) => r.timeMs)).toEqual([89_674]);
    expect(f.unreacted).toEqual([]);
  });

  it('a deleted message’s runs stop counting', async () => {
    await handleMessageCreate(fakeMessage(S43).message, subs, log);
    expect(handleMessageDelete('m1', subs)).toBe(1);
    expect(today()).toEqual([]);
  });
});

describe('stale shares', () => {
  const S44 = share('44-attempt1-with-chat.txt'); // stage 44
  const day14 = () => runsInWindow(db, 'g1', { from: toStageDay('2026-11-14'), to: toStageDay('2026-11-14') });

  // Stage 43 was recorded on 2026-11-13.
  beforeEach(async () => {
    const y = fakeMessage(S43B, { id: 'y', author: { id: 'u2', bot: false } });
    await handleMessageCreate(y.message, subs, log);
    clock.set('2026-11-14T00:00:10Z');
  });

  it("reacts ⏪ (and nothing else) to yesterday's stage pasted after midnight, recording nothing", async () => {
    const f = fakeMessage(S43);
    expect(await handleMessageCreate(f.message, subs, log)).toBe(false);
    expect(f.reacted).toEqual([STALE_EMOJI]);
    expect(day14()).toEqual([]);
  });

  it('reacts ✅ and ⏪ to a message mixing today and yesterday', async () => {
    const f = fakeMessage(`${S43}\n${S44}`);
    expect(await handleMessageCreate(f.message, subs, log)).toBe(true);
    expect(f.reacted).toEqual([RECORDED_EMOJI, STALE_EMOJI]);
    expect(day14().map((r) => r.stageNumber)).toEqual([44]);
  });

  it('swaps ⏪ for ✅ when an edit fixes the paste, and back when an edit makes it stale', async () => {
    const f = fakeMessage(S43);
    await handleMessageCreate(f.message, subs, log);

    f.message.content = S44;
    await handleMessageUpdate(f.message, subs, log);
    expect([...f.mine]).toEqual([RECORDED_EMOJI]);
    expect(day14()).toHaveLength(1);

    f.message.content = S43;
    await handleMessageUpdate(f.message, subs, log);
    expect([...f.mine]).toEqual([STALE_EMOJI]);
    expect(day14()).toEqual([]);
  });

  it('makes no API calls on an update that changes nothing (e.g. a link unfurl)', async () => {
    const f = fakeMessage(S43);
    await handleMessageCreate(f.message, subs, log);
    await handleMessageUpdate(f.message, subs, log);
    expect(f.reacted).toEqual([STALE_EMOJI]);
    expect(f.unreacted).toEqual([]);
  });

  it('a message posted at 23:59:59.999 and handled after midnight counts for its own day', async () => {
    clock.set('2026-11-13T23:59:59.999Z');
    const f = fakeMessage(S43);
    clock.set('2026-11-14T00:00:02Z');
    expect(await handleMessageCreate(f.message, subs, log)).toBe(true);
    expect(today().map((r) => r.userId)).toEqual(['u1', 'u2']);
  });
});

describe('/time', () => {
  async function time(input: string | null, guildId: string | null = 'g1', userId = 'u1') {
    const replies: InteractionReplyOptions[] = [];
    const interaction: CommandInteraction = {
      commandName: 'time',
      createdTimestamp: clock.now(),
      guildId,
      user: { id: userId },
      options: { getString: (name) => (name === 'time' ? input : null) },
      reply: async (o) => {
        replies.push(o);
      },
    };
    expect(await dispatchCommand(interaction, { clock, db, wsPingMs: 0 })).toBe(true);
    expect(replies).toHaveLength(1);
    const reply = replies[0]!;
    expect(reply.allowedMentions).toEqual({ parse: [] });
    lastFlags = reply.flags;
    return String(reply.content);
  }
  /** Flags of the last /time reply: undefined (public) or MessageFlags.Ephemeral. */
  let lastFlags: InteractionReplyOptions['flags'];

  it('is registered as a guild-only command with a required time option', () => {
    const def = commands.find((c) => c.definition.name === 'time')!.definition;
    expect(def.contexts).toEqual([0]);
    expect(def.options?.[0]).toMatchObject({ name: 'time', required: true });
    expect(def.description).toContain('unofficial');
  });

  it('records the time and says publicly how it compares to their best today', async () => {
    expect(await time('1:30.000')).toBe("✅ <@u1> recorded **1:30.000** for 2026-11-13. That's their first time today.");
    expect(lastFlags).toBeUndefined();
    expect(await time('1:25.5')).toBe('✅ <@u1> recorded **1:25.500** for 2026-11-13. New best today (was 1:30.000).');
    expect(lastFlags).toBeUndefined();
    expect(await time('1:40.000')).toBe('✅ <@u1> recorded **1:40.000** for 2026-11-13. Their best today is still **1:25.500**.');
    expect(lastFlags).toBeUndefined();
    expect(today().map((r) => [r.source, r.timeMs])).toEqual([
      ['command', 85_500],
      ['command', 90_000],
      ['command', 100_000],
    ]);
  });

  it('works in a guild before /setup (creating its row)', async () => {
    expect(await time('1:30.000', 'g-new')).toContain('recorded **1:30.000**');
    expect(lastFlags).toBeUndefined();
  });

  it('rejects a bad time and a DM privately, without recording anything', async () => {
    expect(await time('fast')).toContain("doesn't look like a time");
    expect(lastFlags).toBe(MessageFlags.Ephemeral);
    expect(await time(null)).toContain("doesn't look like a time");
    expect(lastFlags).toBe(MessageFlags.Ephemeral);
    expect(await time('1:30.000', null)).toContain('use this in a server');
    expect(lastFlags).toBe(MessageFlags.Ephemeral);
    expect(today()).toEqual([]);
  });

  it('counts a /time at 00:00 UTC for the new day', async () => {
    clock.set('2026-11-14T00:00:00.000Z');
    expect(await time('1:30.000')).toContain('for 2026-11-14');
  });
});
