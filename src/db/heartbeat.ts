import type { DatabaseSync } from 'node:sqlite';

/** Heartbeats: one row per process, overwritten each beat. */

export const BOT_HEARTBEAT = 'bot';

/** One UPSERT: the whole cost of a beat. */
export function writeHeartbeat(db: DatabaseSync, name: string, at: number): void {
  db.prepare(
    'INSERT INTO heartbeats (name, beat_at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET beat_at = excluded.beat_at',
  ).run(name, at);
}

/** The last beat in epoch ms, or null if there is none yet (or no heartbeats table on an older schema). */
export function readHeartbeat(db: DatabaseSync, name: string): number | null {
  try {
    const row = db.prepare('SELECT beat_at FROM heartbeats WHERE name = ?').get(name) as { beat_at: number } | undefined;
    return row?.beat_at ?? null;
  } catch {
    return null;
  }
}
