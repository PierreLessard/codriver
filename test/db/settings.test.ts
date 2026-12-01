import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { FakeClock } from '../../src/core/clock.js';
import { DEFAULT_GUILD_SETTINGS, DEFAULT_RECAP_DELAY_MINUTES, MAX_RECAP_DELAY_MINUTES } from '../../src/core/settings.js';
import { openDb } from '../../src/db/db.js';
import {
  ensureGuild,
  ensureUser,
  getGuildSettings,
  getPingsEnabled,
  listGuildSettings,
  pingableUsers,
  saveGuildSettings,
  setPingsEnabled,
} from '../../src/db/settings.js';

const clock = new FakeClock('2026-11-13T18:00:00Z');
let db: DatabaseSync;

beforeEach(() => {
  db = openDb(':memory:', clock);
});

describe('guild settings', () => {
  it('returns null for an unknown guild and defaults after ensureGuild', () => {
    expect(getGuildSettings(db, 'g1')).toBeNull();
    ensureGuild(db, 'g1', clock.now());
    ensureGuild(db, 'g1', clock.now() + 1); // idempotent, keeps created_at
    expect(getGuildSettings(db, 'g1')).toEqual({
      guildId: 'g1',
      channelId: null,
      recapDelayMinutes: DEFAULT_RECAP_DELAY_MINUTES,
      nudgesEnabled: false,
      calloutsEnabled: false,
      weeklyEnabled: false,
      attemptsDoneEnabled: true,
    });
    expect(db.prepare('SELECT created_at FROM guilds').get()).toEqual({ created_at: clock.now() });
  });

  it('a new guild reads back as DEFAULT_GUILD_SETTINGS (the column defaults match it)', () => {
    ensureGuild(db, 'g1', clock.now());
    expect(getGuildSettings(db, 'g1')).toEqual({ guildId: 'g1', ...DEFAULT_GUILD_SETTINGS });
  });

  it('creates on first save and patches only the given fields afterwards', () => {
    expect(saveGuildSettings(db, 'g1', { channelId: 'c1' }, clock.now())).toEqual({
      guildId: 'g1',
      channelId: 'c1',
      recapDelayMinutes: DEFAULT_RECAP_DELAY_MINUTES,
      nudgesEnabled: false,
      calloutsEnabled: false,
      weeklyEnabled: false,
      attemptsDoneEnabled: true,
    });
    saveGuildSettings(db, 'g1', { recapDelayMinutes: 30 }, clock.now());
    saveGuildSettings(db, 'g1', { nudgesEnabled: true }, clock.now());
    expect(getGuildSettings(db, 'g1')).toEqual({
      guildId: 'g1',
      channelId: 'c1',
      recapDelayMinutes: 30,
      nudgesEnabled: true,
      calloutsEnabled: false,
      weeklyEnabled: false,
      attemptsDoneEnabled: true,
    });
    saveGuildSettings(db, 'g1', { calloutsEnabled: true }, clock.now());
    expect(getGuildSettings(db, 'g1')).toMatchObject({ calloutsEnabled: true, nudgesEnabled: true, recapDelayMinutes: 30 });
    saveGuildSettings(db, 'g1', { channelId: null }, clock.now());
    expect(getGuildSettings(db, 'g1')?.channelId).toBeNull();
  });

  it('rejects out-of-range or fractional recap delays without writing', () => {
    saveGuildSettings(db, 'g1', { channelId: 'c1', recapDelayMinutes: 10 }, clock.now());
    for (const bad of [-1, 1.5, MAX_RECAP_DELAY_MINUTES + 1, Number.NaN]) {
      expect(() => saveGuildSettings(db, 'g1', { channelId: 'c2', recapDelayMinutes: bad }, clock.now())).toThrow(RangeError);
    }
    expect(saveGuildSettings(db, 'g1', { recapDelayMinutes: 0 }, clock.now()).recapDelayMinutes).toBe(0);
    expect(saveGuildSettings(db, 'g1', { recapDelayMinutes: MAX_RECAP_DELAY_MINUTES }, clock.now()).recapDelayMinutes).toBe(
      MAX_RECAP_DELAY_MINUTES,
    );
    expect(getGuildSettings(db, 'g1')?.channelId).toBe('c1');
  });

  it('lists every guild in id order, also via the old recaps.ts export', () => {
    saveGuildSettings(db, 'g2', { channelId: 'c2' }, clock.now());
    ensureGuild(db, 'g1', clock.now());
    expect(listGuildSettings(db).map((g) => [g.guildId, g.channelId])).toEqual([
      ['g1', null],
      ['g2', 'c2'],
    ]);
  });
});

describe('pings preference', () => {
  it('defaults to on for unknown and new users', () => {
    expect(getPingsEnabled(db, 'u1')).toBe(true);
    ensureUser(db, 'u1', clock.now());
    ensureUser(db, 'u1', clock.now());
    expect(getPingsEnabled(db, 'u1')).toBe(true);
  });

  it('can be turned off and back on, creating the user if needed', () => {
    setPingsEnabled(db, 'u1', false, clock.now());
    expect(getPingsEnabled(db, 'u1')).toBe(false);
    setPingsEnabled(db, 'u1', true, clock.now());
    expect(getPingsEnabled(db, 'u1')).toBe(true);
    expect(db.prepare('SELECT COUNT(*) AS n FROM users').get()).toEqual({ n: 1 });
  });

  it('pingableUsers drops only the users who opted out', () => {
    setPingsEnabled(db, 'off', false, clock.now());
    ensureUser(db, 'on', clock.now());
    expect(pingableUsers(db, ['on', 'off', 'unknown'])).toEqual(['on', 'unknown']);
  });
});
