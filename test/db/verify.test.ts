import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/core/clock.js';
import { backupDatabase } from '../../src/db/backup.js';
import { openDb } from '../../src/db/db.js';
import { migrate } from '../../src/db/migrate.js';
import { migrations } from '../../src/db/migrations/index.js';
import { rememberMemberName } from '../../src/db/settings.js';
import { runVerify } from '../../src/db/verify-cli.js';
import { KEY_TABLES, verifyDatabaseFile, verifyLiveDatabase, verifyNewestBackup } from '../../src/db/verify.js';

// Real files (a read-only open and a backup need them), in a fresh temp directory per test.
// Nothing here touches data/codriver.db.
const N = migrations.length;
let dir: string;
let clock: FakeClock;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codriver-verify-'));
  clock = new FakeClock('2026-11-15T03:30:00Z');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A migrated database with some rows, big enough to span many pages. */
function liveDb(path = join(dir, 'live.db')): string {
  const db = openDb(path, clock);
  rememberMemberName(db, 'g1', 'u1', 'SecretDisplayName', 0);
  const insert = db.prepare(
    "INSERT INTO runs (guild_id, user_id, stage_day, time_ms, source, submitted_at) VALUES ('g1', 'u1', '2026-11-14', ?, 'command', 0)",
  );
  db.exec('BEGIN');
  for (let i = 1; i <= 2000; i++) insert.run(60_000 + i);
  db.exec('COMMIT');
  db.close();
  return path;
}

async function makeBackup(at: string): Promise<string> {
  clock.set(at);
  return (await backupDatabase({ dbPath: liveDb(), dir: join(dir, 'backups'), keep: 14, clock })).file;
}

describe('KEY_TABLES', () => {
  it('lists every table the migrations create', () => {
    const db = openDb(':memory:', clock);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'schema_migrations'").all() as {
      name: string;
    }[]).map((t) => t.name);
    expect([...KEY_TABLES].sort()).toEqual(tables.sort());
  });
});

describe('verifyNewestBackup', () => {
  it('passes a good backup and reports counts only', async () => {
    const file = await makeBackup('2026-11-15T03:30:00Z');
    const r = verifyNewestBackup(join(dir, 'backups'), N);
    expect(r).toMatchObject({ ok: true, problems: [], version: N, target: 'codriver-20261115T033000Z.db' });
    expect(r.rows).toMatchObject({ guilds: 1, users: 1, runs: 2000, member_names: 1 });
    expect(file.endsWith(r.target)).toBe(true);
  });

  it('fails when there is no backup, or no directory', () => {
    expect(verifyNewestBackup(dir, N)).toMatchObject({ ok: false, problems: ['no backups found'] });
    expect(verifyNewestBackup(join(dir, 'nope'), N).problems[0]).toMatch(/can't list backups/);
  });

  it('checks only the newest backup, and ignores .partial files', async () => {
    await makeBackup('2026-11-14T03:30:00Z');
    writeFileSync(join(dir, 'backups', 'codriver-20261115T033000Z.db'), 'not a database');
    writeFileSync(join(dir, 'backups', 'codriver-20261116T033000Z.db.partial'), 'half written');
    const r = verifyNewestBackup(join(dir, 'backups'), N);
    expect(r.ok).toBe(false);
    expect(r.target).toBe('codriver-20261115T033000Z.db');
  });

  it('fails a file that is not a database', () => {
    const path = join(dir, 'garbage.db');
    writeFileSync(path, 'x'.repeat(8192));
    const r = verifyDatabaseFile(path, { requiredVersion: N, check: 'integrity_check' });
    expect(r.ok).toBe(false);
    expect(r.problems.join(' ')).toMatch(/not a database|can't open/);
  });

  it('fails a database with corrupted pages inside', async () => {
    const file = await makeBackup('2026-11-15T03:30:00Z');
    // Overwrite the middle of the file (index and table pages for the 2000 runs), leaving the header.
    const fd = openSync(file, 'r+');
    writeSync(fd, Buffer.alloc(16_384, 0xab), 0, 16_384, 8_192);
    closeSync(fd);
    const r = verifyNewestBackup(join(dir, 'backups'), N);
    expect(r.ok).toBe(false);
    expect(r.problems.join(' ')).toMatch(/integrity_check failed|unreadable|malformed/);
  });

  it('fails a backup whose schema is older or newer than the code', () => {
    const old = join(dir, 'old.db');
    const db = new DatabaseSync(old);
    migrate(db, migrations.slice(0, N - 1), clock);
    db.close();
    const r = verifyDatabaseFile(old, { requiredVersion: N, check: 'integrity_check' });
    expect(r.ok).toBe(false);
    expect(r.problems).toContain(`schema version ${N - 1} is older than the code's ${N}`);

    const newer = liveDb(join(dir, 'newer.db'));
    const w = new DatabaseSync(newer);
    w.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, 0)').run(N + 1, 'future');
    w.close();
    expect(verifyDatabaseFile(newer, { requiredVersion: N, check: 'integrity_check' }).problems).toEqual([
      `schema version ${N + 1} is newer than the code's ${N}`,
    ]);
  });
});

describe('verifyLiveDatabase', () => {
  it('quick_checks the live WAL database read-only while the bot has it open, and changes nothing', () => {
    const path = liveDb();
    const bot = openDb(path, clock); // the running bot's connection (WAL mode)
    const before = (bot.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).n;
    expect(verifyLiveDatabase(path, N)).toMatchObject({ ok: true, version: N });
    expect((bot.prepare('SELECT COUNT(*) AS n FROM runs').get() as { n: number }).n).toBe(before);
    bot.close();
  });

  it('fails a missing file', () => {
    expect(verifyLiveDatabase(join(dir, 'missing.db'), N)).toMatchObject({ ok: false, problems: ['file not found'] });
  });
});

describe('verify-cli', () => {
  const run = (args: string[], env: NodeJS.ProcessEnv = {}) => {
    const lines: string[] = [];
    return { code: runVerify(args, env, (l) => lines.push(l)), lines };
  };

  it('exits 0 with one OK line for a good backup, without any row data', async () => {
    await makeBackup('2026-11-15T03:30:00Z');
    const { code, lines } = run(['--backups', join(dir, 'backups')]);
    expect(code).toBe(0);
    expect(lines).toEqual([
      `Backup check OK for codriver-20261115T033000Z.db: schema ${N}, integrity check ok, 1 servers, 1 users, 2000 runs`,
    ]);
    expect(lines.join('\n')).not.toMatch(/SecretDisplayName|u1|g1/);
  });

  it('exits 1 with the reason when the newest backup is bad', () => {
    const { code, lines } = run(['--backups', dir]);
    expect(code).toBe(1);
    expect(lines[0]).toMatch(/^Backup check FAILED for .*: no backups found$/);
  });

  it('checks CODRIVER_DB with --live', () => {
    const path = liveDb();
    expect(run(['--live'], { CODRIVER_DB: path })).toMatchObject({ code: 0 });
    expect(run(['--live'], { CODRIVER_DB: join(dir, 'missing.db') }).code).toBe(1);
  });

  it('exits 2 with usage for anything else', () => {
    for (const args of [[], ['--backups'], ['--live', 'extra'], ['--other']]) expect(run(args).code).toBe(2);
  });
});
