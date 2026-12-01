import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { MessageFlags, type APIEmbed, type InteractionReplyOptions } from 'discord.js';
import { FakeClock } from '../../src/core/clock.js';
import { commands } from '../../src/bot/commands/index.js';
import { ordinal } from '../../src/bot/commands/me.js';
import type { CommandInteraction } from '../../src/bot/commands/types.js';
import { dispatchCommand } from '../../src/bot/dispatch.js';
import type { StageDay } from '../../src/core/types.js';
import { openDb } from '../../src/db/db.js';
import { runStore } from '../../src/db/runs.js';
import { ensureGuild, ensureUser } from '../../src/db/settings.js';

let clock: FakeClock;
let db: DatabaseSync;

function insertRun(guildId: string, userId: string, day: string, timeMs: number, deletedAt: number | null = null) {
  db.prepare('INSERT OR IGNORE INTO guilds (guild_id, created_at) VALUES (?, 0)').run(guildId);
  db.prepare('INSERT OR IGNORE INTO users (user_id, created_at) VALUES (?, 0)').run(userId);
  db.prepare(
    `INSERT INTO runs (guild_id, user_id, stage_day, time_ms, source, submitted_at, deleted_at)
     VALUES (?, ?, ?, ?, 'command', ?, ?)`,
  ).run(guildId, userId, day, timeMs, Date.parse(`${day}T12:00:00Z`), deletedAt);
}

async function me(userId = '111', guildId: string | null = 'g1') {
  const replies: InteractionReplyOptions[] = [];
  const interaction: CommandInteraction = {
    commandName: 'me',
    createdTimestamp: clock.now(),
    guildId,
    user: { id: userId },
    options: { getString: () => null },
    reply: async (o) => {
      replies.push(o);
    },
  };
  expect(await dispatchCommand(interaction, { clock, db, wsPingMs: 0 })).toBe(true);
  expect(replies).toHaveLength(1);
  return replies[0]!;
}

function field(embed: APIEmbed, name: string): string {
  const f = embed.fields?.find((x) => x.name === name);
  if (!f) throw new Error(`no field ${name}`);
  return f.value;
}

beforeEach(() => {
  clock = new FakeClock('2026-11-13T18:00:00Z');
  db = openDb(':memory:', clock);
});

describe('/me', () => {
  it('is public, pings nobody and says unofficial', async () => {
    const reply = await me();
    expect(reply.flags).toBeUndefined();
    expect((reply.embeds![0] as APIEmbed).title).toBe('🏁 Rally card');
    expect(reply.allowedMentions).toEqual({ parse: [] });
    expect((reply.embeds![0] as APIEmbed).footer!.text).toMatch(/unofficial/);
  });

  it('shows a new player an empty card', async () => {
    const embed = (await me()).embeds![0] as APIEmbed;
    expect(field(embed, 'Today')).toMatch(/Not raced yet/);
    expect(field(embed, 'Yesterday (final)')).toBe("Didn't race");
    expect(field(embed, 'This week')).toBe('No races yet');
    expect(field(embed, 'Streak')).toBe('No current streak\nLongest: 0 days');
    expect(field(embed, 'Medals (finished days)')).toBe('🥇 0 · 🥈 0 · 🥉 0');
  });

  it('shows times, places, points, streak and medals', async () => {
    // 11-11: 111 1st of 2. 11-12: 111 2nd of 2. 11-13 (today): 111 1st of 1.
    insertRun('g1', '111', '2026-11-11', 60_000);
    insertRun('g1', '222', '2026-11-11', 61_000);
    insertRun('g1', '111', '2026-11-12', 62_000);
    insertRun('g1', '222', '2026-11-12', 61_500);
    insertRun('g1', '111', '2026-11-13', 95_045);
    insertRun('g1', '111', '2026-11-13', 93_000);
    insertRun('g2', '111', '2026-11-10', 10_000); // other server: no effect
    const embed = (await me()).embeds![0] as APIEmbed;
    expect(embed.description).toContain('<@111>');
    expect(field(embed, 'Today')).toBe('**1:33.000** · 1st of 1');
    expect(field(embed, 'Yesterday (final)')).toBe('**1:02.000** · 2nd of 2');
    // 2 + 1 + 1 = 4 points, 222 has 1 + 2 = 3
    expect(field(embed, 'This week')).toBe('**4 pts** · 1st of 2 · 3 days');
    expect(field(embed, 'Streak')).toBe('🔥 **3 days**\nLongest: 3 days');
    // Today isn't finished, so its win is not a medal yet.
    expect(field(embed, 'Medals (finished days)')).toBe('🥇 1 · 🥈 1 · 🥉 0');
  });

  it('keeps the streak alive until 00:00 UTC, then breaks it', async () => {
    insertRun('g1', '111', '2026-12-30', 60_000);
    insertRun('g1', '111', '2026-12-31', 60_000);

    clock.set('2027-01-01T23:59:59.999Z'); // raced up to yesterday, today not yet
    let embed = (await me()).embeds![0] as APIEmbed;
    expect(field(embed, 'Streak')).toBe('🔥 **2 days** · race today to keep it going\nLongest: 2 days');

    clock.set('2027-01-02T00:00:00.000Z'); // 2027-01-01 was missed
    embed = (await me()).embeds![0] as APIEmbed;
    expect(field(embed, 'Streak')).toBe('No current streak\nLongest: 2 days');
  });

  it("awards yesterday's medal right after midnight UTC", async () => {
    insertRun('g1', '111', '2026-11-13', 60_000);
    clock.set('2026-11-13T23:59:59.999Z');
    expect(field((await me()).embeds![0] as APIEmbed, 'Medals (finished days)')).toBe('🥇 0 · 🥈 0 · 🥉 0');
    clock.set('2026-11-14T00:00:00.000Z');
    const embed = (await me()).embeds![0] as APIEmbed;
    expect(field(embed, 'Medals (finished days)')).toBe('🥇 1 · 🥈 0 · 🥉 0');
    expect(field(embed, 'Yesterday (final)')).toBe('**1:00.000** · 1st of 1');
  });

  it('ignores deleted runs', async () => {
    insertRun('g1', '111', '2026-11-13', 60_000, 5);
    const embed = (await me()).embeds![0] as APIEmbed;
    expect(field(embed, 'Today')).toMatch(/Not raced yet/);
    expect(field(embed, 'Streak')).toMatch(/^No current streak/);
  });

  it('refuses outside a server', async () => {
    const reply = await me('111', null);
    expect(reply.embeds).toBeUndefined();
    expect(reply.content).toMatch(/server/);
    expect(reply.flags).toBe(MessageFlags.Ephemeral);
  });

  it('has a valid definition', () => {
    const def = commands.find((c) => c.definition.name === 'me')!.definition;
    expect(def.description.length).toBeLessThanOrEqual(100);
    expect(def.description).toMatch(/unofficial/);
  });
});

describe('/me share details', () => {
  let n = 0;
  function insertShare(userId: string, day: string, timeMs: number, attempt: number) {
    ensureGuild(db, 'g1', 0);
    ensureUser(db, userId, 0);
    runStore(db).insert([
      {
        guildId: 'g1',
        userId,
        day: day as StageDay,
        timeMs,
        source: 'share',
        stageNumber: 44,
        messageId: `m${++n}`,
        channelId: 'c1',
        submittedAt: Date.parse(`${day}T12:00:00Z`) + n,
        details: {
          attempt,
          attemptsMax: 3,
          splits: ['G', 'G', 'G', 'G', 'G'],
          surface: 'Snow',
          location: 'Sweden',
          conditions: 'Sunset',
          turns: 17,
          distanceKm: 2.1,
          gameRank: 12,
          newPb: false,
        },
      },
    ]);
  }
  const card = async () => (await me()).embeds![0] as APIEmbed;

  it("shows the counting run's attempt next to today's and yesterday's time", async () => {
    insertShare('111', '2026-11-13', 95_000, 1);
    insertShare('111', '2026-11-13', 90_000, 2); // counts
    insertShare('111', '2026-11-12', 80_000, 1);
    const embed = await card();
    expect(field(embed, 'Today')).toBe('**1:30.000** (2/3) · 1st of 1');
    expect(field(embed, 'Yesterday (final)')).toBe('**1:20.000** (1/3 🎯) · 1st of 1');
  });

  it('shows no attempt when a /time counts', async () => {
    insertShare('111', '2026-11-13', 95_000, 1);
    insertRun('g1', '111', '2026-11-13', 90_000);
    expect(field(await card(), 'Today')).toBe('**1:30.000** · 1st of 1');
  });

  it('counts 🎯 first-try finishes on finished days only', async () => {
    insertShare('111', '2026-11-10', 80_000, 1); // 🎯
    insertShare('111', '2026-11-11', 80_000, 1); // 🎯
    insertShare('111', '2026-11-12', 85_000, 1);
    insertShare('111', '2026-11-12', 80_000, 3); // the 3/3 counts: no 🎯
    insertShare('111', '2026-11-13', 80_000, 1); // today: not finished
    expect(field(await card(), '🎯 First-try finishes')).toBe('2 days');
  });

  it('shows 0 days for a new player, and keeps fields within Discord limits', async () => {
    const embed = await card();
    expect(field(embed, '🎯 First-try finishes')).toBe('0 days');
    expect(embed.fields!.length).toBeLessThanOrEqual(25);
    for (const f of embed.fields!) expect(f.value.length).toBeLessThanOrEqual(1024);
  });
});

describe('ordinal', () => {
  it.each([
    [1, '1st'],
    [2, '2nd'],
    [3, '3rd'],
    [4, '4th'],
    [11, '11th'],
    [12, '12th'],
    [13, '13th'],
    [21, '21st'],
    [22, '22nd'],
    [101, '101st'],
    [111, '111th'],
  ])('%i -> %s', (n, text) => expect(ordinal(n)).toBe(text));
});
