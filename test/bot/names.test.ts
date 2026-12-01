import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/core/clock.js';
import { displayNameOf, recordMemberName } from '../../src/bot/names.js';
import { openDb } from '../../src/db/db.js';
import { MAX_DISPLAY_NAME_LENGTH, memberNames, rememberMemberName } from '../../src/db/settings.js';

let clock: FakeClock;
let db: DatabaseSync;

beforeEach(() => {
  clock = new FakeClock('2026-11-13T18:00:00Z');
  db = openDb(':memory:', clock);
});

describe('rememberMemberName / memberNames', () => {
  it('stores names per guild and creates the guild and user rows', () => {
    expect(rememberMemberName(db, 'g1', 'u1', 'Ana', 1)).toBe(true);
    expect(rememberMemberName(db, 'g2', 'u1', 'Ana in g2', 1)).toBe(true);
    expect(memberNames(db, 'g1')).toEqual(new Map([['u1', 'Ana']]));
    expect(memberNames(db, 'g2')).toEqual(new Map([['u1', 'Ana in g2']]));
    expect(memberNames(db, 'g3')).toEqual(new Map());
  });

  it('writes only when the name changed', () => {
    rememberMemberName(db, 'g1', 'u1', 'Ana', 1);
    expect(rememberMemberName(db, 'g1', 'u1', 'Ana', 2)).toBe(false);
    expect(db.prepare('SELECT updated_at FROM member_names').get()).toEqual({ updated_at: 1 });
    expect(rememberMemberName(db, 'g1', 'u1', 'Ana B', 3)).toBe(true);
    expect(db.prepare('SELECT display_name, updated_at FROM member_names').get()).toEqual({ display_name: 'Ana B', updated_at: 3 });
  });

  it('trims, ignores blanks and caps the length without splitting characters', () => {
    expect(rememberMemberName(db, 'g1', 'u1', '   ', 1)).toBe(false);
    rememberMemberName(db, 'g1', 'u1', '  Ana  ', 1);
    expect(memberNames(db, 'g1').get('u1')).toBe('Ana');
    rememberMemberName(db, 'g1', 'u2', '🏁'.repeat(150), 1);
    expect([...memberNames(db, 'g1').get('u2')!]).toHaveLength(MAX_DISPLAY_NAME_LENGTH);
  });

  it('cascades when a guild is deleted', () => {
    rememberMemberName(db, 'g1', 'u1', 'Ana', 1);
    db.prepare("DELETE FROM guilds WHERE guild_id = 'g1'").run();
    expect(memberNames(db, 'g1')).toEqual(new Map());
  });
});

describe('displayNameOf', () => {
  it('prefers the cached member display name, then the API nick, then the user', () => {
    expect(displayNameOf({ displayName: 'Server nick' }, { displayName: 'Global' })).toBe('Server nick');
    expect(displayNameOf({ nick: 'Nick' }, { displayName: 'Global' })).toBe('Nick');
    expect(displayNameOf({ nick: null }, { displayName: 'Global' })).toBe('Global');
    expect(displayNameOf(null, { displayName: 'Global' })).toBe('Global');
    expect(displayNameOf(undefined, {})).toBeNull();
    expect(displayNameOf({ displayName: '  ' }, {})).toBeNull();
  });
});

describe('recordMemberName', () => {
  it('saves a guild member name', () => {
    recordMemberName(db, clock, 'g1', 'u1', 'Ana');
    expect(memberNames(db, 'g1').get('u1')).toBe('Ana');
  });

  it('does nothing outside a guild or without a name', () => {
    recordMemberName(db, clock, null, 'u1', 'Ana');
    recordMemberName(db, clock, 'g1', 'u1', null);
    expect(db.prepare('SELECT COUNT(*) AS n FROM member_names').get()).toEqual({ n: 0 });
  });

  it('never throws: a DB failure is only logged', () => {
    db.exec('DROP TABLE member_names');
    const logged: string[] = [];
    expect(() => recordMemberName(db, clock, 'g1', 'u1', 'Ana', (m) => logged.push(m))).not.toThrow();
    expect(logged).toEqual(['Could not save the display name of u1 in g1:']);
  });
});
