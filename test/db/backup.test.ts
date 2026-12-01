import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/core/clock.js';
import { backupDatabase, backupFileName, backupsToPrune } from '../../src/db/backup.js';
import { openDb } from '../../src/db/db.js';
import { saveGuildSettings } from '../../src/db/settings.js';

describe('backupFileName', () => {
  it('is a sortable UTC timestamp', () => {
    expect(backupFileName(Date.parse('2026-11-14T03:30:05.123Z'))).toBe('codriver-20261114T033005Z.db');
    expect(backupFileName(Date.parse('2026-01-02T00:00:00Z')) < backupFileName(Date.parse('2026-11-14T00:00:00Z'))).toBe(true);
  });
});

describe('backupsToPrune', () => {
  const names = [
    'codriver-20261112T033000Z.db',
    'notes.txt',
    'codriver-20261114T033000Z.db',
    'codriver-20261113T033000Z.db',
    'codriver-20261111T033000Z.db.partial',
    'codriver.db',
  ];

  it('removes only the oldest backups beyond keep, never other files', () => {
    expect(backupsToPrune(names, 2)).toEqual(['codriver-20261112T033000Z.db']);
    expect(backupsToPrune(names, 1)).toEqual(['codriver-20261112T033000Z.db', 'codriver-20261113T033000Z.db']);
    expect(backupsToPrune(names, 5)).toEqual([]);
  });

  it('refuses a keep that would delete everything', () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => backupsToPrune(names, bad)).toThrow(RangeError);
  });
});

describe('backupDatabase', () => {
  let dir: string;
  let dbPath: string;
  let backups: string;
  const clock = new FakeClock('2026-11-14T03:30:00Z');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'codriver-backup-'));
    dbPath = join(dir, 'codriver.db');
    backups = join(dir, 'backups');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('copies a live database (bot connection still open) into a dated, checked file', async () => {
    const live = openDb(dbPath, clock); // WAL mode, like the bot
    saveGuildSettings(live, 'g1', { channelId: 'c1' }, clock.now());

    const { file, pruned } = await backupDatabase({ dbPath, dir: backups, keep: 3, clock });
    expect(file).toBe(join(backups, 'codriver-20261114T033000Z.db'));
    expect(pruned).toEqual([]);
    expect(readdirSync(backups)).toEqual(['codriver-20261114T033000Z.db']); // no .partial left behind
    expect(statSync(backups).mode & 0o777).toBe(0o700);

    const copy = new DatabaseSync(file, { readOnly: true });
    expect(copy.prepare('SELECT guild_id, channel_id FROM guilds').all()).toEqual([{ guild_id: 'g1', channel_id: 'c1' }]);
    expect(copy.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' });
    expect(copy.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' }); // one self-contained file
    copy.close();
    live.close();
  });

  it('keeps only the newest N backups and leaves other files alone', async () => {
    openDb(dbPath, clock).close();
    writeFileSync(join(dir, 'placeholder'), '');
    for (const day of ['10', '11', '12', '13', '14']) {
      clock.set(`2026-11-${day}T03:30:00Z`);
      await backupDatabase({ dbPath, dir: backups, keep: 3, clock });
    }
    writeFileSync(join(backups, 'README'), 'mine');
    clock.set('2026-11-15T03:30:00Z');
    const { pruned } = await backupDatabase({ dbPath, dir: backups, keep: 3, clock });
    expect(pruned).toEqual(['codriver-20261112T033000Z.db']);
    expect(readdirSync(backups).sort()).toEqual([
      'README',
      'codriver-20261113T033000Z.db',
      'codriver-20261114T033000Z.db',
      'codriver-20261115T033000Z.db',
    ]);
  });

  it('removes .partial leftovers older than an hour , and only those', async () => {
    openDb(dbPath, clock).close();
    mkdirSync(backups, { recursive: true });
    const at = (name: string, ageMs: number) => {
      writeFileSync(join(backups, name), 'leftover');
      const t = new Date(clock.now() - ageMs);
      utimesSync(join(backups, name), t, t);
    };
    const HOUR = 3_600_000;
    at('codriver-20261113T033000Z.db.partial', 24 * HOUR); // a crashed run: a full copy of the DB
    at('codriver-20261113T033000Z.db.partial-wal', 24 * HOUR);
    at('codriver-20261113T033000Z.db.partial-journal', 24 * HOUR);
    at('codriver-20261114T030000Z.db.partial', 10 * 60_000); // recent: another run may be writing it
    at('notes.partial', 24 * HOUR); // not our name pattern
    at('codriver-20261110T033000Z.db', 24 * HOUR); // a finished backup: pruning's job, not this

    await backupDatabase({ dbPath, dir: backups, keep: 14, clock });
    expect(readdirSync(backups).sort()).toEqual(
      [
        'codriver-20261110T033000Z.db',
        'codriver-20261114T030000Z.db.partial',
        backupFileName(clock.now()), // the new backup
        'notes.partial',
      ].sort(),
    );
  });

  it('fails without creating anything when the database does not exist or keep is invalid', async () => {
    await expect(backupDatabase({ dbPath: join(dir, 'missing.db'), dir: backups, keep: 3, clock })).rejects.toThrow();
    expect(existsSync(backups) ? readdirSync(backups) : []).toEqual([]);
    await expect(backupDatabase({ dbPath, dir: join(dir, 'never'), keep: 0, clock })).rejects.toThrow(RangeError);
    expect(existsSync(join(dir, 'never'))).toBe(false);
  });
});
