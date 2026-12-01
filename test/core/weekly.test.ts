import { describe, expect, it } from 'vitest';
import { toStageDay } from '../../src/core/clock.js';
import { DISCORD_LIMITS, moreMentions } from '../../src/core/limits.js';
import { MAX_SLEEP_MS } from '../../src/core/schedule.js';
import { DEFAULT_GUILD_SETTINGS } from '../../src/core/settings.js';
import type { GuildSettings, PointsStanding } from '../../src/core/types.js';
import {
  buildWeekly,
  latestDueWeek,
  webLeaderboardUrl,
  weekEndingOn,
  weeklyDueAt,
  weeklyPlan,
  WEEKLY_MAX_LATE_MS,
} from '../../src/core/weekly.js';

const D = toStageDay;
const at = (iso: string) => Date.parse(iso);
const guild = (over: Partial<GuildSettings> = {}): GuildSettings => ({
  ...DEFAULT_GUILD_SETTINGS,
  guildId: 'g1',
  channelId: 'c1',
  recapDelayMinutes: 5,
  nudgesEnabled: false,
  weeklyEnabled: true,
  ...over,
});
const noClaims = { lastClaimedDay: () => null };

describe('weeks', () => {
  it('end on Sunday (UTC), across month and year boundaries', () => {
    // 2026-11-16 is a Monday, 2026-11-22 a Sunday.
    for (const day of ['2026-11-16', '2026-11-18', '2026-11-21', '2026-11-22']) expect(weekEndingOn(D(day))).toBe('2026-11-22');
    expect(weekEndingOn(D('2026-11-23'))).toBe('2026-11-29');
    expect(weekEndingOn(D('2026-12-28'))).toBe('2027-01-03');
    expect(weekEndingOn(D('2027-01-03'))).toBe('2027-01-03');
  });

  it('are due on Monday at 00:00 UTC + recap delay + 5 min', () => {
    expect(weeklyDueAt(D('2026-11-22'), guild())).toBe(at('2026-11-23T00:10:00Z'));
    expect(weeklyDueAt(D('2026-11-22'), guild({ recapDelayMinutes: 0 }))).toBe(at('2026-11-23T00:05:00Z'));
    expect(weeklyDueAt(D('2026-11-22'), guild({ recapDelayMinutes: 720 }))).toBe(at('2026-11-23T12:05:00Z'));
    expect(weeklyDueAt(D('2027-01-03'), guild())).toBe(at('2027-01-04T00:10:00Z'));
  });

  it('switch to the week just ended exactly at the due time', () => {
    expect(latestDueWeek(at('2026-11-23T00:09:59.999Z'), guild())).toBe('2026-11-15');
    expect(latestDueWeek(at('2026-11-23T00:10:00.000Z'), guild())).toBe('2026-11-22');
    expect(latestDueWeek(at('2026-11-29T23:59:59.999Z'), guild())).toBe('2026-11-22');
    expect(latestDueWeek(at('2027-01-04T00:10:00Z'), guild())).toBe('2027-01-03');
  });
});

describe('weeklyPlan', () => {
  it('offers last week on Monday inside its window, for guilds that turned it on', () => {
    const g = [guild(), guild({ guildId: 'off', weeklyEnabled: false }), guild({ guildId: 'nochan', channelId: null })];
    expect(weeklyPlan.due(at('2026-11-23T00:10:00Z'), g, noClaims)).toEqual([{ guildId: 'g1', day: '2026-11-22' }]);
    expect(weeklyPlan.due(at('2026-11-23T00:09:00Z'), g, noClaims)).toEqual([]); // last week's window is long over
  });

  it('is offered until 24 h after its time, then skipped (no mid-week "last week")', () => {
    const due = at('2026-11-23T00:10:00Z');
    expect(weeklyPlan.due(due + WEEKLY_MAX_LATE_MS, [guild()], noClaims)).toHaveLength(1);
    expect(weeklyPlan.due(due + WEEKLY_MAX_LATE_MS + 1, [guild()], noClaims)).toEqual([]);
    // Turned on on a Wednesday: nothing until next Monday.
    expect(weeklyPlan.due(at('2026-11-25T15:00:00Z'), [guild()], noClaims)).toEqual([]);
  });

  it('skips a week that is already claimed', () => {
    const store = { lastClaimedDay: () => D('2026-11-22') };
    expect(weeklyPlan.due(at('2026-11-23T01:00:00Z'), [guild()], store)).toEqual([]);
  });

  it('wakes at the next Monday time, capped, and only sleeps the cap without weekly guilds', () => {
    const now = at('2026-11-22T23:59:00Z'); // Sunday night, 11 min before Monday 00:10
    expect(weeklyPlan.nextWakeAt(now, [guild()])).toBe(at('2026-11-23T00:10:00Z'));
    const midweek = at('2026-11-25T12:00:00Z');
    expect(weeklyPlan.nextWakeAt(midweek, [guild()])).toBe(midweek + MAX_SLEEP_MS);
    expect(weeklyPlan.nextWakeAt(now, [guild({ weeklyEnabled: false })])).toBe(now + MAX_SLEEP_MS);
    // Right at the due time, the next one is a week later (strictly after now), capped.
    expect(weeklyPlan.nextWakeAt(at('2026-11-23T00:10:00Z'), [guild()])).toBe(at('2026-11-23T00:10:00Z') + MAX_SLEEP_MS);
  });
});

const standings = (n: number, ties: number[] = []): PointsStanding[] =>
  Array.from({ length: n }, (_, i) => ({
    rank: ties.includes(i) ? i : i + 1,
    userId: `u${i}`,
    points: 30 - i,
    daysRaced: 7 - (i % 7),
    wins: i === 0 ? 3 : 0,
  }));

describe('buildWeekly', () => {
  const base = { weekEnd: D('2026-11-22'), lateByMs: 0 };

  it('posts nothing when nobody raced', () => {
    expect(buildWeekly({ ...base, standings: [], pingable: [] })).toBeNull();
  });

  it('shows the podium with points, days and wins, counts the others, and pings the podium', () => {
    const m = buildWeekly({ ...base, standings: standings(5), pingable: ['u0', 'u1', 'u2', 'u3'] })!;
    expect(m.embed.title).toBe('🏆 Weekly podium · 2026-11-16 to 2026-11-22');
    expect(m.embed.description).toBe(
      '🥇 <@u0> **30 pts** · 7 days · 3 wins\n🥈 <@u1> **29 pts** · 6 days\n🥉 <@u2> **28 pts** · 5 days\n\n2 other drivers raced this week.',
    );
    expect(m.embed.footer).toMatch(/1 pt for racing \+ 1 pt per driver you beat or tied.*unofficial/);
    expect(m.content).toBe("🏆 **Week 2026-11-16 to 2026-11-22 is done!** 5 drivers raced. Here's the podium.\nGG <@u0> <@u1> <@u2>");
    expect(m.pingUserIds).toEqual(['u0', 'u1', 'u2']); // u3 is pingable but not on the podium
  });

  it('shares places on ties, so a tie for 3rd shows (and pings) both', () => {
    const m = buildWeekly({ ...base, standings: standings(5, [3]), pingable: ['u0', 'u1', 'u2', 'u3', 'u4'] })!;
    expect(m.embed.description.split('\n').slice(0, 4)).toEqual([
      '🥇 <@u0> **30 pts** · 7 days · 3 wins',
      '🥈 <@u1> **29 pts** · 6 days',
      '🥉 <@u2> **28 pts** · 5 days',
      '🥉 <@u3> **27 pts** · 4 days',
    ]);
    expect(m.pingUserIds).toEqual(['u0', 'u1', 'u2', 'u3']);
  });

  it('leaves out opt-outs from pings but keeps them on the podium', () => {
    const m = buildWeekly({ ...base, standings: standings(3), pingable: ['u1'] })!;
    expect(m.pingUserIds).toEqual(['u1']);
    expect(m.content.endsWith('\nGG <@u1>')).toBe(true);
    expect(m.embed.description).toContain('<@u0>');
  });

  it('has no GG line when nobody on the podium can be pinged', () => {
    const m = buildWeekly({ ...base, standings: standings(3), pingable: [] })!;
    expect(m.pingUserIds).toEqual([]);
    expect(m.content).not.toContain('GG');
  });

  it('pings nobody when more than 6 h late, and says so', () => {
    const m = buildWeekly({ ...base, standings: standings(3), pingable: ['u0', 'u1', 'u2'], lateByMs: 7 * 3_600_000 })!;
    expect(m.late).toBe(true);
    expect(m.pingUserIds).toEqual([]);
    expect(m.content).toMatch(/Posted late, so no pings this time\.$/);
    expect(m.content).not.toContain('<@');
  });

  it('a single driver is singular, with no "others" line', () => {
    const m = buildWeekly({ ...base, standings: [{ rank: 1, userId: 'u0', points: 1, daysRaced: 1, wins: 1 }], pingable: [] })!;
    expect(m.content).toContain('1 driver raced');
    expect(m.embed.description).toBe('🥇 <@u0> **1 pt** · 1 day · 1 win');
  });

  it('stays inside Discord limits even when everyone ties for first', () => {
    const all = Array.from({ length: 300 }, (_, i) => ({ rank: 1, userId: String(10n ** 19n + BigInt(i)), points: 7, daysRaced: 7, wins: 7 }));
    const m = buildWeekly({ ...base, standings: all, pingable: all.map((s) => s.userId) })!;
    expect(m.content.length).toBeLessThanOrEqual(DISCORD_LIMITS.content);
    expect(m.embed.description.length).toBeLessThanOrEqual(DISCORD_LIMITS.embedDescription);
    expect(m.pingUserIds.length).toBeLessThanOrEqual(DISCORD_LIMITS.mentionedUsers);
    expect(m.content.endsWith(moreMentions(300 - m.pingUserIds.length))).toBe(true);
    expect(m.embed.description).toMatch(/…and \d+ more$/);
  });
});

describe('webLeaderboardUrl', () => {
  it('builds the guild page, or nothing without a base', () => {
    expect(webLeaderboardUrl('https://codriver.example.com', '123')).toBe('https://codriver.example.com/g/123');
    expect(webLeaderboardUrl('https://codriver.example.com/', '123')).toBe('https://codriver.example.com/g/123');
    expect(webLeaderboardUrl(null, '123')).toBeNull();
  });
});
