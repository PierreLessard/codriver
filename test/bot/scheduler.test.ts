import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RecapScheduler } from '../../src/bot/scheduler.js';
import { FakeClock } from '../../src/core/clock.js';
import { FakeTimers, settle } from '../helpers/fake-timers.js';
import { MAX_SLEEP_MS, RecapNotSentError } from '../../src/core/schedule.js';
import type { StageDay } from '../../src/core/types.js';
import { openDb } from '../../src/db/db.js';
import { recapStore } from '../../src/db/recaps.js';
import { listGuildSettings } from '../../src/db/settings.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const quiet = { log: () => {}, warn: () => {}, error: () => {} };

let clock: FakeClock;
let timers: FakeTimers;
let db: DatabaseSync;
let posts: string[];
const elapse = (ms: number) => timers.elapse(ms);

function addGuild(guildId: string, channelId: string | null = 'chan', delay = 5) {
  db.prepare('INSERT INTO guilds (guild_id, channel_id, recap_delay_minutes, created_at) VALUES (?, ?, ?, ?)').run(
    guildId,
    channelId,
    delay,
    clock.now(),
  );
}

function markClaimed(guildId: string, day: string) {
  db.prepare('INSERT INTO recaps (guild_id, stage_day, claimed_at) VALUES (?, ?, 0)').run(guildId, day);
}

function makeScheduler(postRecap?: (g: string, d: StageDay) => Promise<void>) {
  return new RecapScheduler({
    clock,
    store: recapStore(db),
    listGuilds: () => listGuildSettings(db),
    postRecap: postRecap ?? (async (g, d) => void posts.push(`${g} ${d} @${new Date(clock.now()).toISOString()}`)),
    setTimeout: timers.set,
    clearTimeout: timers.clear,
    log: quiet,
  });
}

beforeEach(() => {
  clock = new FakeClock('2026-11-13T12:00:00Z');
  timers = new FakeTimers(clock);
  db = openDb(':memory:', clock);
  posts = [];
});

afterEach(() => {
  db.close();
});

describe('RecapScheduler', () => {
  it('posts once at midnight plus the delay, then again the next day', async () => {
    addGuild('g1');
    markClaimed('g1', '2026-11-12');
    const s = makeScheduler();
    await s.start();
    expect(posts).toEqual([]);
    await elapse(12 * HOUR + 4 * 60_000);
    expect(posts).toEqual([]);
    await elapse(60_000);
    expect(posts).toEqual(['g1 2026-11-13 @2026-11-14T00:05:00.000Z']);
    await elapse(DAY);
    expect(posts).toEqual(['g1 2026-11-13 @2026-11-14T00:05:00.000Z', 'g1 2026-11-14 @2026-11-15T00:05:00.000Z']);
    await s.stop();
  });

  it('respects per-guild delays and skips guilds without a channel', async () => {
    addGuild('a', 'chan', 0);
    addGuild('b', 'chan', 30);
    addGuild('c', null, 0);
    markClaimed('a', '2026-11-12');
    markClaimed('b', '2026-11-12');
    const s = makeScheduler();
    await s.start();
    await elapse(13 * HOUR);
    expect(posts).toEqual(['a 2026-11-13 @2026-11-14T00:00:00.000Z', 'b 2026-11-13 @2026-11-14T00:30:00.000Z']);
    await s.stop();
  });

  it('catches up yesterday on start when it was missed', async () => {
    addGuild('g1');
    clock.set('2026-11-14T07:00:00Z');
    const s = makeScheduler();
    await s.start();
    expect(posts).toEqual(['g1 2026-11-13 @2026-11-14T07:00:00.000Z']);
    await s.stop();
  });

  it('does not double post across a restart after the recap time', async () => {
    addGuild('g1');
    clock.set('2026-11-14T00:06:00Z');
    const first = makeScheduler();
    await first.start();
    await first.stop();
    clock.advance(HOUR);
    const second = makeScheduler();
    await second.start();
    await elapse(HOUR);
    expect(posts).toEqual(['g1 2026-11-13 @2026-11-14T00:06:00.000Z']);
    await second.stop();
  });

  it('posts on time after a restart before the recap time', async () => {
    addGuild('g1');
    markClaimed('g1', '2026-11-12');
    clock.set('2026-11-13T23:58:00Z');
    const first = makeScheduler();
    await first.start();
    await first.stop(); // process dies
    clock.advance(60_000);
    const second = makeScheduler();
    await second.start();
    await elapse(10 * 60_000);
    expect(posts).toEqual(['g1 2026-11-13 @2026-11-14T00:05:00.000Z']);
    await second.stop();
  });

  it('after sleeping across several days, posts only the latest day, once', async () => {
    addGuild('g1');
    markClaimed('g1', '2026-11-12');
    const s = makeScheduler();
    await s.start();
    expect(timers.count).toBe(1);
    clock.advance(3 * DAY); // suspended at 2026-11-13 12:00: the pending timer has not fired
    await elapse(0); // resume: the overdue timer fires late and re-checks the clock
    expect(posts).toEqual(['g1 2026-11-15 @2026-11-16T12:00:00.000Z']);
    await elapse(12 * HOUR);
    expect(posts).toEqual(['g1 2026-11-15 @2026-11-16T12:00:00.000Z']);
    await elapse(5 * 60_000);
    expect(posts).toEqual(['g1 2026-11-15 @2026-11-16T12:00:00.000Z', 'g1 2026-11-16 @2026-11-17T00:05:00.000Z']);
    await s.stop();
  });

  it('wakes at least every MAX_SLEEP_MS, so a long timer cannot drift far', async () => {
    addGuild('g1');
    markClaimed('g1', '2026-11-12');
    const wakes: number[] = [];
    const s = makeScheduler();
    const set = timers.set;
    timers.set = (fn, ms) => (wakes.push(ms), set(fn, ms));
    await s.start();
    await elapse(HOUR);
    expect(Math.max(...wakes)).toBeLessThanOrEqual(MAX_SLEEP_MS);
    await s.stop();
  });

  it('two schedulers on one database never post the same recap twice', async () => {
    addGuild('g1');
    clock.set('2026-11-14T01:00:00Z');
    const a = makeScheduler();
    const b = makeScheduler();
    await Promise.all([a.start(), b.start()]);
    expect(posts).toHaveLength(1);
    await a.stop();
    await b.stop();
  });

  it('records a failed post and does not retry it', async () => {
    addGuild('g1');
    clock.set('2026-11-14T01:00:00Z');
    let calls = 0;
    const s = makeScheduler(async () => {
      calls++;
      throw new Error('Missing Access');
    });
    await s.start();
    await elapse(2 * HOUR);
    expect(calls).toBe(1);
    expect(db.prepare('SELECT stage_day, posted_at, error FROM recaps').get()).toEqual({
      stage_day: '2026-11-13',
      posted_at: null,
      error: 'Missing Access',
    });
    await s.stop();
  });

  it('retries a recap that was certainly not sent, with backoff, then posts it once', async () => {
    addGuild('g1');
    clock.set('2026-11-14T01:00:00Z');
    let canSend = false;
    const s = makeScheduler(async (g, d) => {
      if (!canSend) throw new RecapNotSentError('Missing Permissions');
      posts.push(`${g} ${d} @${new Date(clock.now()).toISOString()}`);
    });
    await s.start();
    expect(posts).toEqual([]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM recaps').get()).toEqual({ n: 0 }); // claim released
    await elapse(MAX_SLEEP_MS);
    expect(posts).toEqual([]);
    canSend = true; // an admin fixes the channel permission (01:15)
    await elapse(MAX_SLEEP_MS);
    // Retries at 01:00:30, 01:01:30, 01:03:30, 01:08:30 (all failing), then 01:18:30.
    expect(posts).toEqual(['g1 2026-11-13 @2026-11-14T01:18:30.000Z']);
    await elapse(2 * HOUR);
    expect(posts).toHaveLength(1);
    await s.stop();
  });

  it('stops retrying an unsent day once the next day is due', async () => {
    addGuild('g1');
    clock.set('2026-11-14T01:00:00Z');
    const attempts: string[] = [];
    const s = makeScheduler(async (_g, d) => {
      attempts.push(d);
      throw new RecapNotSentError('no recap channel configured');
    });
    await s.start();
    await elapse(DAY);
    expect(new Set(attempts)).toEqual(new Set(['2026-11-13', '2026-11-14']));
    expect(attempts.at(-1)).toBe('2026-11-14');
    await s.stop();
  });

  it('a tick during a run triggers one more run, so a /setup change is not delayed', async () => {
    addGuild('a', 'chan', 0);
    clock.set('2026-11-14T01:00:00Z');
    let unblock!: () => void;
    const blocked = new Promise<void>((r) => (unblock = r));
    const s = makeScheduler(async (g, d) => {
      if (g === 'a') await blocked;
      posts.push(`${g} ${d}`);
    });
    const started = s.start();
    await settle(); // the run has read the guilds and is waiting on guild a's post
    addGuild('b', 'chan', 0); // /setup saves, then pokes the scheduler
    const poked = s.tick();
    unblock();
    await Promise.all([started, poked]);
    expect(posts).toEqual(['a 2026-11-13', 'b 2026-11-13']);
    await s.stop();
  });

  it('picks up a channel set after start (via tick) and stops cleanly', async () => {
    const s = makeScheduler();
    clock.set('2026-11-14T01:00:00Z');
    await s.start();
    addGuild('g1');
    await s.tick();
    expect(posts).toEqual(['g1 2026-11-13 @2026-11-14T01:00:00.000Z']);
    await s.stop();
    expect(timers.count).toBe(0);
  });
});
