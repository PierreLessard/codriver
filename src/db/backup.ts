import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import type { Clock } from '../core/clock.js';

/**
 * Online SQLite backups for production (deploy/codriver-backup.timer runs it nightly).
 *
 * Uses node:sqlite's backup API, which copies page by page without blocking the bot's writes.
 * Each run writes `codriver-<UTC timestamp>.db`: first to a `.partial` file, switched from WAL to
 * a rollback journal (so each backup is one self-contained file, with no -wal/-shm beside it),
 * checked with `PRAGMA quick_check`, then renamed, so a crash never leaves a half-written file that looks
 * like a backup. Then only the newest `keep` backups are kept. Other files in the directory are
 * never touched.
 */

const NAME_RE = /^codriver-\d{8}T\d{6}Z\.db$/;
/** A backup's in-progress file, with SQLite's side files: only names this module writes. */
const PARTIAL_RE = /^codriver-\d{8}T\d{6}Z\.db\.partial(-wal|-shm|-journal)?$/;
/** `.partial` files older than this are leftovers of a crashed run (a backup takes seconds). */
export const STALE_PARTIAL_MS = 60 * 60_000;

/**
 * Remove `.partial` files a crashed backup left behind: each is a full copy of the
 * database, which would also outlive /forget-me. Only our own name pattern, and only when older
 * than STALE_PARTIAL_MS, so a run in progress elsewhere is never touched. Returns the names removed.
 */
export function removeStalePartials(dir: string, now: number): string[] {
  const removed: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!PARTIAL_RE.test(name)) continue;
    const path = join(dir, name);
    if (now - statSync(path).mtimeMs <= STALE_PARTIAL_MS) continue;
    rmSync(path, { force: true });
    removed.push(name);
  }
  return removed;
}

/** `codriver-20261114T033000Z.db`. Sorts chronologically as a string. */
export function backupFileName(now: number): string {
  const iso = new Date(now).toISOString(); // 2026-11-14T03:30:00.000Z
  return `codriver-${iso.slice(0, 19).replace(/[-:]/g, '')}Z.db`;
}

/** The finished backups among a directory's files, oldest first (`.partial` files never match). */
export function backupFiles(fileNames: readonly string[]): string[] {
  return fileNames.filter((n) => NAME_RE.test(n)).sort();
}

/** Of the files in a backup directory, the backups to delete so that the newest `keep` remain. */
export function backupsToPrune(fileNames: readonly string[], keep: number): string[] {
  if (!Number.isInteger(keep) || keep < 1) throw new RangeError(`keep must be a positive integer, got ${keep}`);
  const backups = backupFiles(fileNames);
  return backups.slice(0, Math.max(0, backups.length - keep));
}

function removePartial(partial: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(`${partial}${suffix}`, { force: true });
}

export interface BackupResult {
  /** Full path of the new backup. */
  file: string;
  /** File names removed by pruning. */
  pruned: string[];
}

export async function backupDatabase(opts: { dbPath: string; dir: string; keep: number; clock: Clock }): Promise<BackupResult> {
  backupsToPrune([], opts.keep); // validate keep before doing any work
  mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
  removeStalePartials(opts.dir, opts.clock.now());
  const name = backupFileName(opts.clock.now());
  const file = join(opts.dir, name);
  const partial = `${file}.partial`;

  const source = new DatabaseSync(opts.dbPath, { readOnly: true });
  try {
    await backup(source, partial);
  } catch (err) {
    removePartial(partial);
    throw err;
  } finally {
    source.close();
  }

  let check: string;
  try {
    const copy = new DatabaseSync(partial);
    try {
      copy.exec('PRAGMA journal_mode = DELETE');
      check = String((copy.prepare('PRAGMA quick_check').get() as Record<string, unknown>)['quick_check']);
    } finally {
      copy.close();
    }
  } catch (err) {
    removePartial(partial);
    throw err;
  }
  if (check !== 'ok') {
    removePartial(partial);
    throw new Error(`Backup failed its integrity check: ${check}`);
  }
  renameSync(partial, file);

  const pruned = backupsToPrune(readdirSync(opts.dir), opts.keep);
  for (const old of pruned) rmSync(join(opts.dir, old));
  return { file, pruned };
}
