/**
 * No message Co-Driver sends can break a Discord limit, however big the server gets. Every
 * path goes through the real code with the worst inputs: 60 and 500 drivers, 20-digit IDs, the
 * longest times and gaps, every share detail at its maximum, and a flooding stage line.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { InteractionReplyOptions, MessageCreateOptions } from 'discord.js';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CommandInteraction } from '../../src/bot/commands/types.js';
import { dispatchCommand } from '../../src/bot/dispatch.js';
import { createPostNudge } from '../../src/bot/nudge.js';
import { createPostRecap, type RecapClient } from '../../src/bot/recap.js';
import { addDays, FakeClock, toStageDay } from '../../src/core/clock.js';
import { DISCORD_LIMITS, fitLines, moreMentions } from '../../src/core/limits.js';
import { buildNudge } from '../../src/core/nudge.js';
import { buildRecap } from '../../src/core/recap.js';
import { periodWindow } from '../../src/core/standings.js';
import type { RunDetails, StageDay, Standing } from '../../src/core/types.js';
import { openDb } from '../../src/db/db.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { runStore } from '../../src/db/runs.js';
import { ensureGuild, ensureUser, getGuildSettings, pingableUsers, saveGuildSettings } from '../../src/db/settings.js';
import { discordLimitProblems } from '../helpers/discord-limits.js';

const DAY = toStageDay('2026-11-13');
/** 20-digit snowflakes, the longest Discord IDs. */
const id = (i: number) => String(10n ** 19n + BigInt(i));
const WORST: RunDetails = {
  attempt: 1,
  attemptsMax: 3,
  splits: ['W', 'W', 'W', 'W', 'W'],
  surface: 'S'.repeat(500),
  location: 'x'.repeat(2_000),
  conditions: 'C'.repeat(500),
  turns: 999,
  distanceKm: 999.9,
  gameRank: 999_999_999,
  newPb: true,
};

let db: DatabaseSync;
let clock: FakeClock;
let n = 0;

/** `drivers` players with a worst-case share on each of `days` days ending at DAY. */
function seed(drivers: number, days = 1) {
  ensureGuild(db, 'g1', 0);
  saveGuildSettings(db, 'g1', { channelId: 'c1', nudgesEnabled: true }, 0);
  const runs = [];
  for (let d = 0; d < days; d++) {
    const day = addDays(DAY, -d);
    for (let i = 0; i < drivers; i++) {
      ensureUser(db, id(i), 0);
      runs.push({
        guildId: 'g1',
        userId: id(i),
        day,
        // From 1:00.000 up to 9:59.999: long times and gaps of up to nine minutes.
        timeMs: Math.min(599_999, 60_000 + i * 9_000 + (i % 7)),
        source: 'share' as const,
        stageNumber: 99_999,
        messageId: `m${++n}`,
        channelId: 'c1',
        submittedAt: Date.parse(`${day}T12:00:00Z`) + i,
        details: WORST,
      });
    }
  }
  runStore(db).insert(runs);
}

async function command(commandName: string, strings: Record<string, string> = {}, userId = id(0)) {
  const replies: InteractionReplyOptions[] = [];
  const interaction: CommandInteraction = {
    commandName,
    createdTimestamp: clock.now(),
    guildId: 'g1',
    user: { id: userId },
    options: { getString: (name) => strings[name] ?? null },
    reply: async (o) => void replies.push(o),
  };
  expect(await dispatchCommand(interaction, { clock, db, wsPingMs: 0 })).toBe(true);
  expect(replies).toHaveLength(1);
  return replies[0]!;
}

function captureClient() {
  const sent: MessageCreateOptions[] = [];
  const client: RecapClient = {
    channels: { fetch: async () => ({ guildId: 'g1', isSendable: () => true, send: async (m: MessageCreateOptions) => void sent.push(m) }) },
  };
  return { client, sent };
}

const deps = (client: RecapClient) => ({
  client,
  clock,
  settingsOf: (g: string) => getGuildSettings(db, g),
  runsOn: (g: string, d: StageDay) => runsInWindow(db, g, periodWindow('day', d)),
  pingable: (ids: string[]) => pingableUsers(db, ids),
});

beforeEach(() => {
  clock = new FakeClock('2026-11-13T18:00:00Z');
  db = openDb(':memory:', clock);
});

describe.each([60, 500])('with %i drivers', (drivers) => {
  it('/leaderboard today and yesterday stay inside the limits, with "…and n more"', async () => {
    seed(drivers);
    const today = await command('leaderboard');
    expect(discordLimitProblems(today)).toEqual([]);
    const d = (today.embeds![0] as { description: string }).description;
    expect(d).toMatch(new RegExp(`\\n…and ${drivers - 20} more$`));

    clock.set('2026-11-14T09:00:00Z');
    expect(discordLimitProblems(await command('leaderboard', { period: 'yesterday' }))).toEqual([]);
  });

  it('/leaderboard week and all time stay inside the limits', async () => {
    seed(drivers, 7);
    for (const period of ['week', 'all']) {
      const reply = await command('leaderboard', { period });
      expect(discordLimitProblems(reply)).toEqual([]);
      expect((reply.embeds![0] as { description: string }).description).toMatch(/…and \d+ more$/);
    }
  });

  it('/me stays inside the limits for the slowest driver', async () => {
    seed(drivers, 7);
    expect(discordLimitProblems(await command('me', {}, id(drivers - 1)))).toEqual([]);
  });

  it('the daily recap (on time) stays inside the limits and says how many pings were left out', async () => {
    seed(drivers);
    clock.set('2026-11-14T00:05:00Z');
    const { client, sent } = captureClient();
    await createPostRecap(deps(client))('g1', DAY);
    expect(sent).toHaveLength(1);
    expect(discordLimitProblems(sent[0]!)).toEqual([]);
    const pinged = sent[0]!.allowedMentions!.users!.length;
    expect(pinged).toBeLessThanOrEqual(DISCORD_LIMITS.mentionedUsers);
    if (pinged < drivers) expect(sent[0]!.content).toContain(moreMentions(drivers - pinged));
    else expect(sent[0]!.content).not.toContain('…and');
  });

  it('the late recap stays inside the limits and pings nobody', async () => {
    seed(drivers);
    clock.set('2026-11-14T09:00:00Z');
    const { client, sent } = captureClient();
    await createPostRecap(deps(client))('g1', DAY);
    expect(discordLimitProblems(sent[0]!)).toEqual([]);
    expect(sent[0]!.allowedMentions!.users).toEqual([]);
  });

  it('the nudge stays inside the limits and says how many were left out', async () => {
    seed(drivers); // everyone raced on DAY, nobody on the next day yet
    clock.set('2026-11-14T18:00:00Z');
    const { client, sent } = captureClient();
    await createPostNudge(deps(client))('g1', toStageDay('2026-11-14'));
    expect(sent).toHaveLength(1);
    expect(discordLimitProblems(sent[0]!)).toEqual([]);
    const pinged = sent[0]!.allowedMentions!.users!.length;
    if (pinged < drivers) expect(sent[0]!.content).toContain(moreMentions(drivers - pinged));
  });
});

describe('mention caps', () => {
  const standings = (count: number): Standing[] =>
    Array.from({ length: count }, (_, i) => ({ rank: i + 1, userId: id(i), bestMs: 60_000 + i, gapMs: i, day: DAY }));

  it('the recap stops at the content limit before 100 users, and counts the rest', () => {
    const r = buildRecap({ day: DAY, standings: standings(150), pingable: standings(150).map((s) => s.userId), lateByMs: 0 })!;
    expect(r.content.length).toBeLessThanOrEqual(DISCORD_LIMITS.content);
    expect(r.pingUserIds.length).toBeLessThan(150);
    expect(r.content.endsWith(moreMentions(150 - r.pingUserIds.length))).toBe(true);
  });

  it('the recap pings everyone with no "…and" note when they all fit', () => {
    const r = buildRecap({ day: DAY, standings: standings(5), pingable: standings(5).map((s) => s.userId), lateByMs: 0 })!;
    expect(r.pingUserIds).toHaveLength(5);
    expect(r.content).not.toContain('…and');
  });

  it('recap and nudge content never pass 2000 characters, for any driver count and ID length', () => {
    for (let idLength = 3; idLength <= 20; idLength++) {
      for (let count = 1; count <= 160; count++) {
        // Unique IDs of exactly idLength digits.
        const ids = Array.from({ length: count }, (_, i) => String(10n ** BigInt(idLength - 1) + BigInt(i)));
        expect(new Set(ids).size).toBe(count);
        expect(ids.every((x) => x.length === idLength)).toBe(true);
        const st = ids.map((userId, i) => ({ rank: i + 1, userId, bestMs: 60_000 + i, gapMs: i, day: DAY }));
        for (const stageLine of [null, 'S'.repeat(120)]) {
          const r = buildRecap({ day: DAY, standings: st, pingable: ids, lateByMs: 0, stageLine })!;
          expect(r.content.length, `recap ${count}×${idLength}`).toBeLessThanOrEqual(DISCORD_LIMITS.content);
          expect(r.content.endsWith(moreMentions(count - r.pingUserIds.length) || r.content.slice(-1))).toBe(true);
        }
        for (const hours of [1, 23]) {
          const m = buildNudge({ userIds: ids, msUntilReset: hours * 3_600_000 })!;
          expect(m.content.length, `nudge ${count}×${idLength}, ${hours} h`).toBeLessThanOrEqual(DISCORD_LIMITS.content);
          expect(m.pingUserIds.length).toBeLessThanOrEqual(DISCORD_LIMITS.mentionedUsers);
        }
      }
    }
  });

  it('the nudge never mentions more than 100 users even with short IDs, and counts the rest', () => {
    const short = Array.from({ length: 300 }, (_, i) => String(i));
    const m = buildNudge({ userIds: short, msUntilReset: 3_600_000 })!;
    expect(m.pingUserIds).toHaveLength(DISCORD_LIMITS.mentionedUsers);
    expect(m.content).toContain(moreMentions(200));
    expect(discordLimitProblems({ content: m.content, allowedMentions: { users: m.pingUserIds } })).toEqual([]);
  });
});

describe('fitLines', () => {
  const lines = (count: number, width = 10) => Array.from({ length: count }, (_, i) => `${i}`.padEnd(width, '.'));

  it('shows everything when it fits', () => {
    expect(fitLines(lines(3), { maxLines: 20, maxChars: 4096 })).toBe('0.........\n1.........\n2.........');
  });

  it('caps the line count and summarises the rest', () => {
    expect(fitLines(lines(25), { maxLines: 20, maxChars: 4096 }).split('\n').at(-1)).toBe('…and 5 more');
  });

  it('also stops at the character budget, counting the summary line in it', () => {
    for (const maxChars of [50, 100, 333, 1000]) {
      const out = fitLines(lines(200, 30), { maxLines: 150, maxChars });
      expect(out.length).toBeLessThanOrEqual(maxChars);
      const shown = out.split('\n').length - 1;
      expect(out.endsWith(`…and ${200 - shown} more`)).toBe(true);
    }
  });

  it('falls back to a count when not even one line fits', () => {
    expect(fitLines(['x'.repeat(100)], { maxLines: 20, maxChars: 30 })).toBe('…1 more');
  });

  it('is empty for no lines', () => {
    expect(fitLines([], { maxLines: 20, maxChars: 100 })).toBe('');
  });
});
