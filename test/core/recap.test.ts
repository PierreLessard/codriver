import { describe, expect, it } from 'vitest';
import { toStageDay } from '../../src/core/clock.js';
import {
  buildRecap,
  LATE_RECAP_MS,
  MAX_CONTENT_LENGTH,
  MAX_MENTIONED_USERS,
  placeLabel,
  RECAP_FOOTER,
  RECAP_MAX_LINES,
} from '../../src/core/recap.js';
import { MAX_STAGE_LINE } from '../../src/core/details.js';
import type { RunDetails, Standing } from '../../src/core/types.js';

const day = toStageDay('2026-11-13');
const st = (rank: number, userId: string, bestMs: number, gapMs = 0): Standing => ({ rank, userId, bestMs, gapMs, day });

const podium = [st(1, 'a', 83_456), st(2, 'b', 84_000, 544), st(3, 'c', 145_000, 61_544), st(4, 'd', 150_000, 66_544)];

describe('buildRecap', () => {
  it('returns null when nobody raced', () => {
    expect(buildRecap({ day, standings: [], pingable: [], lateByMs: 0 })).toBeNull();
  });

  it('formats the standings with medals, times and gaps, plus the unofficial footer', () => {
    const r = buildRecap({ day, standings: podium, pingable: [], lateByMs: 0 })!;
    expect(r.embed.title).toBe('🏁 Final standings · stage day 2026-11-13');
    expect(r.embed.description.split('\n')).toEqual([
      '🥇 <@a> **1:23.456**',
      '🥈 <@b> **1:24.000** (+0.544)',
      '🥉 <@c> **2:25.000** (+1:01.544)',
      '` 4.` <@d> **2:30.000** (+1:06.544)',
    ]);
    expect(r.embed.footer).toBe(RECAP_FOOTER);
    expect(r.embed.footer).toMatch(/unofficial/);
  });

  it('gives tied drivers the same medal', () => {
    const tied = [st(1, 'a', 1_000), st(1, 'b', 1_000), st(3, 'c', 2_000, 1_000)];
    const lines = buildRecap({ day, standings: tied, pingable: [], lateByMs: 0 })!.embed.description.split('\n');
    expect(lines.map((l) => l.split(' ')[0])).toEqual(['🥇', '🥇', '🥉']);
  });

  it('pings, in finishing order, exactly the pingable drivers, and lists only them in content', () => {
    const r = buildRecap({ day, standings: podium, pingable: ['d', 'a', 'zz-not-racing'], lateByMs: 0 })!;
    expect(r.late).toBe(false);
    expect(r.pingUserIds).toEqual(['a', 'd']);
    expect(r.content).toContain('Stage day 2026-11-13 is done!');
    expect(r.content).toContain('4 drivers raced');
    expect(r.content).toMatch(/GG <@a> <@d>$/);
    expect(r.content).not.toContain('<@b>');
    expect(r.content).not.toMatch(/@everyone|@here/);
  });

  it('has no GG line when everyone opted out', () => {
    const r = buildRecap({ day, standings: podium, pingable: [], lateByMs: 0 })!;
    expect(r.pingUserIds).toEqual([]);
    expect(r.content).not.toContain('GG');
    expect(r.content).not.toContain('<@');
  });

  it('pings normally up to the late threshold, then posts standings without pings and says it is late', () => {
    expect(buildRecap({ day, standings: podium, pingable: ['a'], lateByMs: LATE_RECAP_MS })!.pingUserIds).toEqual(['a']);
    const r = buildRecap({ day, standings: podium, pingable: ['a', 'b'], lateByMs: LATE_RECAP_MS + 3 * 3_600_000 })!;
    expect(r.late).toBe(true);
    expect(r.pingUserIds).toEqual([]);
    expect(r.content).not.toContain('<@');
    expect(r.content).toMatch(/about 9 hours late, so no pings/);
    expect(r.embed.description).toContain('<@a>'); // standings still shown (embed mentions never ping)
  });

  it('says "1 driver" in the singular', () => {
    expect(buildRecap({ day, standings: [st(1, 'a', 1)], pingable: [], lateByMs: 0 })!.content).toContain('1 driver raced');
  });

  it('summarises long boards and stays inside Discord limits', () => {
    const many = Array.from({ length: 150 }, (_, i) => st(i + 1, `1234567890123456${String(i).padStart(3, '0')}`, 60_000 + i, i));
    const r = buildRecap({ day, standings: many, pingable: many.map((s) => s.userId), lateByMs: 0 })!;
    expect(r.embed.description.split('\n')).toHaveLength(RECAP_MAX_LINES + 1);
    expect(r.embed.description).toMatch(/…and 130 more$/);
    expect(r.content.length).toBeLessThanOrEqual(MAX_CONTENT_LENGTH);
    expect(r.pingUserIds.length).toBeLessThanOrEqual(MAX_MENTIONED_USERS);
    expect(r.pingUserIds.length).toBeGreaterThan(50);
    // Content mentions and pingUserIds are the same set.
    expect([...r.content.matchAll(/<@(\d+)>/g)].map((m) => m[1])).toEqual(r.pingUserIds);
  });

  it('labels places', () => {
    expect([1, 2, 3, 4, 12].map(placeLabel)).toEqual(['🥇', '🥈', '🥉', '` 4.`', '`12.`']);
  });
});

describe('buildRecap with share details', () => {
  const details = (attempt: number, attemptsMax = 3): RunDetails => ({
    attempt,
    attemptsMax,
    splits: ['G', 'G', 'Y', 'R', 'W'],
    surface: 'Snow',
    location: 'Sweden',
    conditions: 'Sunset',
    turns: 17,
    distanceKm: 2.1,
    gameRank: null,
    newPb: false,
  });
  const withDetails = (s: Standing, d?: RunDetails): Standing => (d ? { ...s, details: d } : s);
  const STAGE = 'Stage #44 · Snow · Sweden · Sunset · 17 turns · 2.1 km';
  const board = [
    withDetails(st(1, 'a', 83_456), details(1)),
    withDetails(st(2, 'b', 84_000, 544), details(2)),
    st(3, 'c', 90_000, 6_544), // a /time run: no details
  ];

  it('adds the attempt to share lines, with 🎯 for a first attempt, and nothing for /time runs', () => {
    const r = buildRecap({ day, standings: board, pingable: [], lateByMs: 0, stageLine: STAGE })!;
    expect(r.embed.description.split('\n')).toEqual([
      '🥇 <@a> **1:23.456** · 1/3 🎯',
      '🥈 <@b> **1:24.000** (+0.544) · 2/3',
      '🥉 <@c> **1:30.000** (+6.544)',
    ]);
  });

  it('puts the stage line under the first content line, before the pings, on time and late', () => {
    const onTime = buildRecap({ day, standings: board, pingable: ['a'], lateByMs: 0, stageLine: STAGE })!;
    expect(onTime.content.split('\n')).toEqual([
      '🏁 **Stage day 2026-11-13 is done!** 3 drivers raced. Here are the final standings.',
      STAGE,
      'GG <@a>',
    ]);
    const late = buildRecap({ day, standings: board, pingable: ['a'], lateByMs: LATE_RECAP_MS + 1, stageLine: STAGE })!;
    expect(late.content.split('\n')).toHaveLength(2);
    expect(late.content.split('\n')[1]).toBe(STAGE);
    expect(late.pingUserIds).toEqual([]);
  });

  it('leaves the stage line out when the day had no share runs', () => {
    for (const stageLine of [null, undefined, '']) {
      const r = buildRecap({ day, standings: board, pingable: [], lateByMs: 0, stageLine })!;
      expect(r.content).toBe('🏁 **Stage day 2026-11-13 is done!** 3 drivers raced. Here are the final standings.');
    }
  });

  it('still respects the content and mention limits with the stage line', () => {
    const many = Array.from({ length: 150 }, (_, i) =>
      withDetails(st(i + 1, `1234567890123456${String(i).padStart(3, '0')}`, 60_000 + i, i), details(3)),
    );
    const longStage = 'S'.repeat(MAX_STAGE_LINE); // the longest line stageLine() produces
    const r = buildRecap({ day, standings: many, pingable: many.map((x) => x.userId), lateByMs: 0, stageLine: longStage })!;
    expect(r.content.length).toBeLessThanOrEqual(MAX_CONTENT_LENGTH);
    expect(r.pingUserIds.length).toBeLessThanOrEqual(MAX_MENTIONED_USERS);
    expect([...r.content.matchAll(/<@(\d+)>/g)].map((m) => m[1])).toEqual(r.pingUserIds);
    const without = buildRecap({ day, standings: many, pingable: many.map((x) => x.userId), lateByMs: 0 })!;
    expect(r.pingUserIds.length).toBeLessThan(without.pingUserIds.length); // the extra line costs mention room
  });
});
