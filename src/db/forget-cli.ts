/**
 * `npm run forget -- <userId> [--dry-run]`: delete everything Co-Driver stores about one Discord
 * user, in every server, for bot owners (players use `/forget-me`). Same function as the command.
 * Reads CODRIVER_DB (default ./data/codriver.db); no Discord token needed. Safe while the bot runs.
 */
import type { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { systemClock } from '../core/clock.js';
import { DEFAULT_DB_PATH, openDb } from './db.js';
import { forgetUser, isEmpty, userData, type UserData } from './forget.js';

const USAGE = 'Usage: npm run forget -- <discord user id> [--dry-run]';
const SNOWFLAKE = /^\d{1,25}$/;

function summary(d: UserData): string {
  return `${d.runs} time(s) with ${d.details} share detail row(s), ${d.names} saved name(s), in ${d.servers} server(s); account row: ${d.account ? 'yes' : 'no'}`;
}

/** The CLI without process globals, for tests. Returns the exit code. */
export function runForget(args: readonly string[], db: DatabaseSync, out: (line: string) => void): number {
  const dryRun = args.includes('--dry-run');
  const ids = args.filter((a) => a !== '--dry-run');
  if (ids.length !== 1 || !SNOWFLAKE.test(ids[0]!)) {
    out(USAGE);
    return 2;
  }
  const userId = ids[0]!;
  if (dryRun) {
    const d = userData(db, userId);
    out(isEmpty(d) ? `Nothing stored for ${userId}.` : `Would delete for ${userId}: ${summary(d)}`);
    return 0;
  }
  const d = forgetUser(db, userId);
  out(isEmpty(d) ? `Nothing stored for ${userId}. Nothing deleted.` : `Deleted for ${userId}: ${summary(d)}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const db = openDb(process.env.CODRIVER_DB?.trim() || DEFAULT_DB_PATH, systemClock);
  try {
    process.exitCode = runForget(process.argv.slice(2), db, (line) => console.log(line));
  } finally {
    db.close();
  }
}
