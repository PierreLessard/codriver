/**
 * End-to-end rollover edge cases: the real scheduler, createPostRecap, Submissions and an
 * in-memory database, with a fake Discord channel. Only time and Discord are fake.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { MessageCreateOptions } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPostRecap, type RecapClient } from '../../src/bot/recap.js';
import { RecapScheduler } from '../../src/bot/scheduler.js';
import { submissionsFor } from '../../src/bot/submissions.js';
import { FakeClock } from '../../src/core/clock.js';
import { LATE_RECAP_MS } from '../../src/core/recap.js';
import { periodWindow } from '../../src/core/standings.js';
import type { Submissions } from '../../src/core/submit.js';
import { openDb } from '../../src/db/db.js';
import { forgetUser } from '../../src/db/forget.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { recapStore } from '../../src/db/recaps.js';
import { getGuildSettings, listGuildSettings, pingableUsers, saveGuildSettings } from '../../src/db/settings.js';
import { FakeTimers } from '../helpers/fake-timers.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const quiet = { log: () => {}, warn: () => {}, error: () => {} };

let clock: FakeClock;
let timers: FakeTimers;
let db: DatabaseSync;
let subs: Submissions;
/** Every recap sent: which channel it went to, when, and the message. */
let sent: { channelId: string; at: string; msg: MessageCreateOptions }[];
let scheduler: RecapScheduler | null;

const client: RecapClient = {
  channels: {
    fetch: async (channelId: string) => ({
      guildId: 'g1',
      isSendable: () => true,
      send: async (msg: MessageCreateOptions) =>
        void sent.push({ channelId, at: new Date(clock.now()).toISOString(), msg }),
    }),
  },
};

async function start() {
  scheduler = new RecapScheduler({
    clock,
    store: recapStore(db),
    listGuilds: () => listGuildSettings(db),
    postRecap: createPostRecap({
      client,
      clock,
      settingsOf: (g) => getGuildSettings(db, g),
      runsOn: (g, d) => runsInWindow(db, g, periodWindow('day', d)),
      pingable: (ids) => pingableUsers(db, ids),
    }),
    setTimeout: timers.set,
    clearTimeout: timers.clear,
    log: quiet,
  });
  await scheduler.start();
}

/** Record a /time for `userId` at the clock's current instant. */
function time(userId: string, input: string) {
  const r = subs.fromCommand('g1', userId, input);
  if (!r.ok) throw new Error(`bad time ${input}`);
  return r.recorded;
}

const board = (i = 0) => (sent[i]!.msg.embeds![0] as { description: string }).description;
const pinged = (i = 0) => sent[i]!.msg.allowedMentions?.users ?? [];

beforeEach(() => {
  clock = new FakeClock('2026-11-13T12:00:00Z');
  timers = new FakeTimers(clock);
  db = openDb(':memory:', clock);
  subs = submissionsFor(db, clock);
  sent = [];
  scheduler = null;
});

afterEach(async () => {
  await scheduler?.stop();
  db.close();
});

describe('recap delay 0', () => {
  beforeEach(() => saveGuildSettings(db, 'g1', { channelId: 'rally', recapDelayMinutes: 0 }, 0));

  it('posts at exactly 00:00:00.000 UTC, with a run at 23:59:59.999 and without one at 00:00', async () => {
    await start(); // nothing raced on 2026-11-12: its catch-up posts nothing
    time('a', '1:30.000');
    await timers.elapse(Date.parse('2026-11-13T23:59:59.999Z') - clock.now());
    expect(time('b', '1:20.000').day).toBe('2026-11-13');
    expect(sent).toEqual([]);

    await timers.elapse(1); // 00:00:00.000
    expect(time('c', '1:00.000').day).toBe('2026-11-14');
    expect(sent.map((s) => s.at)).toEqual(['2026-11-14T00:00:00.000Z']);
    expect(board()).toBe('🥇 <@b> **1:20.000**\n🥈 <@a> **1:30.000** (+10.000)');
    expect(pinged()).toEqual(['b', 'a']);
  });
});

describe('recap delay 720 (the maximum)', () => {
  beforeEach(() => saveGuildSettings(db, 'g1', { channelId: 'rally', recapDelayMinutes: 720 }, 0));

  it("posts at 12:00 UTC the next day, and the new day's morning runs stay out of it", async () => {
    clock.set('2026-11-13T13:00:00Z'); // after 12:00, so 2026-11-12 is already due (and empty)
    await start();
    time('a', '1:30.000');
    await timers.elapse(Date.parse('2026-11-14T06:00:00Z') - clock.now());
    expect(time('b', '1:00.000').day).toBe('2026-11-14'); // today's, even though yesterday isn't recapped yet
    await timers.elapse(Date.parse('2026-11-14T11:59:59.999Z') - clock.now());
    expect(sent).toEqual([]);

    await timers.elapse(1);
    expect(sent.map((s) => s.at)).toEqual(['2026-11-14T12:00:00.000Z']);
    expect(board()).toBe('🥇 <@a> **1:30.000**');
    expect(pinged()).toEqual(['a']); // 12 h after midnight, but on time for this guild
  });
});

describe('what the recap sees at post time', () => {
  beforeEach(() => saveGuildSettings(db, 'g1', { channelId: 'rally' }, 0)); // delay 5

  it('posts nothing when the day only had /time runs that were undone', async () => {
    await start();
    time('a', '0:13.456'); // a typo...
    expect(subs.undoLastCommand('g1', 'a').ok).toBe(true); // ...taken back the same day
    await timers.elapse(Date.parse('2026-11-14T00:05:00Z') - clock.now());
    expect(sent).toEqual([]);

    // The empty day is claimed like any other: the next day still posts, once.
    time('a', '1:30.000');
    await timers.elapse(24 * HOUR);
    expect(sent.map((s) => s.at)).toEqual(['2026-11-15T00:05:00.000Z']);
  });

  it("posts nothing when the day's only racer ran /forget-me before the recap", async () => {
    await start();
    time('a', '1:30.000');
    await timers.elapse(Date.parse('2026-11-14T00:02:00Z') - clock.now()); // after midnight, before 00:05
    forgetUser(db, 'a');
    await timers.elapse(3 * MINUTE);
    expect(sent).toEqual([]);
  });

  it('leaves a forgotten player out of the standings and the pings, and re-ranks the rest', async () => {
    await start();
    time('a', '1:10.000');
    time('b', '1:20.000');
    time('c', '1:30.000');
    await timers.elapse(Date.parse('2026-11-14T00:01:00Z') - clock.now());
    forgetUser(db, 'a');
    await timers.elapse(4 * MINUTE);
    expect(sent).toHaveLength(1);
    expect(board()).toBe('🥇 <@b> **1:20.000**\n🥈 <@c> **1:30.000** (+10.000)');
    expect(pinged()).toEqual(['b', 'c']);
    expect(String(sent[0]!.msg.content)).not.toContain('<@a>');
  });

  it('goes to the new channel when /setup moves it between the rollover and the recap', async () => {
    await start();
    time('a', '1:30.000');
    await timers.elapse(Date.parse('2026-11-14T00:03:00Z') - clock.now());
    saveGuildSettings(db, 'g1', { channelId: 'new-rally' }, clock.now());
    await scheduler!.tick(); // what /setup does after saving
    await timers.elapse(2 * MINUTE);
    expect(sent.map((s) => [s.channelId, s.at])).toEqual([['new-rally', '2026-11-14T00:05:00.000Z']]);
  });
});

describe('changing the recap delay around the rollover', () => {
  beforeEach(() => saveGuildSettings(db, 'g1', { channelId: 'rally' }, 0)); // delay 5

  it('never posts a day twice when the delay changes after its recap went out', async () => {
    await start();
    time('a', '1:30.000');
    await timers.elapse(Date.parse('2026-11-14T00:05:00Z') - clock.now());
    expect(sent).toHaveLength(1);

    for (const delay of [0, 720, 1]) {
      saveGuildSettings(db, 'g1', { recapDelayMinutes: delay }, clock.now());
      await scheduler!.tick();
      await timers.elapse(30 * MINUTE);
    }
    expect(sent).toHaveLength(1);
  });

  it('a later delay set before the recap moves it later, and an earlier one posts it at once', async () => {
    await start();
    time('a', '1:30.000');
    await timers.elapse(Date.parse('2026-11-14T00:02:00Z') - clock.now());
    saveGuildSettings(db, 'g1', { recapDelayMinutes: 720 }, clock.now());
    await scheduler!.tick();
    await timers.elapse(3 * HOUR); // 03:02: the old 00:05 time passed, nothing was sent
    expect(sent).toEqual([]);

    saveGuildSettings(db, 'g1', { recapDelayMinutes: 60 }, clock.now());
    await scheduler!.tick(); // 01:00 is already past: due now
    expect(sent.map((s) => s.at)).toEqual(['2026-11-14T03:02:00.000Z']);
    expect(pinged()).toEqual(['a']); // about 2 h late for the new time: still pings
  });

  it("an earlier delay set more than 6 h after the new time posts without pings", async () => {
    saveGuildSettings(db, 'g1', { recapDelayMinutes: 720 }, 0);
    await start();
    time('a', '1:30.000');
    await timers.elapse(Date.parse('2026-11-14T07:00:00Z') - clock.now());
    expect(sent).toEqual([]);
    saveGuildSettings(db, 'g1', { recapDelayMinutes: 0 }, clock.now());
    await scheduler!.tick();
    expect(sent).toHaveLength(1);
    expect(7 * HOUR).toBeGreaterThan(LATE_RECAP_MS);
    expect(pinged()).toEqual([]);
    expect(String(sent[0]!.msg.content)).toMatch(/late, so no pings/);
  });
});
