import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { startHeartbeat } from '../src/bot/heartbeat.js';
import { FakeClock } from '../src/core/clock.js';
import { botHeartbeat, HEARTBEAT_INTERVAL_MS, HEARTBEAT_STALE_MS } from '../src/core/health.js';
import { openDb } from '../src/db/db.js';
import { BOT_HEARTBEAT, readHeartbeat, writeHeartbeat } from '../src/db/heartbeat.js';
import { migrations } from '../src/db/migrations/index.js';
import { handleRequest } from '../src/web/app.js';

describe('botHeartbeat (core)', () => {
  it('is unknown with no beat, ok for up to three missed beats, then stale', () => {
    expect(HEARTBEAT_STALE_MS).toBe(3 * HEARTBEAT_INTERVAL_MS);
    expect(botHeartbeat(null, 1_000)).toEqual({ status: 'unknown', lastBeatSec: null });
    expect(botHeartbeat(1_000, 1_000 + 59_999)).toEqual({ status: 'ok', lastBeatSec: 59 });
    expect(botHeartbeat(0, HEARTBEAT_STALE_MS)).toEqual({ status: 'ok', lastBeatSec: 180 });
    expect(botHeartbeat(0, HEARTBEAT_STALE_MS + 1)).toEqual({ status: 'stale', lastBeatSec: 180 });
    expect(botHeartbeat(5_000, 1_000)).toEqual({ status: 'ok', lastBeatSec: 0 }); // clock skew: never negative
  });
});

describe('heartbeat store', () => {
  it('is one row per process, overwritten by each beat', () => {
    const db = openDb(':memory:', new FakeClock(0));
    expect(readHeartbeat(db, BOT_HEARTBEAT)).toBeNull();
    writeHeartbeat(db, BOT_HEARTBEAT, 1_000);
    writeHeartbeat(db, BOT_HEARTBEAT, 61_000);
    expect(readHeartbeat(db, BOT_HEARTBEAT)).toBe(61_000);
    expect(db.prepare('SELECT COUNT(*) AS n FROM heartbeats').get()).toEqual({ n: 1 });
  });

  it('reads null on a database from before the heartbeats table', () => {
    expect(readHeartbeat(new DatabaseSync(':memory:'), BOT_HEARTBEAT)).toBeNull();
  });
});

describe('startHeartbeat (bot)', () => {
  function run(opts: { connected?: () => boolean; write?: (at: number) => void } = {}) {
    const clock = new FakeClock('2026-11-17T12:00:00Z');
    const writes: number[] = [];
    const errors: unknown[] = [];
    let tick: (() => void) | null = null;
    let interval = 0;
    let cleared = false;
    const stop = startHeartbeat({
      clock,
      write: opts.write ?? ((at) => void writes.push(at)),
      isConnected: opts.connected ?? (() => true),
      setInterval: (fn, ms) => ((tick = fn), (interval = ms), 'handle'),
      clearInterval: (h) => void (cleared = h === 'handle'),
      log: { error: (...args: unknown[]) => void errors.push(args) },
    });
    const advance = () => {
      clock.advance(HEARTBEAT_INTERVAL_MS);
      tick!();
    };
    return { clock, writes, errors, advance, stop, interval: () => interval, cleared: () => cleared };
  }

  it('beats at once, then every minute, with one write each time', () => {
    const r = run();
    expect(r.interval()).toBe(HEARTBEAT_INTERVAL_MS);
    expect(r.writes).toEqual([Date.parse('2026-11-17T12:00:00Z')]);
    r.advance();
    r.advance();
    expect(r.writes).toEqual([0, 1, 2].map((i) => Date.parse('2026-11-17T12:00:00Z') + i * HEARTBEAT_INTERVAL_MS));
    r.stop();
    expect(r.cleared()).toBe(true);
  });

  it("doesn't beat while the gateway is disconnected, so an outage shows as stale", () => {
    let connected = false;
    const r = run({ connected: () => connected });
    r.advance();
    expect(r.writes).toEqual([]);
    connected = true;
    r.advance();
    expect(r.writes).toHaveLength(1);
  });

  it('logs a failing write once per streak, and keeps trying', () => {
    let fail = true;
    const r = run({
      write: () => {
        if (fail) throw new Error('database is locked');
      },
    });
    r.advance();
    r.advance();
    expect(r.errors).toHaveLength(1);
    fail = false;
    r.advance(); // recovers
    fail = true;
    r.advance();
    expect(r.errors).toHaveLength(2); // a new streak is logged again
  });
});

describe('web /healthz and /healthz/bot with the heartbeat', () => {
  const clock = new FakeClock('2026-11-17T12:00:00Z');
  const health = { version: '0.3.1', requiredSchema: migrations.length, startedAt: clock.now() };
  const db = openDb(':memory:', clock);
  const json = (path: string) => {
    const res = handleRequest('GET', path, { db, clock, health });
    return { status: res.status, body: JSON.parse(res.body) as Record<string, unknown>, headers: res.headers };
  };

  it('reports a fresh beat as ok on both paths', () => {
    writeHeartbeat(db, BOT_HEARTBEAT, clock.now() - 30_000);
    expect(json('/healthz')).toMatchObject({ status: 200, body: { ok: true, bot: { status: 'ok', lastBeatSec: 30 } } });
    const bot = json('/healthz/bot');
    expect(bot).toMatchObject({ status: 200, body: { ok: true, service: 'bot', status: 'ok', lastBeatSec: 30 } });
    expect(bot.headers['cache-control']).toBe('no-store');
    expect(bot.headers['content-security-policy']).toContain("default-src 'none'");
  });

  it("a stale bot is 503 on /healthz/bot, but doesn't fail web's own /healthz", () => {
    writeHeartbeat(db, BOT_HEARTBEAT, clock.now() - HEARTBEAT_STALE_MS - 1_000);
    expect(json('/healthz')).toMatchObject({ status: 200, body: { ok: true, bot: { status: 'stale' } } });
    expect(json('/healthz/bot')).toMatchObject({ status: 503, body: { ok: false, status: 'stale' } });
  });

  it('a bot that never beat is unknown and 503 on /healthz/bot; neither path is wired without health', () => {
    const fresh = openDb(':memory:', clock);
    const res = handleRequest('GET', '/healthz/bot', { db: fresh, clock, health });
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toEqual({ ok: false, service: 'bot', status: 'unknown', lastBeatSec: null });
    expect(handleRequest('GET', '/healthz/bot', { db: fresh, clock }).status).toBe(404);
  });
});
