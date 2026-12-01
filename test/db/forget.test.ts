import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { FakeClock, toStageDay } from '../../src/core/clock.js';
import type { NewRun } from '../../src/core/submit.js';
import type { RunDetails } from '../../src/core/types.js';
import { openDb } from '../../src/db/db.js';
import { runForget } from '../../src/db/forget-cli.js';
import { forgetUser, NO_DATA, userData } from '../../src/db/forget.js';
import { runsInWindow } from '../../src/db/leaderboard.js';
import { recapStore } from '../../src/db/recaps.js';
import { runStore } from '../../src/db/runs.js';
import { ensureGuild, ensureUser, getPingsEnabled, memberNames, rememberMemberName, setPingsEnabled } from '../../src/db/settings.js';

const clock = new FakeClock('2026-11-14T18:00:00Z');
const DAY = toStageDay('2026-11-14');
const SECRET = 'Zqxsecretplacezqx';
let db: DatabaseSync;

const DETAILS: RunDetails = {
  attempt: 2,
  attemptsMax: 3,
  splits: ['G', 'G', 'G', 'G', 'G'],
  surface: 'Snow',
  location: SECRET,
  conditions: 'Sunset',
  turns: 17,
  distanceKm: 2.1,
  gameRank: 5,
  newPb: true,
};
let n = 0;
const run = (guildId: string, userId: string, over: Partial<NewRun> = {}): NewRun => ({
  guildId,
  userId,
  day: DAY,
  timeMs: 90_000 + n,
  source: 'share',
  stageNumber: 44,
  messageId: `m${++n}`,
  channelId: 'c',
  submittedAt: n,
  details: DETAILS,
  ...over,
});

/** u1 and u2 both race in g1 and g2: shares with details, a /time, a soft-deleted run, names, pings. */
function seed(target: DatabaseSync) {
  for (const g of ['g1', 'g2']) ensureGuild(target, g, 0);
  for (const u of ['u1', 'u2']) ensureUser(target, u, 0);
  const store = runStore(target);
  for (const u of ['u1', 'u2']) {
    const command = run('g1', u, { source: 'command', stageNumber: null, messageId: null });
    delete command.details; // a /time has no share details
    store.insert([run('g1', u), run('g2', u), command]);
    store.insert([run('g1', u, { messageId: `gone-${u}` })]);
    store.markMessageDeleted(`gone-${u}`, 1);
    rememberMemberName(target, 'g1', u, `${SECRET} ${u}`, 0);
    rememberMemberName(target, 'g2', u, `Name ${u}`, 0);
  }
  setPingsEnabled(target, 'u1', false, 0);
  recapStore(target).claim('g1', toStageDay('2026-11-13'), 0);
}

const count = (sql: string, ...args: string[]) => Number((db.prepare(sql).get(...args) as { n: number }).n);

beforeEach(() => {
  db = openDb(':memory:', clock);
  seed(db);
});

describe('userData', () => {
  it('counts every row about a user, including soft-deleted runs', () => {
    expect(userData(db, 'u1')).toEqual({ runs: 4, details: 3, names: 2, servers: 2, account: true });
    expect(userData(db, 'nobody')).toEqual(NO_DATA);
  });
});

describe('forgetUser', () => {
  it('deletes all of the user’s rows in every server and returns what it deleted', () => {
    expect(forgetUser(db, 'u1')).toEqual({ runs: 4, details: 3, names: 2, servers: 2, account: true });
    expect(userData(db, 'u1')).toEqual(NO_DATA);
    expect(count("SELECT COUNT(*) AS n FROM runs WHERE user_id = 'u1'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM member_names WHERE user_id = 'u1'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM users WHERE user_id = 'u1'")).toBe(0);
    // The ping opt-out went with the row: back to the default for a new user.
    expect(getPingsEnabled(db, 'u1')).toBe(true);
  });

  it('leaves other users, servers, recaps and the leaderboards (minus u1) untouched', () => {
    forgetUser(db, 'u1');
    expect(userData(db, 'u2')).toEqual({ runs: 4, details: 3, names: 2, servers: 2, account: true });
    expect(count('SELECT COUNT(*) AS n FROM run_details')).toBe(3);
    expect(count('SELECT COUNT(*) AS n FROM guilds')).toBe(2);
    expect(count('SELECT COUNT(*) AS n FROM recaps')).toBe(1);
    expect(new Set(runsInWindow(db, 'g1', { from: DAY, to: DAY }).map((r) => r.userId))).toEqual(new Set(['u2']));
    expect([...memberNames(db, 'g1').keys()]).toEqual(['u2']);
  });

  it('does not rely on foreign-key cascades', () => {
    db.exec('PRAGMA foreign_keys = OFF');
    forgetUser(db, 'u1');
    expect(count("SELECT COUNT(*) AS n FROM run_details WHERE run_id NOT IN (SELECT id FROM runs)")).toBe(0);
    expect(userData(db, 'u1')).toEqual(NO_DATA);
  });

  it('is one transaction: if any delete fails, nothing is deleted', () => {
    db.exec("CREATE TEMP TRIGGER block BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    expect(() => forgetUser(db, 'u1')).toThrow(/blocked/);
    expect(userData(db, 'u1')).toEqual({ runs: 4, details: 3, names: 2, servers: 2, account: true });
  });

  it('is idempotent, and restores the secure_delete setting', () => {
    db.exec('PRAGMA secure_delete = OFF');
    forgetUser(db, 'u1');
    expect(forgetUser(db, 'u1')).toEqual(NO_DATA);
    expect(db.prepare('PRAGMA secure_delete').get()).toEqual({ secure_delete: 0 });
  });
});

describe('forgetUser on a real file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codriver-forget-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('leaves none of the deleted text in the database file or its WAL', () => {
    const path = join(dir, 'forget.db');
    const file = openDb(path, clock); // WAL mode
    // Only u1 has the secret this time.
    for (const g of ['g1']) ensureGuild(file, g, 0);
    ensureUser(file, 'u1', 0);
    ensureUser(file, 'u2', 0);
    runStore(file).insert([run('g1', 'u1'), run('g1', 'u2', { details: { ...DETAILS, location: 'Sweden' } })]);
    rememberMemberName(file, 'g1', 'u1', SECRET, 0);
    file.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const bytes = () =>
      Buffer.concat([readFileSync(path), existsSync(`${path}-wal`) ? readFileSync(`${path}-wal`) : Buffer.alloc(0)]);
    expect(bytes().includes(SECRET)).toBe(true);

    forgetUser(file, 'u1');
    expect(bytes().includes(SECRET)).toBe(false);
    file.close();
  });
});

describe('npm run forget', () => {
  const lines: string[] = [];
  const cli = (...args: string[]) => {
    lines.length = 0;
    return runForget(args, db, (l) => lines.push(l));
  };

  it('needs exactly one numeric user ID', () => {
    for (const args of [[], ['u1', 'u2'], ['not-an-id'], ['--dry-run']]) {
      expect(cli(...args)).toBe(2);
      expect(lines[0]).toMatch(/^Usage: npm run forget -- <discord user id>/);
    }
  });

  it('--dry-run reports without deleting; without it, deletes', () => {
    ensureUser(db, '123', 0);
    runStore(db).insert([run('g1', '123')]);
    expect(cli('123', '--dry-run')).toBe(0);
    expect(lines).toEqual(['Would delete for 123: 1 time(s) with 1 share detail row(s), 0 saved name(s), in 1 server(s); account row: yes']);
    expect(userData(db, '123').runs).toBe(1);

    expect(cli('123')).toBe(0);
    expect(lines).toEqual(['Deleted for 123: 1 time(s) with 1 share detail row(s), 0 saved name(s), in 1 server(s); account row: yes']);
    expect(userData(db, '123')).toEqual(NO_DATA);
    expect(userData(db, 'u1').runs).toBe(4);

    expect(cli('123')).toBe(0);
    expect(lines).toEqual(['Nothing stored for 123. Nothing deleted.']);
  });
});
