import type { DatabaseSync } from 'node:sqlite';
import { InteractionContextType, MessageFlags, type APIEmbed, type InteractionReplyOptions } from 'discord.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { commandsByName } from '../../src/bot/commands/index.js';
import type { CommandInteraction } from '../../src/bot/commands/types.js';
import { gapText } from '../../src/bot/commands/vs.js';
import { dispatchCommand } from '../../src/bot/dispatch.js';
import { FakeClock } from '../../src/core/clock.js';
import type { StageDay } from '../../src/core/types.js';
import { openDb } from '../../src/db/db.js';
import { runStore } from '../../src/db/runs.js';
import { ensureGuild, ensureUser } from '../../src/db/settings.js';

let clock: FakeClock;
let db: DatabaseSync;
let n = 0;

beforeEach(() => {
  clock = new FakeClock('2026-11-14T18:00:00Z');
  db = openDb(':memory:', clock);
});

function insert(userId: string, day: string, timeMs: number, over: { messageId?: string | null; source?: 'share' | 'command' } = {}) {
  ensureGuild(db, 'g1', 0);
  ensureUser(db, userId, 0);
  runStore(db).insert([
    {
      guildId: 'g1',
      userId,
      day: day as StageDay,
      timeMs,
      source: over.source ?? 'command',
      stageNumber: null,
      messageId: over.messageId ?? null,
      channelId: null,
      submittedAt: ++n,
    },
  ]);
}

async function vs(other: { id: string; bot?: boolean } | null, opts: { me?: string; guildId?: string | null } = {}) {
  const replies: InteractionReplyOptions[] = [];
  const interaction: CommandInteraction = {
    commandName: 'vs',
    createdTimestamp: clock.now(),
    guildId: opts.guildId === undefined ? 'g1' : opts.guildId,
    user: { id: opts.me ?? 'me' },
    options: { getString: () => null, getUser: (name) => (name === 'user' && other ? { id: other.id, bot: other.bot ?? false } : null) },
    reply: async (o) => void replies.push(o),
  };
  expect(await dispatchCommand(interaction, { clock, db, wsPingMs: 0 })).toBe(true);
  expect(replies).toHaveLength(1);
  expect(replies[0]!.allowedMentions).toEqual({ parse: [] }); // never pings
  return replies[0]!;
}

describe('/vs', () => {
  it('posts a public head-to-head over the days both raced', async () => {
    insert('me', '2026-11-10', 80_000);
    insert('them', '2026-11-10', 82_345); // win by 2.345
    insert('me', '2026-11-11', 90_000);
    insert('them', '2026-11-11', 90_000); // tie
    insert('me', '2026-11-12', 95_000);
    insert('them', '2026-11-12', 91_790); // loss by 3.210
    insert('me', '2026-11-13', 70_000);
    insert('them', '2026-11-13', 70_512); // win by 0.512
    insert('me', '2026-11-14', 60_000); // they haven't raced today
    const reply = await vs({ id: 'them' });
    expect(reply.flags).toBeUndefined(); // public
    const embed = reply.embeds![0] as APIEmbed;
    expect(embed.title).toBe('🏁 Head to head');
    expect(embed.description!.split('\n')).toEqual([
      '<@me> vs <@them> · 4 stage days both raced',
      '**Wins:** <@me> 2 · <@them> 1 · 1 tie',
      '**Best day for <@me>:** ahead by 2.345 (2026-11-10)',
      '**Worst day for <@me>:** behind by 3.210 (2026-11-12)',
      '**Streak:** <@me> won the last one',
    ]);
    expect(embed.footer!.text).toMatch(/unofficial/);
  });

  it("shows the friend's streak and deleted runs drop out", async () => {
    insert('me', '2026-11-12', 80_000);
    insert('them', '2026-11-12', 70_000, { source: 'share' });
    insert('me', '2026-11-13', 80_000);
    insert('them', '2026-11-13', 79_000, { source: 'share', messageId: 'gone' });
    runStore(db).markMessageDeleted('gone', 1); // their only run on 11-13 is deleted
    insert('me', '2026-11-14', 80_000);
    insert('them', '2026-11-14', 75_000);
    const embed = (await vs({ id: 'them' })).embeds![0] as APIEmbed;
    expect(embed.description).toContain('2 stage days both raced');
    expect(embed.description).toContain('**Streak:** <@them> won the last 2 days');
  });

  it('says so, privately, when there is no common day', async () => {
    insert('me', '2026-11-13', 80_000);
    insert('them', '2026-11-14', 80_000);
    const reply = await vs({ id: 'them' });
    expect(reply.flags).toBe(MessageFlags.Ephemeral);
    expect(reply.content).toBe("You and <@them> haven't raced the same stage day here yet. Race today's and try again!");
  });

  it('refuses yourself, bots and DMs, privately', async () => {
    const self = await vs({ id: 'me' });
    expect([self.flags, self.content]).toEqual([MessageFlags.Ephemeral, "That's you. Pick someone else: `/vs user:@friend`."]);
    const bot = await vs({ id: 'b0t', bot: true });
    expect([bot.flags, bot.content]).toEqual([MessageFlags.Ephemeral, "Bots don't race. Pick a person: `/vs user:@friend`."]);
    const dm = await vs({ id: 'them' }, { guildId: null });
    expect([dm.flags, dm.content]).toEqual([MessageFlags.Ephemeral, 'Head to head is per server: use this in a server.']);
  });

  it('only compares runs in this server', async () => {
    insert('me', '2026-11-13', 80_000);
    ensureGuild(db, 'g2', 0);
    ensureUser(db, 'them', 0);
    runStore(db).insert([
      { guildId: 'g2', userId: 'them', day: '2026-11-13' as StageDay, timeMs: 70_000, source: 'command', stageNumber: null, messageId: null, channelId: null, submittedAt: 1 },
    ]);
    expect((await vs({ id: 'them' })).flags).toBe(MessageFlags.Ephemeral);
  });

  it('is a guild-only command with a required user option and says unofficial', () => {
    const def = commandsByName.get('vs')!.definition;
    expect(def.contexts).toEqual([InteractionContextType.Guild]);
    expect(def.options).toEqual([expect.objectContaining({ name: 'user', type: 6, required: true })]);
    expect(def.description).toMatch(/unofficial/);
    expect(def.description.length).toBeLessThanOrEqual(100);
  });
});

describe('gapText', () => {
  it.each([
    [-2_345, 'ahead by 2.345 (2026-11-10)'],
    [512, 'behind by 0.512 (2026-11-10)'],
    [0, 'level (2026-11-10)'],
    [-61_000, 'ahead by 1:01.000 (2026-11-10)'],
  ])('%i ms', (gapMs, text) => {
    expect(gapText({ day: '2026-11-10' as StageDay, myMs: 0, theirMs: 0, gapMs, result: 'win' })).toBe(text);
  });
});
