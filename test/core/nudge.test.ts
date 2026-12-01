import { describe, expect, it } from 'vitest';
import { toStageDay } from '../../src/core/clock.js';
import { buildNudge, NUDGE_MAX_LATE_MS, nudgeDueAt, nudgePlan, NUDGE_UTC_MINUTES } from '../../src/core/nudge.js';
import { MAX_SLEEP_MS } from '../../src/core/schedule.js';
import { DEFAULT_GUILD_SETTINGS } from '../../src/core/settings.js';
import type { GuildSettings, StageDay } from '../../src/core/types.js';

const at = (iso: string) => Date.parse(iso);
const guild = (guildId: string, nudgesEnabled = true, channelId: string | null = 'c'): GuildSettings => ({
  ...DEFAULT_GUILD_SETTINGS,
  guildId,
  channelId,
  recapDelayMinutes: 5,
  nudgesEnabled,
});
const store = (claimed: Record<string, string> = {}) => ({
  lastClaimedDay: (g: string) => (claimed[g] ?? null) as StageDay | null,
});

describe('nudge timing', () => {
  it('is due at 18:00 UTC of the stage day', () => {
    expect(NUDGE_UTC_MINUTES).toBe(18 * 60);
    expect(nudgeDueAt(toStageDay('2026-11-13'))).toBe(at('2026-11-13T18:00:00Z'));
  });

  it('is offered only between 18:00 and 18:00 + NUDGE_MAX_LATE_MS, for today', () => {
    const g = [guild('a')];
    expect(nudgePlan.due(at('2026-11-13T17:59:59.999Z'), g, store())).toEqual([]);
    expect(nudgePlan.due(at('2026-11-13T18:00:00Z'), g, store())).toEqual([{ guildId: 'a', day: '2026-11-13' }]);
    expect(nudgePlan.due(at('2026-11-13T18:00:00Z') + NUDGE_MAX_LATE_MS, g, store())).toHaveLength(1);
    expect(nudgePlan.due(at('2026-11-13T18:00:00Z') + NUDGE_MAX_LATE_MS + 1, g, store())).toEqual([]);
    expect(nudgePlan.due(at('2026-11-14T03:00:00Z'), g, store())).toEqual([]); // never yesterday's
  });

  it('skips guilds with nudges off, without a channel, or already claimed today', () => {
    const now = at('2026-11-13T18:30:00Z');
    const guilds = [guild('off', false), guild('nochan', true, null), guild('done'), guild('old'), guild('new')];
    expect(nudgePlan.due(now, guilds, store({ done: '2026-11-13', old: '2026-11-12' }))).toEqual([
      { guildId: 'old', day: '2026-11-13' },
      { guildId: 'new', day: '2026-11-13' },
    ]);
  });

  it('wakes at the next 18:00 UTC, capped at MAX_SLEEP_MS, and only sleeps the cap without nudging guilds', () => {
    expect(nudgePlan.nextWakeAt(at('2026-11-13T17:50:00Z'), [guild('a')])).toBe(at('2026-11-13T18:00:00Z'));
    expect(nudgePlan.nextWakeAt(at('2026-11-13T12:00:00Z'), [guild('a')])).toBe(at('2026-11-13T12:00:00Z') + MAX_SLEEP_MS);
    expect(nudgePlan.nextWakeAt(at('2026-11-13T23:50:00Z'), [guild('a')])).toBe(at('2026-11-13T23:50:00Z') + MAX_SLEEP_MS);
    const now = at('2026-11-13T17:59:00Z');
    expect(nudgePlan.nextWakeAt(now, [guild('a', false), guild('b', true, null)])).toBe(now + MAX_SLEEP_MS);
  });
});

describe('buildNudge', () => {
  it('returns null when nobody qualifies', () => {
    expect(buildNudge({ userIds: [], msUntilReset: 6 * 3_600_000 })).toBeNull();
  });

  it('mentions exactly the given users once, says how long is left, and says unofficial', () => {
    const n = buildNudge({ userIds: ['a', 'b', 'a'], msUntilReset: 6 * 3_600_000 })!;
    expect(n.pingUserIds).toEqual(['a', 'b']);
    expect(n.content.startsWith('⏰ <@a> <@b>: you raced yesterday, but not today yet.')).toBe(true);
    expect(n.content).toContain('about 6 hours (until 00:00 UTC)');
    expect(n.content).toMatch(/unofficial/);
    expect(n.content).toContain('/pings off');
    expect(n.content).not.toMatch(/@everyone|@here/);
    expect(buildNudge({ userIds: ['a'], msUntilReset: 20 * 60_000 })!.content).toContain('about 1 hour ');
  });

  it('stays inside Discord limits, and mentions in content equal pingUserIds', () => {
    const ids = Array.from({ length: 150 }, (_, i) => `1234567890123456${String(i).padStart(3, '0')}`);
    const n = buildNudge({ userIds: ids, msUntilReset: 3_600_000 })!;
    expect(n.content.length).toBeLessThanOrEqual(2000);
    expect(n.pingUserIds.length).toBeLessThanOrEqual(100);
    expect([...n.content.matchAll(/<@(\d+)>/g)].map((m) => m[1])).toEqual(n.pingUserIds);
  });
});
