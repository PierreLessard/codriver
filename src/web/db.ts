import { DatabaseSync } from 'node:sqlite';

/**
 * Open the bot's database read-only for the web page. The bot owns the schema and its migrations,
 * so this refuses a database that is older than the code (start the bot once to migrate it).
 */
export function openReadOnlyDb(path: string, requiredVersion: number): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON'); // second guard on top of the read-only open
    db.exec('PRAGMA busy_timeout = 5000');
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
    const version = hasTable
      ? ((db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null }).v ?? 0)
      : 0;
    if (version < requiredVersion) {
      throw new Error(
        `Database ${path} is at schema version ${version}, but the web page needs ${requiredVersion}. ` +
          'Start the bot once (npm run dev) so it applies the migrations, then start the web page again.',
      );
    }
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}
