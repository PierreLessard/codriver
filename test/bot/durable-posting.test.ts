/**
 * Recap, nudge, weekly and attempt messages survive transient errors and
 * restarts, and never post twice.
 */
import { EventEmitter } from 'node:events';
import type { DatabaseSync } from 'node:sqlite';
import { DiscordAPIError, HTTPError, type MessageCreateOptions } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AttemptsDoneWatcher } from '../../src/bot/attempts-done.js';
import { attachClientSafety } from '../../src/bot/client-safety.js';
import { createPostRecap, isCertainlyNotSent, isUnconfirmed, type RecapClient, sendToGuildChannel } from '../../src/bot/recap.js';
import { RecapScheduler, RETRY_DELAYS_MS, STALE_CLAIM_MS } from '../../src/bot/scheduler.js';
import { submissionsFor } from '../../src/bot/submissions.js';
import { FakeClock } from '../../src/core/clock.js';
import { RecapNotSentError } from '../../src/core/schedule.js';
import { periodWindow } from '../../src/core/standings.js';
import type { StageDay } from '../../src/core/types.js';
import { attemptsDoneStore } from '../../src/db/attempts-done.js';
import { openDb } from '../../src/db/db.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { nudgeStore, recapStore, weeklyStore } from '../../src/db/recaps.js';
import { getGuildSettings, listGuildSettings, pingableUsers, saveGuildSettings } from '../../src/db/settings.js';
import { FakeTimers } from '../helpers/fake-timers.js';

const MINUTE = 60_000;
const BOT = 'bot-1';
const quiet = { log: () => {}, warn: () => {}, error: () => {} };

let clock: FakeClock;
let timers: FakeTimers;
let db: DatabaseSync;
let sent: MessageCreateOptions[];
/** Messages already in the channel (newest last), as discord.js would return them. */
let history: { authorId: string; createdAt: number; content: string; titles: string[] }[];
let sendFailures: unknown[];
let historyFails: boolean;
let schedulers: RecapScheduler[];

const client: RecapClient = {
  user: { id: BOT },
  channels: {
    fetch: async () => ({
      guildId: 'g1',
      isSendable: () => true,
      send: async (m: MessageCreateOptions) => {
        const failure = sendFailures.shift();
        if (failure && typeof failure === 'object' && 'landed' in failure) {
          // Discord posted it, then the edge answered with an error anyway.
          sent.push(m);
          history.push({
            authorId: BOT,
            createdAt: clock.now(),
            content: String(m.content ?? ''),
            titles: ((m.embeds ?? []) as { title?: string }[]).map((e) => e.title ?? ''),
          });
          throw (failure as unknown as { err: unknown }).err;
        }
        if (failure) throw failure;
        sent.push(m);
      },
      messages: {
        fetch: async () => {
          if (historyFails) throw new DiscordAPIError({ code: 50001, message: 'Missing Access' }, 50001, 403, 'GET', '/x', {});
          return new Map(
            history.map((h, i) => [
              String(i),
              { author: { id: h.authorId }, createdTimestamp: h.createdAt, content: h.content, embeds: h.titles.map((title) => ({ title })) },
            ]),
          );
        },
      },
    }),
  },
};

const recapDeps = () => ({
  client,
  clock,
  settingsOf: (g: string) => getGuildSettings(db, g),
  runsOn: (g: string, d: StageDay) => runsInWindow(db, g, periodWindow('day', d)),
  pingable: (ids: string[]) => pingableUsers(db, ids),
});

function scheduler() {
  const s = new RecapScheduler({
    clock,
    store: recapStore(db),
    listGuilds: () => listGuildSettings(db),
    postRecap: createPostRecap(recapDeps()),
    setTimeout: timers.set,
    clearTimeout: timers.clear,
    log: quiet,
  });
  schedulers.push(s);
  return s;
}

const bad502 = () => new HTTPError(502, 'Bad Gateway', 'POST', '/x', { files: undefined, body: undefined });
const connRefused = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
const recapRow = () => db.prepare('SELECT stage_day, posted_at, failed_at FROM recaps').all();

beforeEach(() => {
  clock = new FakeClock('2026-11-17T00:05:00Z');
  timers = new FakeTimers(clock);
  db = openDb(':memory:', clock);
  saveGuildSettings(db, 'g1', { channelId: 'c1' }, 0);
  submissionsFor(db, clock); // nothing else needed
  db.prepare("INSERT INTO users (user_id, created_at) VALUES ('u1', 0)").run();
  db.prepare(
    "INSERT INTO runs (guild_id, user_id, stage_day, time_ms, source, submitted_at) VALUES ('g1', 'u1', '2026-11-16', 60000, 'command', 0)",
  ).run();
  sent = [];
  history = [];
  sendFailures = [];
  historyFails = false;
  schedulers = [];
});

afterEach(() => {
  for (const s of schedulers) void s.stop();
  db.close();
});

describe('A1: which errors are certainly "not sent"', () => {
  it.each([
    ['ECONNREFUSED (wrapped by undici)', connRefused()],
    ['ENOTFOUND', Object.assign(new Error('getaddrinfo ENOTFOUND discord.com'), { code: 'ENOTFOUND' })],
    ['EAI_AGAIN', Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' })],
    ['a connect timeout', Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })],
    ['Missing Access (50001)', new DiscordAPIError({ code: 50001, message: 'Missing Access' }, 50001, 403, 'POST', '/x', {})],
  ])('%s: not sent (retried)', (_label, err) => {
    expect(isCertainlyNotSent(err)).toBe(true);
  });

  it.each([
    ['a request timeout (it may have arrived)', Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })],
    ['ECONNRESET mid-request', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })],
    ['HTTP 500', new HTTPError(500, 'Internal Server Error', 'POST', '/x', { files: undefined, body: undefined })],
    ['HTTP 504', new HTTPError(504, 'Gateway Timeout', 'POST', '/x', { files: undefined, body: undefined })],
    ['HTTP 502 (the edge may answer after the message was processed)', bad502()],
    ['HTTP 503', new HTTPError(503, 'Service Unavailable', 'POST', '/x', { files: undefined, body: undefined })],
    ['anything else', new Error('boom')],
  ])('%s: maybe sent (never retried)', (_label, err) => {
    expect(isCertainlyNotSent(err)).toBe(false);
  });

  it('sendToGuildChannel turns a not-sent send failure into RecapNotSentError, and rethrows the rest', async () => {
    sendFailures = [connRefused()];
    await expect(sendToGuildChannel(client, 'g1', 'c1', { content: 'x' })).rejects.toBeInstanceOf(RecapNotSentError);
    sendFailures = [Object.assign(new Error('aborted'), { name: 'AbortError' })];
    await expect(sendToGuildChannel(client, 'g1', 'c1', { content: 'x' })).rejects.not.toBeInstanceOf(RecapNotSentError);
  });
});

describe('A1: the scheduler retries a not-sent recap with backoff, and posts it once', () => {
  it('retries after 30 s, then 1 min, not 15 min later', async () => {
    expect(RETRY_DELAYS_MS.slice(0, 2)).toEqual([30_000, MINUTE]);
    sendFailures = [connRefused(), connRefused()];
    await scheduler().start();
    expect(sent).toEqual([]);
    await timers.elapse(30_000);
    expect(sent).toEqual([]); // second failure
    await timers.elapse(MINUTE);
    expect(sent).toHaveLength(1);
    expect(recapRow()).toEqual([{ stage_day: '2026-11-16', posted_at: clock.now(), failed_at: null }]);
    await timers.elapse(30 * MINUTE);
    expect(sent).toHaveLength(1);
  });

  it('a maybe-sent error is still marked failed and never retried', async () => {
    sendFailures = [Object.assign(new Error('aborted'), { name: 'AbortError' })];
    await scheduler().start();
    await timers.elapse(30 * MINUTE);
    expect(sent).toEqual([]);
    expect(recapRow()).toEqual([{ stage_day: '2026-11-16', posted_at: null, failed_at: expect.any(Number) }]);
  });
});

describe('A2: a claim left unfinished by a restart', () => {
  const claimAt = (msAgo: number) =>
    db.prepare("INSERT INTO recaps (guild_id, stage_day, claimed_at) VALUES ('g1', '2026-11-16', ?)").run(clock.now() - msAgo);

  it('is retried at start when the recap is not in the channel', async () => {
    claimAt(STALE_CLAIM_MS + 1);
    await scheduler().start();
    expect(sent).toHaveLength(1);
    expect(recapRow()).toEqual([{ stage_day: '2026-11-16', posted_at: clock.now(), failed_at: null }]);
  });

  it('is marked posted without sending when the bot already posted it (the restart came after the send)', async () => {
    claimAt(STALE_CLAIM_MS + 1);
    history = [{ authorId: BOT, createdAt: clock.now() - STALE_CLAIM_MS, content: '🏁 …', titles: ['🏁 Final standings · stage day 2026-11-16'] }];
    await scheduler().start();
    expect(sent).toEqual([]);
    expect(recapRow()).toEqual([{ stage_day: '2026-11-16', posted_at: clock.now(), failed_at: null }]);
  });

  it("doesn't count someone else's message, or the bot's older one", async () => {
    claimAt(STALE_CLAIM_MS + 1);
    history = [
      { authorId: 'someone', createdAt: clock.now() - MINUTE, content: '', titles: ['🏁 Final standings · stage day 2026-11-16'] },
      { authorId: BOT, createdAt: clock.now() - 2 * STALE_CLAIM_MS - MINUTE, content: '', titles: ['🏁 Final standings · stage day 2026-11-16'] },
    ];
    await scheduler().start();
    expect(sent).toHaveLength(1);
  });

  it("never posts when the channel history can't be read: marked failed instead (no double post)", async () => {
    claimAt(STALE_CLAIM_MS + 1);
    historyFails = true;
    await scheduler().start();
    await timers.elapse(30 * MINUTE);
    expect(sent).toEqual([]);
    expect(recapRow()).toEqual([{ stage_day: '2026-11-16', posted_at: null, failed_at: expect.any(Number) }]);
  });

  it('leaves a fresh claim alone (another process may be sending it right now)', async () => {
    claimAt(MINUTE);
    await scheduler().start();
    expect(sent).toEqual([]);
    expect(recapRow()).toEqual([{ stage_day: '2026-11-16', posted_at: null, failed_at: null }]);
  });

  it('applies to the nudge and weekly claim tables too (their stores list unfinished claims)', () => {
    for (const [store, table] of [
      [nudgeStore(db), 'nudges'],
      [weeklyStore(db), 'weekly_recaps'],
    ] as const) {
      db.prepare(`INSERT INTO ${table} (guild_id, stage_day, claimed_at) VALUES ('g1', '2026-11-16', ?)`).run(clock.now() - STALE_CLAIM_MS - 1);
      expect(store.unfinished(clock.now() - STALE_CLAIM_MS)).toEqual([{ guildId: 'g1', day: '2026-11-16', claimedAt: clock.now() - STALE_CLAIM_MS - 1 }]);
    }
  });
});

describe('A2: attempt messages left unfinished by a restart', () => {
  function watcher() {
    return new AttemptsDoneWatcher({
      client,
      clock,
      store: attemptsDoneStore(db),
      settingsOf: (g) => getGuildSettings(db, g),
      runsOn: (g, d) => runsInWindow(db, g, periodWindow('day', d)),
      setInterval: () => 0,
      clearInterval: () => {},
      log: quiet,
    });
  }

  beforeEach(() => {
    clock.set('2026-11-17T15:00:00Z');
    submissionsFor(db, clock).fromMessage({
      guildId: 'g1',
      channelId: 'c1',
      messageId: 'm1',
      userId: 'u1',
      content: ['🏁 RALLY52 #45', '⏱️ 1:08.000', '🟩🟩🟩🟩🟩', '🗺️ Snow • Sweden • Sunset • 17 turns • 2.1 km • attempt 3/3'].join('\n'),
      createdAt: clock.now() - 5 * MINUTE,
    });
    db.prepare("INSERT INTO attempts_done (guild_id, user_id, stage_day, attempt, claimed_at) VALUES ('g1', 'u1', '2026-11-17', 3, ?)").run(
      clock.now() - STALE_CLAIM_MS - 1,
    );
  });

  it('is posted at start when it is not in the channel', async () => {
    await watcher().start();
    expect(sent).toHaveLength(1);
    expect(String(sent[0]!.content)).toMatch(/^🏁 <@u1> finished today's stage/);
  });

  it('a 502 where it landed is found in the channel on the next check, not sent again', async () => {
    db.prepare('DELETE FROM attempts_done').run(); // a fresh final attempt, not a leftover claim
    sendFailures = [{ landed: true, err: bad502() }];
    const w = watcher();
    await w.check();
    expect(sent).toHaveLength(1);
    expect(db.prepare('SELECT posted_at, failed_at FROM attempts_done').get()).toEqual({ posted_at: null, failed_at: null });
    clock.advance(STALE_CLAIM_MS + 1_000);
    await w.check();
    expect(sent).toHaveLength(1);
    expect(db.prepare('SELECT posted_at FROM attempts_done').get()).toEqual({ posted_at: clock.now() });
  });

  it('is marked posted without sending when it is', async () => {
    history = [{ authorId: BOT, createdAt: clock.now() - STALE_CLAIM_MS, content: "🏁 <@u1> finished today's stage: …", titles: [] }];
    await watcher().start();
    expect(sent).toEqual([]);
    expect(db.prepare('SELECT posted_at FROM attempts_done').get()).toEqual({ posted_at: clock.now() });
  });
});

describe('A2: shutdown waits for a post in flight', () => {
  it('stop() resolves only after the running post finished and was recorded', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = new RecapScheduler({
      clock,
      store: recapStore(db),
      listGuilds: () => listGuildSettings(db),
      postRecap: async () => {
        await gate;
      },
      setTimeout: timers.set,
      clearTimeout: timers.clear,
      log: quiet,
    });
    void s.start();
    await new Promise((r) => setImmediate(r));
    let stopped = false;
    const stopping = s.stop().then(() => (stopped = true));
    await new Promise((r) => setImmediate(r));
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(recapRow()).toEqual([{ stage_day: '2026-11-16', posted_at: clock.now(), failed_at: null }]);
  });
});

describe('502/503: unconfirmed, retried only after checking the channel', () => {
  it('classifies 502/503 as unconfirmed, and nothing else', () => {
    expect(isUnconfirmed(bad502())).toBe(true);
    expect(isUnconfirmed(new HTTPError(503, 'x', 'POST', '/x', { files: undefined, body: undefined }))).toBe(true);
    expect(isUnconfirmed(new HTTPError(500, 'x', 'POST', '/x', { files: undefined, body: undefined }))).toBe(false);
    expect(isUnconfirmed(connRefused())).toBe(false);
  });

  it('a 502 where the message actually landed: found in the channel on retry, not sent again', async () => {
    sendFailures = [{ landed: true, err: bad502() }];
    await scheduler().start();
    expect(sent).toHaveLength(1); // the one that landed
    await timers.elapse(30 * MINUTE);
    expect(sent).toHaveLength(1);
    expect(recapRow()).toEqual([{ stage_day: '2026-11-16', posted_at: expect.any(Number), failed_at: null }]);
  });

  it('a 502 where it did not land: sent on the retry, once', async () => {
    sendFailures = [bad502()];
    await scheduler().start();
    expect(sent).toEqual([]);
    await timers.elapse(30 * MINUTE);
    expect(sent).toHaveLength(1);
    expect(recapRow()).toEqual([{ stage_day: '2026-11-16', posted_at: expect.any(Number), failed_at: null }]);
  });

  it('keeps the claim (so a restart still checks before resending), and never retries blind', async () => {
    sendFailures = [{ landed: true, err: bad502() }];
    const first = scheduler();
    await first.start();
    expect(recapRow()).toEqual([{ stage_day: '2026-11-16', posted_at: null, failed_at: null }]); // unfinished
    await first.stop();
    clock.advance(STALE_CLAIM_MS + 1);
    await scheduler().start(); // a new process
    expect(sent).toHaveLength(1);
    expect(recapRow()).toEqual([{ stage_day: '2026-11-16', posted_at: clock.now(), failed_at: null }]);
  });

  it("a 502 then unreadable history: marked failed, never resent", async () => {
    sendFailures = [bad502()];
    await scheduler().start();
    historyFails = true;
    await timers.elapse(30 * MINUTE);
    expect(sent).toEqual([]);
    expect(recapRow()).toEqual([{ stage_day: '2026-11-16', posted_at: null, failed_at: expect.any(Number) }]);
  });
});

describe('A3: client error listener', () => {
  it("logs client and shard errors instead of crashing (an EventEmitter 'error' with no listener throws)", () => {
    const fake = new EventEmitter();
    const logged: string[] = [];
    expect(() => fake.emit('error', new Error('boom'))).toThrow();
    attachClientSafety(fake, { error: (m: string) => logged.push(m), warn: (m: string) => logged.push(m) });
    expect(() => fake.emit('error', new Error('boom'))).not.toThrow();
    fake.emit('shardError', new Error('socket hang up'), 0);
    expect(logged).toEqual(['Discord client error: boom', 'Discord shard 0 error: socket hang up']);
  });
});
