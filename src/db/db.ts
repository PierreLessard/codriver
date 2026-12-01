import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Clock } from '../core/clock.js';
import { migrate } from './migrate.js';
import { migrations } from './migrations/index.js';

export const DEFAULT_DB_PATH = './data/codriver.db';

/** Open (creating if needed) the SQLite database and bring it to the latest schema. */
export function openDb(path: string, clock: Clock): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON');
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db, migrations, clock);
  return db;
}

/** The schema version of an open database (0 if it was never migrated), or null if it can't be read. */
export function schemaVersionOf(db: DatabaseSync): number | null {
  try {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
    if (!hasTable) return 0;
    return (db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null }).v ?? 0;
  } catch {
    return null;
  }
}

/** Open the file read-only just to read its schema version (for /healthz); null if missing or unreadable. */
export function probeSchemaVersion(path: string): number | null {
  if (path !== ':memory:' && !existsSync(path)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    return schemaVersionOf(db);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

