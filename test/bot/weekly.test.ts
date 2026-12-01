/**
 * Weekly recap end to end: the real RecapScheduler with weeklyPlan, createPostWeekly, the
 * claim table and an in-memory database. Only time and the Discord channel are fake.
 */
import type { DatabaseSync } from 'node:sqlite';
import { ButtonStyle, ComponentType, type MessageCreateOptions } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPostRecap, type RecapClient } from '../../src/bot/recap.js';
import { RecapScheduler } from '../../src/bot/scheduler.js';
import { createPostWeekly, WEB_BUTTON_LABEL } from '../../src/bot/weekly.js';
import { loadConfig } from '../../src/bot/config.js';
import { FakeClock } from '../../src/core/clock.js';
import { PLAY_URL } from '../../src/core/recap.js';
import { periodWindow } from '../../src/core/standings.js';
import { weeklyPlan } from '../../src/core/weekly.js';
import { openDb } from '../../src/db/db.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { recapStore, weeklyStore } from '../../src/db/recaps.js';
import { getGuildSettings, listGuildSettings, pingableUsers, saveGuildSettings, setPingsEnabled } from '../../src/db/settings.js';
import { FakeTimers } from '../helpers/fake-timers.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const quiet = { log: () => {}, warn: () => {}, error: () => {} };

let clock: FakeClock;
let timers: FakeTimers;
let db: DatabaseSync;
let sent: { at: string; msg: MessageCreateOptions }[];
let schedulers: RecapScheduler[];

const client: RecapClient = {
  channels: {
    fetch: async () => ({
      guildId: 'g1',
      isSendable: () => true,
      send: async (msg: MessageCreateOptions) => void sent.push({ at: new Date(clock.now()).toISOString(), msg }),
    }),
  },
};

function deps(webUrl: string | null = null) {
  return {
    client,
    clock,
    settingsOf: (g: string) => getGuildSettings(db, g),
    runsOn: (g: string, d: Parameters<typeof periodWindow>[1]) => runsInWindow(db, g, periodWindow('day', d)),
    runsIn: (g: string, w: Parameters<typeof runsInWindow>[2]) => runsInWindow(db, g, w),
    pingable: (ids: string[]) => pingableUsers(db, ids),
    webUrl,
  };
}

async function startWeekly(webUrl: string | null = null) {
  const s = new RecapScheduler({
    clock,
    store: weeklyStore(db),
    listGuilds: () => listGuildSettings(db),
    postRecap: createPostWeekly(deps(webUrl)),
    plan: weeklyPlan,
    label: 'Weekly recap',
    setTimeout: timers.set,
    clearTimeout: timers.clear,
    log: quiet,
  });
  schedulers.push(s);
  await s.start();
  return s;
}

function race(userId: string, day: string, timeMs: number) {
  db.prepare('INSERT OR IGNORE INTO users (user_id, created_at) VALUES (?, 0)').run(userId);
  db.prepare(
    `INSERT INTO runs (guild_id, user_id, stage_day, time_ms, source, submitted_at) VALUES ('g1', ?, ?, ?, 'command', ?)`,
  ).run(userId, day, timeMs, Date.parse(`${day}T12:00:00Z`));
}

/** Week of Mon 2026-11-16 to Sun 2026-11-22: a wins 3 days, b 2 days, c races once, d twice. */
function raceTheWeek() {
  for (const day of ['2026-11-16', '2026-11-17', '2026-11-18']) {
    race('a', day, 60_000);
    race('b', day, 61_000);
  }
  for (const day of ['2026-11-21', '2026-11-22']) {
    race('b', day, 59_000);
    race('d', day, 62_000);
  }
  race('c', '2026-11-19', 70_000);
  race('z', '2026-11-15', 1_000); // the Sunday before: not this week
  race('z', '2026-11-23', 1_000); // the Monday after: not this week
}

const elapseTo = (iso: string) => timers.elapse(Date.parse(iso) - clock.now());

beforeEach(() => {
  clock = new FakeClock('2026-11-20T12:00:00Z'); // a Friday
  timers = new FakeTimers(clock);
  db = openDb(':memory:', clock);
  saveGuildSettings(db, 'g1', { channelId: 'c1', weeklyEnabled: true }, 0);
  sent = [];
  schedulers = [];
});

afterEach(async () => {
  await Promise.all(schedulers.map((s) => s.stop()));
  db.close();
});

describe('weekly recap', () => {
  it("posts Monday at 00:10 UTC with the Mon-Sun podium, pinging it, and once only", async () => {
    raceTheWeek();
    await startWeekly();
    await elapseTo('2026-11-23T00:09:59.999Z');
    expect(sent).toEqual([]);
    await timers.elapse(1);
    expect(sent.map((s) => s.at)).toEqual(['2026-11-23T00:10:00.000Z']);

    const { msg } = sent[0]!;
    // Points: a 2+2+2 = 6 (3 days, 3 wins), b 1+1+1+2+2 = 7 (5 days, 2 wins), d 1+1 = 2, c 1.
    expect((msg.embeds![0] as { description: string }).description).toBe(
      '🥇 <@b> **7 pts** · 5 days · 2 wins\n🥈 <@a> **6 pts** · 3 days · 3 wins\n🥉 <@d> **2 pts** · 2 days\n\n1 other driver raced this week.',
    );
    expect(msg.allowedMentions).toEqual({ parse: [], users: ['b', 'a', 'd'] });
    expect(msg.content).toMatch(/^🏆 \*\*Week 2026-11-16 to 2026-11-22 is done!\*\* 4 drivers raced/);
    expect(msg.components).toEqual([
      { type: ComponentType.ActionRow, components: [{ type: ComponentType.Button, style: ButtonStyle.Link, label: "Play today's stage", url: PLAY_URL }] },
    ]);

    await timers.elapse(2 * DAY);
    expect(sent).toHaveLength(1);
  });

  it('comes after the daily recap on Monday', async () => {
    raceTheWeek();
    const daily = new RecapScheduler({
      clock,
      store: recapStore(db),
      listGuilds: () => listGuildSettings(db),
      postRecap: createPostRecap(deps()),
      setTimeout: timers.set,
      clearTimeout: timers.clear,
      log: quiet,
    });
    schedulers.push(daily);
    await daily.start();
    await startWeekly();
    sent = []; // the catch-up for Thursday's daily recap
    await elapseTo('2026-11-23T01:00:00Z');
    const titles = sent.map((s) => [(s.msg.embeds![0] as { title: string }).title, s.at]);
    expect(titles.slice(-2)).toEqual([
      ['🏁 Final standings · stage day 2026-11-22', '2026-11-23T00:05:00.000Z'],
      ['🏆 Weekly podium · 2026-11-16 to 2026-11-22', '2026-11-23T00:10:00.000Z'],
    ]);
  });

  it('adds a "Full leaderboard" button when CODRIVER_WEB_URL is set', async () => {
    raceTheWeek();
    await startWeekly('https://codriver.example.com');
    await elapseTo('2026-11-23T00:10:00Z');
    expect(sent[0]!.msg.components).toEqual([
      {
        type: ComponentType.ActionRow,
        components: [
          { type: ComponentType.Button, style: ButtonStyle.Link, label: WEB_BUTTON_LABEL, url: 'https://codriver.example.com/g/g1' },
          { type: ComponentType.Button, style: ButtonStyle.Link, label: "Play today's stage", url: PLAY_URL },
        ],
      },
    ]);
  });

  it('does not double post across a restart on Monday', async () => {
    raceTheWeek();
    const first = await startWeekly();
    await elapseTo('2026-11-23T00:10:00Z');
    await first.stop();
    await elapseTo('2026-11-23T03:00:00Z');
    await startWeekly();
    await timers.elapse(HOUR);
    expect(sent).toHaveLength(1);
  });

  it('catches up after a restart later on Monday, without pings when over 6 h late', async () => {
    raceTheWeek();
    clock.set('2026-11-23T03:00:00Z');
    await startWeekly();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.msg.allowedMentions!.users).toEqual(['b', 'a', 'd']); // under 3 h late: pings

    db.prepare('DELETE FROM weekly_recaps').run();
    sent = [];
    clock.set('2026-11-23T08:00:00Z');
    await startWeekly();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.msg.allowedMentions!.users).toEqual([]);
    expect(sent[0]!.msg.content).toMatch(/no pings/);
  });

  it('skips a week when the box was down all Monday, and posts the next one', async () => {
    raceTheWeek();
    clock.set('2026-11-24T06:00:00Z'); // Tuesday
    await startWeekly();
    expect(sent).toEqual([]);
    race('a', '2026-11-25', 60_000);
    await elapseTo('2026-11-30T00:10:00Z');
    expect(sent.map((s) => (s.msg.embeds![0] as { title: string }).title)).toEqual(['🏆 Weekly podium · 2026-11-23 to 2026-11-29']);
  });

  it('posts nothing for a week nobody raced, and still posts the next', async () => {
    await startWeekly();
    await elapseTo('2026-11-23T00:10:00Z');
    expect(sent).toEqual([]);
    race('a', '2026-11-25', 60_000);
    await elapseTo('2026-11-30T00:10:00Z');
    expect(sent).toHaveLength(1);
  });

  it('respects ping opt-outs and the guild recap delay', async () => {
    raceTheWeek();
    setPingsEnabled(db, 'a', false, 0);
    saveGuildSettings(db, 'g1', { recapDelayMinutes: 60 }, 0);
    await startWeekly();
    await elapseTo('2026-11-23T01:04:59Z');
    expect(sent).toEqual([]);
    await elapseTo('2026-11-23T01:05:00Z');
    expect(sent[0]!.msg.allowedMentions!.users).toEqual(['b', 'd']);
    expect((sent[0]!.msg.embeds![0] as { description: string }).description).toContain('<@a>');
  });

  it('is off by default, and stops when turned off', async () => {
    raceTheWeek();
    saveGuildSettings(db, 'g1', { weeklyEnabled: false }, 0);
    expect(getGuildSettings(db, 'g2')).toBeNull();
    saveGuildSettings(db, 'g2', { channelId: 'c2' }, 0);
    expect(getGuildSettings(db, 'g2')?.weeklyEnabled).toBe(false);
    await startWeekly();
    await elapseTo('2026-11-23T02:00:00Z');
    expect(sent).toEqual([]);
  });
});

describe('CODRIVER_WEB_URL', () => {
  const base = { DISCORD_TOKEN: 't', DISCORD_APP_ID: '1', DISCORD_DEV_GUILD_ID: '2' };
  it('is optional, trims a trailing slash, and must be http(s)', () => {
    expect(loadConfig(base).webUrl).toBeNull();
    expect(loadConfig({ ...base, CODRIVER_WEB_URL: 'https://codriver.example.com/' }).webUrl).toBe('https://codriver.example.com');
    expect(() => loadConfig({ ...base, CODRIVER_WEB_URL: 'javascript:alert(1)' })).toThrow(/http\(s\)/);
    expect(() => loadConfig({ ...base, CODRIVER_WEB_URL: 'codriver.example.com' })).toThrow(/http\(s\)/);
  });
});
