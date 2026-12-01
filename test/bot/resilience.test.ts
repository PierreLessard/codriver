// Gateway watching, partial-edit fetches, and guilds the bot left.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { DiscordAPIError } from 'discord.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { GATEWAY_DOWN_LIMIT_MS, joinedOnly, watchGateway } from '../../src/bot/gateway-watch.js';
import { sendToGuildChannel } from '../../src/bot/recap.js';
import { RecapScheduler } from '../../src/bot/scheduler.js';
import {
  handleMessageCreate,
  handleMessageUpdateEvent,
  submissionsFor,
  type ChatMessage,
  type UpdatedMessage,
} from '../../src/bot/submissions.js';
import { FakeClock } from '../../src/core/clock.js';
import { GuildGoneError, RecapNotSentError } from '../../src/core/schedule.js';
import type { StageDay } from '../../src/core/types.js';
import { openDb } from '../../src/db/db.js';
import { recapStore } from '../../src/db/recaps.js';
import { listGuildSettings, saveGuildSettings } from '../../src/db/settings.js';
import { FakeTimers } from '../helpers/fake-timers.js';

const S43 = readFileSync(join(import.meta.dirname, '../fixtures/share/43-attempt3-no-pb.txt'), 'utf8');
const quiet = { log: () => {}, warn: () => {}, error: () => {} };

// ---------------------------------------------------------------------------------------------
// A4: the gateway

describe('watchGateway (A4)', () => {
  function setup() {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const client = { on: (event: string, fn: (...args: unknown[]) => void) => void handlers.set(event, fn) };
    const exits: number[] = [];
    const lines: string[] = [];
    const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
    watchGateway(client, {
      exit: (code) => void exits.push(code),
      setTimeout: (fn, ms) => {
        const t = { fn, ms, cleared: false };
        timers.push(t);
        return t;
      },
      clearTimeout: (h) => void ((h as { cleared: boolean }).cleared = true),
      log: { warn: (m) => void lines.push(`warn ${m}`), error: (m) => void lines.push(`error ${m}`) },
    });
    const emit = (event: string, ...args: unknown[]) => handlers.get(event)!(...args);
    return { emit, exits, lines, timers };
  }

  it('exits non-zero at once when the session is invalidated', () => {
    const g = setup();
    g.emit('invalidated');
    expect(g.exits).toEqual([1]);
    expect(g.lines).toEqual(['error Discord session invalidated: exiting to be restarted']);
  });

  it('logs a disconnect and exits non-zero if the gateway is still down after the limit', () => {
    const g = setup();
    g.emit('shardDisconnect', { code: 4000 }, 0);
    g.emit('shardReconnecting', 0); // one timer, not two
    expect(g.timers).toHaveLength(1);
    expect(g.timers[0]!.ms).toBe(GATEWAY_DOWN_LIMIT_MS);
    expect(g.lines).toEqual(['warn Discord shard 0 disconnected (close code 4000)', 'warn Discord shard 0 reconnecting']);
    g.timers[0]!.fn();
    expect(g.exits).toEqual([1]);
    expect(g.lines.at(-1)).toBe('error Discord gateway down for more than 10 min: exiting to be restarted');
  });

  it('cancels the countdown when the gateway resumes or is ready again', () => {
    for (const back of ['shardResume', 'shardReady']) {
      const g = setup();
      g.emit('shardReconnecting', 0);
      g.emit(back, 0);
      expect(g.timers[0]!.cleared).toBe(true);
      expect(g.exits).toEqual([]);
      g.emit('shardDisconnect', {}, 0); // a later outage starts a fresh countdown
      expect(g.timers).toHaveLength(2);
    }
  });

  it('logs a guild removal by id only, and keeps going', () => {
    const g = setup();
    g.emit('guildDelete', { id: '123456789012345678', name: 'Secret server' });
    expect(g.lines).toEqual(['warn Removed from guild 123456789012345678: its data is kept, and nothing more is posted there']);
    expect(g.exits).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// A5: partial edits

describe('handleMessageUpdateEvent (A5)', () => {
  let clock: FakeClock;
  let db: DatabaseSync;
  let logs: string[];
  const log = (m: string, err?: unknown) => void logs.push(err === undefined ? m : `${m} <<${String(err)}>>`);

  beforeEach(() => {
    clock = new FakeClock('2026-11-13T18:00:00Z');
    db = openDb(':memory:', clock);
    saveGuildSettings(db, 'g1', { channelId: 'rally' }, 0);
    logs = [];
  });

  const full = (id: string, channelId: string, content: string): ChatMessage => ({
    id,
    guildId: 'g1',
    channelId,
    createdTimestamp: clock.now(),
    content,
    author: { id: 'u1', bot: false },
    webhookId: null,
    react: async () => {},
    reactions: { resolve: () => null },
  });

  function partial(id: string, channelId: string, guildId: string | null = 'g1', fail = false) {
    let fetches = 0;
    const message: UpdatedMessage = {
      id,
      guildId,
      channelId,
      partial: true,
      fetch: async () => {
        fetches++;
        if (fail) throw new Error('Unknown Message');
        return full(id, channelId, S43);
      },
    };
    return { message, fetches: () => fetches };
  }

  it("doesn't fetch an uncached message outside the watched channel, or in a DM", async () => {
    const subs = submissionsFor(db, clock);
    const elsewhere = partial('m9', 'general');
    const dm = partial('m10', 'rally', null);
    await handleMessageUpdateEvent(elsewhere.message, subs, log);
    await handleMessageUpdateEvent(dm.message, subs, log);
    expect([elsewhere.fetches(), dm.fetches()]).toEqual([0, 0]);
  });

  it('fetches and applies an uncached edit in the watched channel', async () => {
    const subs = submissionsFor(db, clock);
    const p = partial('m1', 'rally');
    await handleMessageUpdateEvent(p.message, subs, log);
    expect(p.fetches()).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE message_id = ?').get('m1')).toEqual({ n: 1 });
  });

  it('still follows an already recorded message after /setup moved the channel', async () => {
    const subs = submissionsFor(db, clock);
    await handleMessageCreate(full('m2', 'rally', S43), subs, log);
    saveGuildSettings(db, 'g1', { channelId: 'new-rally' }, 0);
    const p = partial('m2', 'rally');
    await handleMessageUpdateEvent(p.message, subs, log);
    expect(p.fetches()).toBe(1);
  });

  it('logs a failed fetch as one line, without the error object', async () => {
    const subs = submissionsFor(db, clock);
    await handleMessageUpdateEvent(partial('m3', 'rally', 'g1', true).message, subs, log);
    expect(logs).toEqual(['Could not fetch edited message m3: Unknown Message']);
  });

  it('applies a cached (non-partial) edit without fetching, as before', async () => {
    const subs = submissionsFor(db, clock);
    await handleMessageUpdateEvent({ ...full('m4', 'rally', S43), partial: false } as ChatMessage, subs, log);
    expect(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE message_id = ?').get('m4')).toEqual({ n: 1 });
  });
});

// ---------------------------------------------------------------------------------------------
// A6: guilds the bot left

describe('a guild the bot was removed from (A6)', () => {
  const unknownGuild = () => new DiscordAPIError({ code: 10004, message: 'Unknown Guild' }, 10004, 404, 'GET', '/channels/c1', {});
  const missingAccess = () => new DiscordAPIError({ code: 50001, message: 'Missing Access' }, 50001, 403, 'GET', '/channels/c1', {});

  it('stops before any API call when the bot is no longer in the guild: final, not "not sent"', async () => {
    let fetches = 0;
    const client = { channels: { fetch: async () => (fetches++, null) }, guilds: { cache: { has: () => false } } };
    await expect(sendToGuildChannel(client, 'g1', 'c1', { content: 'x' })).rejects.toBeInstanceOf(GuildGoneError);
    expect(fetches).toBe(0);
  });

  it('treats Unknown Guild as final, but missing access in a guild it is still in as retryable', async () => {
    const inGuild = { has: () => true };
    const gone = { channels: { fetch: () => Promise.reject(unknownGuild()) }, guilds: { cache: inGuild } };
    await expect(sendToGuildChannel(gone, 'g1', 'c1', { content: 'x' })).rejects.toBeInstanceOf(GuildGoneError);
    const noAccess = { channels: { fetch: () => Promise.reject(missingAccess()) }, guilds: { cache: inGuild } };
    await expect(sendToGuildChannel(noAccess, 'g1', 'c1', { content: 'x' })).rejects.toBeInstanceOf(RecapNotSentError);
  });

  it('joinedOnly keeps only guilds the bot is in, data untouched', () => {
    expect(joinedOnly([{ guildId: 'a' }, { guildId: 'b' }], (id) => id === 'b')).toEqual([{ guildId: 'b' }]);
  });

  it('the scheduler skips a left guild, and a GuildGoneError is marked failed once, never retried', async () => {
    const clock = new FakeClock('2026-11-13T12:00:00Z');
    const db = openDb(':memory:', clock);
    for (const g of ['left', 'stays']) saveGuildSettings(db, g, { channelId: 'c' }, 0);
    let inGuilds = new Set(['left', 'stays']);
    const posts: string[] = [];
    const timers = new FakeTimers(clock);
    const s = new RecapScheduler({
      clock,
      store: recapStore(db),
      listGuilds: () => joinedOnly(listGuildSettings(db), (id) => inGuilds.has(id)),
      postRecap: async (g: string, d: StageDay) => {
        if (g === 'left') throw new GuildGoneError('the bot is no longer in guild left');
        posts.push(`${g} ${d}`);
      },
      setTimeout: timers.set,
      clearTimeout: timers.clear,
      log: quiet,
    });
    await s.start(); // yesterday's recap: 'left' fails for good, 'stays' posts
    expect(posts).toEqual(['stays 2026-11-12']);
    expect(db.prepare("SELECT stage_day, posted_at IS NULL AS unposted, failed_at IS NOT NULL AS failed FROM recaps WHERE guild_id = 'left'").all()).toEqual([
      { stage_day: '2026-11-12', unposted: 1, failed: 1 },
    ]);
    inGuilds = new Set(['stays']); // removed for real now: not even claimed any more
    await timers.elapse(13 * 3_600_000);
    expect(posts).toEqual(['stays 2026-11-12', 'stays 2026-11-13']);
    expect(db.prepare("SELECT COUNT(*) AS n FROM recaps WHERE guild_id = 'left'").get()).toEqual({ n: 1 });
    expect(listGuildSettings(db).map((g) => g.guildId)).toContain('left'); // data kept
    await s.stop();
  });
});
