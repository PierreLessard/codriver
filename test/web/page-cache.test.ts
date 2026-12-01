import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/core/clock.js';
import { openDb } from '../../src/db/db.js';
import { ensureGuild, saveGuildSettings } from '../../src/db/settings.js';
import { handleRequest, type WebResponse } from '../../src/web/app.js';
import { PAGE_CACHE_TTL_MS, PageCache } from '../../src/web/page-cache.js';

const GUILD = '111111111111111111';
const OTHER = '222222222222222222';
let clock: FakeClock;
let db: DatabaseSync;
let cache: PageCache<WebResponse>;
let queries: number;

/** The database, counting every statement prepared through it (each request's reads go through prepare). */
function counting(real: DatabaseSync): DatabaseSync {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          queries++;
          return target.prepare(sql);
        };
      }
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

function insertRun(userId: string, timeMs: number, guildId = GUILD) {
  db.prepare('INSERT OR IGNORE INTO users (user_id, created_at) VALUES (?, 0)').run(userId);
  db.prepare(
    `INSERT INTO runs (guild_id, user_id, stage_day, time_ms, source, submitted_at) VALUES (?, ?, ?, ?, 'command', ?)`,
  ).run(guildId, userId, new Date(clock.now()).toISOString().slice(0, 10), timeMs, clock.now());
}

const get = (path = `/g/${GUILD}`, method = 'GET') => {
  const before = queries;
  const res = handleRequest(method, path, { db: counting(db), clock, log: () => {}, pageCache: cache });
  return { ...res, queries: queries - before };
};

beforeEach(() => {
  clock = new FakeClock('2026-11-13T18:30:00Z');
  db = openDb(':memory:', clock);
  cache = new PageCache();
  queries = 0;
  saveGuildSettings(db, GUILD, { channelId: 'c1' }, 0);
  insertRun('u1', 90_000);
});

describe('web page cache', () => {
  it('a second request within the TTL is served from the cache without querying', () => {
    const first = get();
    expect(first.status).toBe(200);
    expect(first.queries).toBeGreaterThan(0);
    clock.advance(PAGE_CACHE_TTL_MS - 1);
    const second = get();
    expect(second.queries).toBe(0);
    expect(second.body).toBe(first.body);
    expect(second.headers).toEqual(first.headers);
  });

  it('expires after the TTL: a run added meanwhile shows up then, not before', () => {
    get();
    insertRun('u2', 80_000);
    clock.advance(30_000);
    expect(get().body).not.toContain('1:20.000');
    clock.advance(PAGE_CACHE_TTL_MS - 30_000);
    const fresh = get();
    expect(fresh.queries).toBeGreaterThan(0);
    expect(fresh.body).toContain('1:20.000');
  });

  it('never outlives the 00:00 UTC reset', () => {
    clock.set('2026-11-13T23:59:50Z');
    expect(get().body).toContain('Stage day 2026-11-13');
    clock.set('2026-11-14T00:00:01Z'); // 11 s later, well inside the TTL
    const after = get();
    expect(after.queries).toBeGreaterThan(0);
    expect(after.body).toContain('Stage day 2026-11-14');
  });

  it('re-renders when the clock goes back', () => {
    get();
    clock.advance(-1000);
    expect(get().queries).toBeGreaterThan(0);
  });

  it('caches per guild, and HEAD shares the GET entry', () => {
    ensureGuild(db, OTHER, 0);
    saveGuildSettings(db, OTHER, { channelId: 'c2' }, 0);
    insertRun('u3', 95_000, OTHER);
    const a = get();
    const b = get(`/g/${OTHER}`);
    expect(b.queries).toBeGreaterThan(0);
    expect(b.body).toContain('1:35.000');
    expect(a.body).not.toContain('1:35.000');
    expect(get(`/g/${GUILD}`, 'HEAD').queries).toBe(0);
    expect(cache.size).toBe(2);
  });

  it('does not cache a 404: a guild that runs /setup shows up right away', () => {
    const missing = '333333333333333333';
    expect(get(`/g/${missing}`).status).toBe(404);
    expect(cache.size).toBe(0);
    saveGuildSettings(db, missing, { channelId: 'c3' }, 0);
    expect(get(`/g/${missing}`).status).toBe(200);
  });

  it('without a cache every request queries (the default for handleRequest)', () => {
    const plain = () => {
      const before = queries;
      handleRequest('GET', `/g/${GUILD}`, { db: counting(db), clock, log: () => {} });
      return queries - before;
    };
    expect(plain()).toBeGreaterThan(0);
    expect(plain()).toBeGreaterThan(0);
  });
});
