import type { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../core/clock.js';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Apply every migration newer than the database's current version, each in its own transaction.
 * Safe when two connections (two processes starting at once) migrate the same file: each step takes
 * the write lock first (`BEGIN IMMEDIATE`, which waits on busy_timeout) and reads the version inside
 * it, so a migration another connection applied meanwhile is skipped, never run twice.
 * Returns the versions this call applied.
 */
export function migrate(db: DatabaseSync, migrations: readonly Migration[], clock: Clock): number[] {
  for (let i = 0; i < migrations.length; i++) {
    if (migrations[i]!.version !== i + 1) {
      throw new Error(`Migrations must be numbered 1..n in order; found ${migrations[i]!.version} at position ${i + 1}`);
    }
  }

  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT    NOT NULL,
    applied_at INTEGER NOT NULL
  ) STRICT`);
  const currentVersion = () => (db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null }).v ?? 0;

  const applied: number[] = [];
  for (;;) {
    db.exec('BEGIN IMMEDIATE');
    const current = currentVersion();
    if (current > migrations.length) {
      db.exec('ROLLBACK');
      throw new Error(`Database is at version ${current}, newer than this code knows (${migrations.length}).`);
    }
    const m = migrations[current];
    if (!m) {
      db.exec('COMMIT');
      return applied;
    }
    try {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(m.version, m.name, clock.now());
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw new Error(`Migration ${m.version} (${m.name}) failed: ${(err as Error).message}`, { cause: err });
    }
    applied.push(m.version);
  }
}
