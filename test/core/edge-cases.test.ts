import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { submissionsFor } from '../../src/bot/submissions.js';
import { FakeClock, toStageDay } from '../../src/core/clock.js';
import { periodWindow } from '../../src/core/standings.js';
import type { Submissions } from '../../src/core/submit.js';
import { pendingAttempts } from '../../src/core/attempts-done.js';
import { attemptsDoneStore } from '../../src/db/attempts-done.js';
import { openDb } from '../../src/db/db.js';
import { forgetUser } from '../../src/db/forget.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { migrate } from '../../src/db/migrate.js';
import { getGuildSettings, saveGuildSettings } from '../../src/db/settings.js';

const S44 = readFileSync(join(import.meta.dirname, '../fixtures/share/44-attempt1-with-chat.txt'), 'utf8'); // 1:27.964, attempt 1/3
const share = (time: string, attempt = 1) => S44.replace('1:27.964', time).replace('attempt 1/3', `attempt ${attempt}/3`);
const DAY = toStageDay('2026-11-15');

let clock: FakeClock;
let db: DatabaseSync;
let subs: Submissions;
beforeEach(() => {
  clock = new FakeClock('2026-11-15T15:00:00Z');
  db = openDb(':memory:', clock);
  subs = submissionsFor(db, clock);
});
afterEach(() => db.close());

const setUp = () => saveGuildSettings(db, 'g1', { channelId: 'c1' }, 0);
const runs = (guildId = 'g1') => runsInWindow(db, guildId, periodWindow('day', DAY));
const msg = (id: string, content: string) => {
  clock.advance(1000);
  return { guildId: 'g1', channelId: 'c1', messageId: id, userId: 'u1', content, createdAt: clock.now() };
};
const paste = (id: string, time: string, userId: string) => subs.fromMessage({ ...msg(id, share(time, 3)), userId });

// ---------------------------------------------------------------------------------------------

describe('/time in a guild without /setup', () => {
  it('is recorded, with no channel configured', () => {
    expect(subs.fromCommand('g1', 'u1', '1:23.456').ok).toBe(true);
    expect(runs().map((r) => [r.timeMs, r.source])).toEqual([[83_456, 'command']]);
    expect(getGuildSettings(db, 'g1')?.channelId ?? null).toBeNull();
  });

  it('counts once /setup runs later', () => {
    subs.fromCommand('g1', 'u1', '1:23.456');
    setUp();
    expect(runs()).toHaveLength(1);
    expect(subs.fromCommand('g1', 'u1', '1:22.000').ok).toBe(true);
    expect(runs().map((r) => r.timeMs).sort()).toEqual([82_000, 83_456]);
  });
});

// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------

describe('forgetUser removes attempts_done rows', () => {
  beforeEach(setUp);

  it("deletes the user's claims and keeps other users'", () => {
    const store = attemptsDoneStore(db);
    paste('m1', '1:29.000', 'u1');
    paste('m2', '1:30.000', 'u2');
    for (const p of pendingAttempts(store, 0)) {
      store.claim(p, clock.now());
      store.markPosted(p, clock.now());
    }
    const claims = (userId: string) => Number((db.prepare('SELECT COUNT(*) AS n FROM attempts_done WHERE user_id = ?').get(userId) as { n: number }).n);
    expect(claims('u1')).toBe(1);
    expect(claims('u2')).toBe(1);

    forgetUser(db, 'u1');
    expect(claims('u1')).toBe(0);
    expect(claims('u2')).toBe(1);
    paste('m3', '1:28.000', 'u1');
    expect(pendingAttempts(store, 0).map((p) => [p.userId, p.attempt])).toEqual([['u1', 3]]);
  });
});

// ---------------------------------------------------------------------------------------------

describe('migrate with two connections racing', () => {
  const migrations = [1, 2, 3, 4].map((version) => ({ version, name: `m${version}`, sql: `CREATE TABLE t${version} (a TEXT) STRICT;` }));
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'codriver-migrate-race-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function open(path: string) {
    const c = new DatabaseSync(path);
    c.exec('PRAGMA journal_mode = WAL');
    c.exec('PRAGMA busy_timeout = 5000');
    return c;
  }

  it('one after the other: the second applies nothing', () => {
    const path = join(dir, 'seq.db');
    const a = open(path);
    const b = open(path);
    expect(migrate(a, migrations, clock)).toHaveLength(migrations.length);
    expect(migrate(b, migrations, clock)).toEqual([]);
    a.close();
    b.close();
  });

  /**
   * B is a real connection, except that just before its `nth` transaction starts, connection A runs
   * `migrate` with `aMigrations`: the interleavings of two processes starting at once on one file.
   */
  function raceB(path: string, nth: number, aMigrations: typeof migrations) {
    const a = open(path);
    const real = open(path);
    let begins = 0;
    const b = new Proxy(real, {
      get(target, prop) {
        if (prop === 'exec') {
          return (sql: string) => {
            if (/^\s*BEGIN/i.test(sql) && ++begins === nth) migrate(a, aMigrations, clock);
            return target.exec(sql);
          };
        }
        const v = Reflect.get(target, prop, target) as unknown;
        return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(target) : v;
      },
    });
    const versions = () => real.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map((r) => r.version);
    return { b, versions, close: () => (a.close(), real.close()) };
  }

  const all = migrations.map((m) => m.version);

  it.each([
    ['A migrates everything before B starts', 1, migrations, []],
    ['A applies the first 3 before B starts', 1, migrations.slice(0, 3), all.slice(3)],
    ['A applies the rest after B applied 2', 3, migrations, all.slice(0, 2)],
  ])('%s: B applies only what is left, and nothing runs twice', (_name, nth, aMigrations, bApplies) => {
    const r = raceB(join(dir, `race-${nth}-${aMigrations.length}.db`), nth, aMigrations);
    try {
      expect(migrate(r.b, migrations, clock)).toEqual(bApplies);
      expect(r.versions()).toEqual(all);
    } finally {
      r.close();
    }
  });

  it('a newer database is refused inside the lock, and the lock is released', () => {
    const path = join(dir, 'newer.db');
    const a = open(path);
    migrate(a, migrations, clock);
    a.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, 0)').run(migrations.length + 1, 'future');
    const b = open(path);
    expect(() => migrate(b, migrations, clock)).toThrow(/newer than this code knows/);
    expect(() => a.exec('BEGIN IMMEDIATE; COMMIT')).not.toThrow(); // B didn't leave the write lock held
    a.close();
    b.close();
  });
});
