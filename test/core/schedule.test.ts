import { describe, expect, it } from 'vitest';
import { toStageDay } from '../../src/core/clock.js';
import {
  dueRecaps,
  latestDueDay,
  MAX_SLEEP_MS,
  nextRecapAt,
  nextWakeAt,
  recapDueAt,
} from '../../src/core/schedule.js';
import { DEFAULT_GUILD_SETTINGS } from '../../src/core/settings.js';
import type { GuildSettings, StageDay } from '../../src/core/types.js';

const at = (iso: string) => Date.parse(iso);
const day = toStageDay;
const guild = (guildId: string, recapDelayMinutes = 5, channelId: string | null = 'c'): GuildSettings => ({
  ...DEFAULT_GUILD_SETTINGS,
  guildId,
  channelId,
  recapDelayMinutes,
  nudgesEnabled: false,
});
const store = (claimed: Record<string, string> = {}) => ({
  lastClaimedDay: (g: string) => (claimed[g] ?? null) as StageDay | null,
});

describe('recap timing', () => {
  it('is due the next midnight plus the delay', () => {
    expect(recapDueAt(day('2026-11-13'), guild('g', 5))).toBe(at('2026-11-14T00:05:00Z'));
    expect(recapDueAt(day('2026-12-31'), guild('g', 0))).toBe(at('2027-01-01T00:00:00Z'));
  });

  it('latestDueDay switches exactly at midnight plus the delay', () => {
    const g = guild('g', 5);
    expect(latestDueDay(at('2026-11-14T00:04:59.999Z'), g)).toBe('2026-11-12');
    expect(latestDueDay(at('2026-11-14T00:05:00Z'), g)).toBe('2026-11-13');
    expect(latestDueDay(at('2026-11-14T23:59:59Z'), g)).toBe('2026-11-13');
  });

  it('handles delays longer than a day', () => {
    const g = guild('g', 1500); // 25 h
    expect(latestDueDay(at('2026-11-15T00:59:59Z'), g)).toBe('2026-11-12');
    expect(latestDueDay(at('2026-11-15T01:00:00Z'), g)).toBe('2026-11-13');
  });

  it('nextRecapAt is strictly after now', () => {
    const g = guild('g', 5);
    expect(nextRecapAt(at('2026-11-13T12:00:00Z'), g)).toBe(at('2026-11-14T00:05:00Z'));
    expect(nextRecapAt(at('2026-11-14T00:02:00Z'), g)).toBe(at('2026-11-14T00:05:00Z'));
    expect(nextRecapAt(at('2026-11-14T00:05:00Z'), g)).toBe(at('2026-11-15T00:05:00Z'));
  });
});

describe('dueRecaps', () => {
  const now = at('2026-11-14T00:10:00Z');

  it('returns yesterday for guilds that have not claimed it', () => {
    expect(dueRecaps(now, [guild('a'), guild('b')], store({ b: '2026-11-13' }))).toEqual([
      { guildId: 'a', day: '2026-11-13' },
    ]);
  });

  it('skips guilds without a channel and guilds whose delay has not passed', () => {
    expect(dueRecaps(now, [guild('a', 5, null), guild('b', 30)], store({ b: '2026-11-12' }))).toEqual([]);
  });

  it('only catches up the most recent day after a long sleep', () => {
    expect(dueRecaps(now, [guild('a')], store({ a: '2026-11-09' }))).toEqual([{ guildId: 'a', day: '2026-11-13' }]);
  });
});

describe('nextWakeAt', () => {
  it('is the earliest upcoming recap', () => {
    const now = at('2026-11-13T23:50:00Z');
    expect(nextWakeAt(now, [guild('a', 30), guild('b', 5)])).toBe(at('2026-11-14T00:05:00Z'));
  });

  it('never sleeps longer than MAX_SLEEP_MS', () => {
    const now = at('2026-11-13T12:00:00Z');
    expect(nextWakeAt(now, [guild('a')])).toBe(now + MAX_SLEEP_MS);
    expect(nextWakeAt(now, [])).toBe(now + MAX_SLEEP_MS);
    expect(nextWakeAt(now, [guild('a', 5, null)])).toBe(now + MAX_SLEEP_MS);
  });
});
