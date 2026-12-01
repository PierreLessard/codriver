import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import type { InteractionReplyOptions } from 'discord.js';
import { FakeClock, toStageDay } from '../../src/core/clock.js';
import { commands } from '../../src/bot/commands/index.js';
import { dayEmbed, MAX_LINES } from '../../src/bot/commands/leaderboard.js';
import { formatGapMs as formatGap } from '../../src/core/time.js';
import type { CommandInteraction } from '../../src/bot/commands/types.js';
import { dispatchCommand } from '../../src/bot/dispatch.js';
import { MAX_STAGE_LINE, stageSummary } from '../../src/core/details.js';
import type { RunDetails, StageDay } from '../../src/core/types.js';
import { openDb } from '../../src/db/db.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { runStore } from '../../src/db/runs.js';
import { ensureGuild, ensureUser, saveGuildSettings } from '../../src/db/settings.js';

const clock = new FakeClock('2026-11-13T18:00:00Z');
let db: DatabaseSync;

function insertRun(guildId: string, userId: string, day: string, timeMs: number, deletedAt: number | null = null) {
  db.prepare('INSERT OR IGNORE INTO guilds (guild_id, created_at) VALUES (?, 0)').run(guildId);
  db.prepare('INSERT OR IGNORE INTO users (user_id, created_at) VALUES (?, 0)').run(userId);
  db.prepare(
    `INSERT INTO runs (guild_id, user_id, stage_day, time_ms, source, submitted_at, deleted_at)
     VALUES (?, ?, ?, ?, 'command', ?, ?)`,
  ).run(guildId, userId, day, timeMs, Date.parse(`${day}T12:00:00Z`), deletedAt);
}

function fakeInteraction(period: string | null, guildId: string | null = 'g1') {
  const replies: InteractionReplyOptions[] = [];
  const interaction: CommandInteraction = {
    commandName: 'leaderboard',
    createdTimestamp: clock.now(),
    guildId,
    user: { id: '999' },
    options: { getString: (name) => (name === 'period' ? period : null) },
    reply: async (o) => {
      replies.push(o);
    },
  };
  return { interaction, replies };
}

async function run(period: string | null, guildId: string | null = 'g1') {
  const { interaction, replies } = fakeInteraction(period, guildId);
  expect(await dispatchCommand(interaction, { clock, db, wsPingMs: 0 })).toBe(true);
  expect(replies).toHaveLength(1);
  return replies[0]!;
}

beforeEach(() => {
  db = openDb(':memory:', clock);
  saveGuildSettings(db, 'g1', { channelId: 'c1' }, 0); // a set-up server; the setup hint has its own tests
});

describe('runsInWindow', () => {
  it('returns one guild, inside the window, without deleted runs', () => {
    insertRun('g1', 'a', '2026-11-06', 1_000);
    insertRun('g1', 'a', '2026-11-07', 2_000);
    insertRun('g1', 'b', '2026-11-13', 3_000, 99);
    insertRun('g2', 'c', '2026-11-13', 4_000);
    const runs = runsInWindow(db, 'g1', { from: toStageDay('2026-11-07'), to: toStageDay('2026-11-13') });
    expect(runs.map((r) => [r.userId, r.day, r.timeMs, r.deletedAt])).toEqual([['a', '2026-11-07', 2_000, null]]);
    expect(runsInWindow(db, 'g1', { from: null, to: toStageDay('2026-11-13') })).toHaveLength(2);
  });
});

describe('/leaderboard', () => {
  it("defaults to today's board, best per player, without pinging anyone", async () => {
    insertRun('g1', '111', '2026-11-13', 95_045);
    insertRun('g1', '111', '2026-11-13', 93_000);
    insertRun('g1', '222', '2026-11-13', 93_512);
    insertRun('g1', '333', '2026-11-12', 50_000); // yesterday
    insertRun('g2', '444', '2026-11-13', 40_000); // other server
    const reply = await run(null);
    expect(reply.allowedMentions).toEqual({ parse: [] });
    expect(reply.content).toBeUndefined();
    const embed = (reply.embeds as { title: string; description: string; footer: { text: string } }[])[0]!;
    expect(embed.title).toContain('2026-11-13');
    expect(embed.description).toBe('🥇 <@111> **1:33.000**\n🥈 <@222> **1:33.512** (+0.512)');
    expect(embed.footer.text).toMatch(/unofficial/);
  });

  it('shows points for the week', async () => {
    insertRun('g1', '111', '2026-11-12', 60_000);
    insertRun('g1', '222', '2026-11-12', 61_000);
    insertRun('g1', '222', '2026-11-13', 90_000);
    insertRun('g1', '333', '2026-11-13', 91_000);
    insertRun('g1', '111', '2026-11-06', 1_000); // outside the 7-day window
    const embed = (await run('week')).embeds![0] as { title: string; description: string };
    expect(embed.title).toBe('🏁 This week (2026-11-07 to 2026-11-13)');
    expect(embed.description).toBe('🥇 <@222> **3 pts** · 2 days · 1 win\n🥈 <@111> **2 pts** · 1 day · 1 win\n🥉 <@333> **1 pt** · 1 day');
  });

  it('explains the tie rule in the points footer', async () => {
    insertRun('g1', '111', '2026-11-13', 60_000);
    const embed = (await run('week')).embeds![0] as { footer: { text: string } };
    expect(embed.footer.text).toMatch(/1 pt for racing \+ 1 pt per driver you beat or tied/);
    expect(embed.footer.text).toMatch(/unofficial/);
  });

  it("shows yesterday's final standings", async () => {
    insertRun('g1', '111', '2026-11-12', 61_000);
    insertRun('g1', '222', '2026-11-12', 60_000);
    insertRun('g1', '333', '2026-11-13', 10_000); // today: not on yesterday's board
    const reply = await run('yesterday');
    expect(reply.allowedMentions).toEqual({ parse: [] });
    const embed = reply.embeds![0] as { title: string; description: string };
    expect(embed.title).toBe("🏁 Yesterday's final standings (2026-11-12)");
    expect(embed.description).toBe('🥇 <@222> **1:00.000**\n🥈 <@111> **1:01.000** (+1.000)');
  });

  it('says so when yesterday is empty, and points to yesterday when today is', async () => {
    expect(((await run('yesterday')).embeds![0] as { description: string }).description).toMatch(/No times were posted yesterday/);
    expect(((await run('day')).embeds![0] as { description: string }).description).toMatch(/period:yesterday/);
  });

  it('includes older days for all time', async () => {
    insertRun('g1', '111', '2026-01-01', 60_000);
    const embed = (await run('all')).embeds![0] as { description: string };
    expect(embed.description).toBe('🥇 <@111> **1 pt** · 1 day · 1 win');
  });

  it('says so when the board is empty', async () => {
    const embed = (await run('day')).embeds![0] as { description: string };
    expect(embed.description).toMatch(/No times yet today/);
  });

  it('refuses outside a server', async () => {
    const reply = await run(null, null);
    expect(reply.embeds).toBeUndefined();
    expect(reply.content).toMatch(/server/);
  });

  it('caps the list and counts the rest', () => {
    const many = Array.from({ length: MAX_LINES + 3 }, (_, i) => ({
      rank: i + 1,
      userId: String(i),
      bestMs: 60_000 + i,
      gapMs: i,
      day: toStageDay('2026-11-13'),
    }));
    const d = dayEmbed(toStageDay('2026-11-13'), many).description!;
    expect(d.split('\n')).toHaveLength(MAX_LINES + 1);
    expect(d).toMatch(/and 3 more$/);
  });

  it('formats gaps compactly', () => {
    expect(formatGap(512)).toBe('0.512');
    expect(formatGap(12_034)).toBe('12.034');
    expect(formatGap(61_000)).toBe('1:01.000');
  });

  it('has a valid definition with a period choice', () => {
    const def = commands.find((c) => c.definition.name === 'leaderboard')!.definition;
    expect(def.description).toMatch(/unofficial/);
    const opt = def.options![0] as { name: string; choices: { value: string }[] };
    expect(opt.name).toBe('period');
    expect(opt.choices.map((c) => c.value)).toEqual(['day', 'yesterday', 'week', 'all']);
  });
});

describe('/leaderboard share details', () => {
  const details = (over: Partial<RunDetails> = {}): RunDetails => ({
    attempt: 2,
    attemptsMax: 3,
    splits: ['G', 'G', 'G', 'G', 'G'],
    surface: 'Snow',
    location: 'Sweden',
    conditions: 'Sunset',
    turns: 17,
    distanceKm: 2.1,
    gameRank: null,
    newPb: false,
    ...over,
  });
  let n = 0;
  function insertShare(userId: string, day: string, timeMs: number, d: RunDetails, stage = 44) {
    ensureGuild(db, 'g1', 0);
    ensureUser(db, userId, 0);
    runStore(db).insert([
      {
        guildId: 'g1',
        userId,
        day: day as StageDay,
        timeMs,
        source: 'share',
        stageNumber: stage,
        messageId: `m${++n}`,
        channelId: 'c1',
        submittedAt: Date.parse(`${day}T12:00:00Z`) + n,
        details: d,
      },
    ]);
  }
  const description = async (period: string | null = null) => (await run(period)).embeds![0] as { description: string };

  it('adds the counting attempt (🎯 on a first try) and game rank; nothing for /time; stage line on top', async () => {
    insertShare('a', '2026-11-13', 95_000, details({ attempt: 1, gameRank: 200 }));
    insertShare('a', '2026-11-13', 90_000, details({ attempt: 2, gameRank: 153 })); // counts
    insertShare('b', '2026-11-13', 91_000, details({ attempt: 1 }));
    insertRun('g1', 'c', '2026-11-13', 92_000); // /time
    const lines = (await description()).description.split('\n');
    expect(lines).toEqual([
      'Stage #44 · Snow · Sweden · Sunset · 17 turns · 2.1 km',
      '',
      '🥇 <@a> **1:30.000** · 2/3 · 🏆 #153',
      '🥈 <@b> **1:31.000** (+1.000) · 1/3 🎯',
      '🥉 <@c> **1:32.000** (+2.000)',
    ]);
  });

  it("shows yesterday's stage on the yesterday board, and no stage line with only /time runs", async () => {
    insertShare('a', '2026-11-12', 80_000, details({ location: 'Germany' }), 43);
    insertRun('g1', 'b', '2026-11-13', 92_000);
    expect((await description('yesterday')).description).toMatch(/^Stage #43 · Snow · Germany · /);
    expect((await description()).description).toBe('🥇 <@b> **1:32.000**');
  });

  it('makes a hostile location inert: no masked link, mention or markdown in the embed', async () => {
    const hostile = '[Free nitro](https://evil.example) <@123> **x** # hi';
    insertShare('a', '2026-11-13', 90_000, details({ location: hostile, surface: '<#456>', conditions: '||spoiler||' }));
    const { description: d } = await description();
    const stage = d.split('\n')[0]!;
    expect(stage).toBe('Stage #44 · 456 · Free nitro (https evil.example) 123 x hi · spoiler · 17 turns · 2.1 km');
    for (const bad of ['[', ']', '](', '<@', '<#', 'https:', '**', '||']) expect(stage).not.toContain(bad);
  });

  it('stays within Discord limits with 20+ lines of the longest details and a flooding stage line', () => {
    const day = toStageDay('2026-11-13');
    const worst = details({ attempt: 1, attemptsMax: 3, gameRank: 999_999_999, location: 'x'.repeat(2_000) });
    const many = Array.from({ length: MAX_LINES + 5 }, (_, i) => ({
      rank: i + 1,
      userId: '9'.repeat(19 - String(i).length) + i, // 19-digit snowflakes
      bestMs: 599_999 - i,
      gapMs: 599_000,
      day,
      details: worst,
    }));
    const stage = stageSummary(
      [{ id: 1, guildId: 'g1', userId: 'a', day, timeMs: 1, source: 'share', stageNumber: 99_999, messageId: 'm', channelId: 'c', submittedAt: 0, deletedAt: null, details: worst }],
      day,
    );
    const d = dayEmbed(day, many, 'today', stage).description!;
    expect(d.length).toBeLessThanOrEqual(4096);
    const [stageText, , ...lines] = d.split('\n');
    expect([...stageText!].length).toBeLessThanOrEqual(MAX_STAGE_LINE);
    expect(lines).toHaveLength(MAX_LINES + 1); // + "…and 5 more"
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(100);
  });
});
