import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/core/clock.js';
import { openDb } from '../../src/db/db.js';
import { migrate, type Migration } from '../../src/db/migrate.js';
import { migrations } from '../../src/db/migrations/index.js';

const clock = new FakeClock('2026-11-13T12:00:00Z');

function tables(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map(
    (r) => r.name,
  );
}

describe('migrations', () => {
  it('creates the schema and records the version', () => {
    const db = openDb(':memory:', clock);
    expect(tables(db)).toEqual([
      'attempts_done',
      'board_clear_runs',
      'board_clears',
      'guilds',
      'heartbeats',
      'member_names',
      'nudges',
      'recaps',
      'run_details',
      'runs',
      'schema_migrations',
      'users',
      'weekly_recaps',
    ]);
    expect(db.prepare('SELECT version, name, applied_at FROM schema_migrations').all()).toEqual([
      { version: 1, name: 'initial schema', applied_at: clock.now() },
    ]);
  });

  it('callouts are off by default, and only 0 or 1', () => {
    const db = openDb(':memory:', clock);
    db.prepare("INSERT INTO guilds (guild_id, created_at) VALUES ('g1', 0)").run();
    expect(db.prepare('SELECT callouts_enabled FROM guilds').get()).toEqual({ callouts_enabled: 0 });
    expect(() => db.prepare("UPDATE guilds SET callouts_enabled = 2 WHERE guild_id = 'g1'").run()).toThrow(/CHECK/);
  });

  it('is idempotent', () => {
    const db = new DatabaseSync(':memory:');
    expect(migrate(db, migrations, clock)).toEqual(migrations.map((m) => m.version));
    expect(migrate(db, migrations, clock)).toEqual([]);
  });

  it('rolls back a failing migration and leaves the version unchanged', () => {
    const db = new DatabaseSync(':memory:');
    const n = migrations.length;
    const broken: Migration[] = [...migrations, { version: n + 1, name: 'broken', sql: 'CREATE TABLE x (a); NOT SQL' }];
    expect(() => migrate(db, broken, clock)).toThrow(new RegExp(`Migration ${n + 1} \\(broken\\) failed`));
    expect(tables(db)).not.toContain('x');
    expect((db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v).toBe(n);
  });

  it('refuses out-of-order migrations and a database newer than the code', () => {
    const db = new DatabaseSync(':memory:');
    expect(() => migrate(db, [{ version: 2, name: 'x', sql: '' }], clock)).toThrow(/numbered 1..n/);
    migrate(db, migrations, clock);
    expect(() => migrate(db, [], clock)).toThrow(/newer than this code/);
  });

  it('enforces constraints on runs', () => {
    const db = openDb(':memory:', clock);
    db.prepare('INSERT INTO guilds (guild_id, created_at) VALUES (?, ?)').run('g1', clock.now());
    db.prepare('INSERT INTO users (user_id, created_at) VALUES (?, ?)').run('u1', clock.now());
    const insert = db.prepare(
      'INSERT INTO runs (guild_id, user_id, stage_day, time_ms, source, submitted_at) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insert.run('g1', 'u1', '2026-11-13', 83_456, 'command', clock.now());
    expect(() => insert.run('g1', 'u1', '2026-11-13', 0, 'command', clock.now())).toThrow();
    expect(() => insert.run('g1', 'u1', '13/11/2026', 1, 'command', clock.now())).toThrow();
    expect(() => insert.run('g1', 'u1', '2026-11-13', 1, 'scraped', clock.now())).toThrow();
    expect(() => insert.run('g1', 'u1', '2026-11-13', 1.5, 'command', clock.now())).toThrow();
    expect(() => insert.run('nope', 'u1', '2026-11-13', 1, 'command', clock.now())).toThrow(/FOREIGN KEY/);

    const g = db.prepare('SELECT recap_delay_minutes, nudges_enabled FROM guilds').get();
    expect(g).toEqual({ recap_delay_minutes: 5, nudges_enabled: 0 });
    expect(db.prepare('SELECT pings_enabled FROM users').get()).toEqual({ pings_enabled: 1 });
  });

  it('allows one recap claim per guild and stage day', () => {
    const db = openDb(':memory:', clock);
    db.prepare('INSERT INTO guilds (guild_id, created_at) VALUES (?, ?)').run('g1', clock.now());
    const claim = db.prepare('INSERT INTO recaps (guild_id, stage_day, claimed_at) VALUES (?, ?, ?)');
    claim.run('g1', '2026-11-13', clock.now());
    claim.run('g1', '2026-11-14', clock.now());
    expect(() => claim.run('g1', '2026-11-13', clock.now())).toThrow(/UNIQUE/);
    expect(() => claim.run('nope', '2026-11-13', clock.now())).toThrow(/FOREIGN KEY/);
    expect(() => claim.run('g1', 'yesterday', clock.now())).toThrow();
  });
});
