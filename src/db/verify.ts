import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backupFiles } from './backup.js';

/**
 * Self-checks for unattended production (deploy/codriver-backup.service).
 *
 * - `verifyNewestBackup`: open the newest backup the way a restore would (read-only), run the full
 *   `PRAGMA integrity_check`, check that `schema_migrations` is at the code's version, and read every
 *   table. "The backup ran" isn't enough: this checks the file is one you could restore from.
 * - `verifyLiveDatabase`: a `PRAGMA quick_check` on the live database, read-only.
 *
 * Results only ever contain counts, versions and SQLite's own messages: never any row data.
 */

/** Every table the migrations create (test/db/verify.test.ts keeps this in sync). */
export const KEY_TABLES = [
  'guilds',
  'users',
  'runs',
  'run_details',
  'member_names',
  'recaps',
  'nudges',
  'weekly_recaps',
  'attempts_done',
  'heartbeats',
  'board_clears',
  'board_clear_runs',
] as const;

export interface VerifyReport {
  ok: boolean;
  /** What was checked, e.g. the backup's file name. */
  target: string;
  problems: string[];
  /** schema_migrations' version, or null if it couldn't be read. */
  version: number | null;
  /** Row counts of KEY_TABLES that could be read. */
  rows: Partial<Record<(typeof KEY_TABLES)[number], number>>;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Check one database file. `check` is the integrity pragma: full for backups, quick for the live file. */
export function verifyDatabaseFile(
  path: string,
  opts: { requiredVersion: number; check: 'integrity_check' | 'quick_check'; target?: string },
): VerifyReport {
  const report: VerifyReport = { ok: false, target: opts.target ?? path, problems: [], version: null, rows: {} };
  if (!existsSync(path)) {
    report.problems.push('file not found');
    return report;
  }
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly: true });
  } catch (err) {
    report.problems.push(`can't open: ${message(err)}`);
    return report;
  }
  try {
    try {
      // integrity_check returns 'ok', or one row per problem (capped by SQLite at 100).
      const results = (db.prepare(`PRAGMA ${opts.check}`).all() as Record<string, unknown>[]).map((r) =>
        String(Object.values(r)[0]),
      );
      if (results.length !== 1 || results[0] !== 'ok') {
        const shown = results.slice(0, 3).join('; ');
        report.problems.push(`${opts.check} failed: ${shown}${results.length > 3 ? ` (+${results.length - 3} more)` : ''}`);
      }
    } catch (err) {
      report.problems.push(`${opts.check} failed: ${message(err)}`);
      return report; // a file SQLite can't even check won't answer the questions below
    }

    try {
      report.version = (db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null }).v ?? 0;
      if (report.version < opts.requiredVersion) {
        report.problems.push(`schema version ${report.version} is older than the code's ${opts.requiredVersion}`);
      } else if (report.version > opts.requiredVersion) {
        report.problems.push(`schema version ${report.version} is newer than the code's ${opts.requiredVersion}`);
      }
    } catch (err) {
      report.problems.push(`schema_migrations unreadable: ${message(err)}`);
    }

    for (const table of KEY_TABLES) {
      try {
        report.rows[table] = (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      } catch (err) {
        report.problems.push(`table ${table} unreadable: ${message(err)}`);
      }
    }
  } finally {
    db.close();
  }
  report.ok = report.problems.length === 0;
  return report;
}

/** Verify the newest finished backup in `dir`. No backup at all is a failure too. */
export function verifyNewestBackup(dir: string, requiredVersion: number): VerifyReport {
  let names: string[];
  try {
    names = backupFiles(readdirSync(dir));
  } catch (err) {
    return { ok: false, target: dir, problems: [`can't list backups: ${message(err)}`], version: null, rows: {} };
  }
  const newest = names.at(-1);
  if (!newest) return { ok: false, target: dir, problems: ['no backups found'], version: null, rows: {} };
  return verifyDatabaseFile(join(dir, newest), { requiredVersion, check: 'integrity_check', target: newest });
}

/** Check the live database: quick_check, read-only. */
export function verifyLiveDatabase(path: string, requiredVersion: number): VerifyReport {
  return verifyDatabaseFile(path, { requiredVersion, check: 'quick_check' });
}

/** One line for the journal: `OK …` or `FAILED …`. */
export function describeReport(kind: 'Backup' | 'Database', r: VerifyReport): string {
  if (!r.ok) return `${kind} check FAILED for ${r.target}: ${r.problems.join('; ')}`;
  const counts = `${r.rows.guilds ?? 0} servers, ${r.rows.users ?? 0} users, ${r.rows.runs ?? 0} runs`;
  return `${kind} check OK for ${r.target}: schema ${r.version}, ${kind === 'Backup' ? 'integrity' : 'quick'} check ok, ${counts}`;
}
