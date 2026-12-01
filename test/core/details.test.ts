import { describe, expect, it } from 'vitest';
import { toStageDay } from '../../src/core/clock.js';
import {
  attemptLabel,
  firstTryDays,
  formatAttempt,
  formatKm,
  MAX_STAGE_LINE,
  plainDetail,
  runDetailsSuffix,
  stageLine,
  stageSummary,
} from '../../src/core/details.js';
import { dayStandings } from '../../src/core/standings.js';
import type { Run, RunDetails } from '../../src/core/types.js';

const DAY = toStageDay('2026-11-14');
const OTHER_DAY = toStageDay('2026-11-13');

const SWEDEN: RunDetails = {
  attempt: 1,
  attemptsMax: 3,
  splits: ['W', 'W', 'W', 'W', 'W'],
  surface: 'Snow',
  location: 'Sweden',
  conditions: 'Sunset',
  turns: 17,
  distanceKm: 2.1,
  gameRank: null,
  newPb: false,
};
const GERMANY: RunDetails = { ...SWEDEN, surface: 'Concrete', location: 'Germany', turns: 23, distanceKm: 2 };

let nextId = 1;
function run(userId: string, over: Partial<Run> = {}, details: RunDetails | null = SWEDEN): Run {
  const id = nextId++;
  const r: Run = {
    id,
    guildId: 'g1',
    userId,
    day: DAY,
    timeMs: 90_000,
    source: 'share',
    stageNumber: 44,
    messageId: `m${id}`,
    channelId: 'c1',
    submittedAt: id,
    deletedAt: null,
    ...over,
  };
  if (details) r.details = details;
  return r;
}

describe('attemptLabel', () => {
  it.each([
    [1, 3, '1/3', true],
    [2, 3, '2/3', false],
    [3, 3, '3/3', false],
  ])('attempt %i of %i -> %s', (attempt, attemptsMax, text, firstAttempt) => {
    expect(attemptLabel({ attempt, attemptsMax })).toEqual({ text, firstAttempt });
  });
});

describe('formatKm', () => {
  it('keeps one decimal like the game, and more when there are more', () => {
    expect(formatKm(2)).toBe('2.0 km');
    expect(formatKm(2.1)).toBe('2.1 km');
    expect(formatKm(2.15)).toBe('2.15 km');
  });
});

describe('stageSummary', () => {
  it('describes the stage from a share run', () => {
    expect(stageSummary([run('a')], DAY)).toEqual({
      stage: 44,
      surface: 'Snow',
      location: 'Sweden',
      conditions: 'Sunset',
      turns: 17,
      distanceKm: 2.1,
      text: 'Stage #44 · Snow · Sweden · Sunset · 17 turns · 2.1 km',
    });
  });

  it('formats a whole-number distance and a single turn', () => {
    expect(stageSummary([run('a', {}, { ...GERMANY, turns: 1 })], DAY)?.text).toBe(
      'Stage #44 · Concrete · Germany · Sunset · 1 turn · 2.0 km',
    );
  });

  it('is null without counted share runs that day', () => {
    expect(stageSummary([], DAY)).toBeNull();
    expect(stageSummary([run('a', { source: 'command', stageNumber: null, messageId: null }, null)], DAY)).toBeNull();
    expect(stageSummary([run('a', { deletedAt: 5 })], DAY)).toBeNull();
    expect(stageSummary([run('a', { day: OTHER_DAY })], DAY)).toBeNull();
  });

  it('takes the most common description and ignores an outlier', () => {
    const runs = [run('a', {}, GERMANY), run('b'), run('c'), run('d', { stageNumber: 43 })];
    expect(stageSummary(runs, DAY)?.text).toBe('Stage #44 · Snow · Sweden · Sunset · 17 turns · 2.1 km');
  });

  it('counts each player once, so three pasted attempts do not outvote two players', () => {
    const runs = [
      run('spammer', {}, GERMANY),
      run('spammer', {}, { ...GERMANY, attempt: 2 }),
      run('spammer', {}, { ...GERMANY, attempt: 3 }),
      run('b'),
      run('c'),
    ];
    expect(stageSummary(runs, DAY)?.location).toBe('Sweden');
  });

  it('ignores attempt, splits, rank and PB when grouping', () => {
    const runs = [run('a', {}, { ...GERMANY, attempt: 3, gameRank: 5, newPb: true, splits: ['G', 'G', 'G', 'G', 'G'] }), run('b', {}, GERMANY)];
    expect(stageSummary(runs, DAY)?.location).toBe('Germany');
    expect(new Set(runs.map((r) => stageSummary([r], DAY)?.text)).size).toBe(1);
  });

  it('breaks a tie by the description seen first (submission time, then id)', () => {
    expect(stageSummary([run('a', { submittedAt: 10 }, GERMANY), run('b', { submittedAt: 20 })], DAY)?.location).toBe('Germany');
    expect(stageSummary([run('a', { submittedAt: 20 }, GERMANY), run('b', { submittedAt: 10 })], DAY)?.location).toBe('Sweden');
  });

  it('prefers runs with details; falls back to the stage number for older runs', () => {
    expect(stageSummary([run('a', { stageNumber: 43 }, null), run('b', { stageNumber: 43 }, null), run('c')], DAY)?.text).toBe(
      'Stage #44 · Snow · Sweden · Sunset · 17 turns · 2.1 km',
    );
    expect(stageSummary([run('a', {}, null)], DAY)).toEqual({
      stage: 44,
      surface: null,
      location: null,
      conditions: null,
      turns: null,
      distanceKm: null,
      text: 'Stage #44',
    });
  });
});

describe('dayStandings: details of the counting run', () => {
  it('attaches the fastest run’s details, not another of the player’s runs', () => {
    const slowFirst = run('a', { timeMs: 95_000, submittedAt: 1 }, { ...SWEDEN, attempt: 1 });
    const fastSecond = run('a', { timeMs: 90_000, submittedAt: 2 }, { ...SWEDEN, attempt: 2, newPb: true });
    const [s] = dayStandings([slowFirst, fastSecond], DAY);
    expect(s).toMatchObject({ bestMs: 90_000, details: { attempt: 2, newPb: true } });
  });

  it('on a tie, the earliest run counts and its details come with it', () => {
    const early = run('a', { timeMs: 90_000, submittedAt: 1 }, { ...SWEDEN, attempt: 1 });
    const late = run('a', { timeMs: 90_000, submittedAt: 2 }, { ...SWEDEN, attempt: 3 });
    expect(dayStandings([late, early], DAY)[0]?.details?.attempt).toBe(1);
  });

  it('has no details when the counting run is a /time, even if a slower share has some', () => {
    const share = run('a', { timeMs: 95_000 });
    const command = run('a', { timeMs: 90_000, source: 'command', stageNumber: null, messageId: null }, null);
    const [s] = dayStandings([share, command], DAY);
    expect(s?.bestMs).toBe(90_000);
    expect(s).not.toHaveProperty('details');
  });
});

describe('stageLine', () => {
  it('is the summary text when short enough', () => {
    expect(stageLine(stageSummary([run('a')], DAY)!)).toBe('Stage #44 · Snow · Sweden · Sunset · 17 turns · 2.1 km');
  });

  it('caps long lines with … (by characters, not UTF-16 units)', () => {
    const summary = stageSummary([run('a', {}, { ...SWEDEN, location: '🏔'.repeat(300) })], DAY)!;
    const line = stageLine(summary);
    expect([...line]).toHaveLength(MAX_STAGE_LINE);
    expect(line.endsWith('…')).toBe(true);
    expect([...stageLine(summary, 20)]).toHaveLength(20);
  });

  it('applies `field` to the player-supplied words only (not the stage number, turns or km)', () => {
    const summary = stageSummary([run('a')], DAY)!;
    expect(stageLine(summary, MAX_STAGE_LINE, (t) => t.toUpperCase())).toBe(
      'Stage #44 · SNOW · SWEDEN · SUNSET · 17 turns · 2.1 km',
    );
    expect(summary.text).toBe('Stage #44 · Snow · Sweden · Sunset · 17 turns · 2.1 km'); // unchanged
  });

  it('with plainDetail, a hostile share cannot inject a link, mention or markdown', () => {
    const hostile = { ...SWEDEN, surface: '<#456>', location: '[Free nitro](https://evil.example) <@123>', conditions: '||**x**||' };
    const line = stageLine(stageSummary([run('a', {}, hostile)], DAY)!, MAX_STAGE_LINE, plainDetail);
    expect(line).toBe('Stage #44 · 456 · Free nitro (https evil.example) 123 · x · 17 turns · 2.1 km');
    for (const bad of ['[', ']', '<', '>', ':', '/', '*', '|']) expect(line).not.toContain(bad);
  });
});

describe('plainDetail', () => {
  const decomposed = `Montre${String.fromCodePoint(0x301)}al`; // e + combining acute (\p{M})

  it.each([
    ['Snow & Ice'],
    ['Monte Carlo'],
    ["Côte d'Azur"],
    ['Montréal'],
    ['Åre'],
    [decomposed],
    ['São Paulo (night)'],
    ['Rally 2.0, Stage-1'],
  ])('keeps real place and condition names unchanged: %j', (text) => {
    expect(plainDetail(text)).toBe(text);
  });

  it.each([
    ['[Free nitro](https://evil.example)', 'Free nitro (https evil.example)'],
    // `&` is kept (Snow & Ice); without `<` and `>`, `&789` is just text.
    ['<@123> <#456> <@&789> @everyone', '123 456 &789 everyone'],
    ['**bold** __u__ ~~s~~ ||spoiler|| `code`', 'bold u s spoiler code'],
    ['# Heading\n> quote\n- item', 'Heading quote - item'],
    ['  lots   of\tspace  ', 'lots of space'],
    ['<>[]:/*_~|#`\\', '?'],
    ['', '?'],
  ])('neutralises %j -> %j', (input, expected) => {
    expect(plainDetail(input)).toBe(expected);
  });
});

describe('display formatters', () => {
  it('formatAttempt: 2/3, 1/3 🎯, empty without details', () => {
    expect(formatAttempt({ ...SWEDEN, attempt: 2 })).toBe('2/3');
    expect(formatAttempt({ ...SWEDEN, attempt: 1 })).toBe('1/3 🎯');
    expect(formatAttempt(undefined)).toBe('');
  });

  it('runDetailsSuffix: attempt, then the game rank when there is one', () => {
    expect(runDetailsSuffix({ ...SWEDEN, attempt: 2, gameRank: 153 })).toBe(' · 2/3 · 🏆 #153');
    expect(runDetailsSuffix({ ...SWEDEN, attempt: 1, gameRank: null })).toBe(' · 1/3 🎯');
    expect(runDetailsSuffix(undefined)).toBe('');
  });
});

describe('firstTryDays', () => {
  const YESTERDAY = toStageDay('2026-11-13');
  const EARLIER = toStageDay('2026-11-12');

  it('counts finished days whose counting run was a first attempt', () => {
    const runs = [
      run('a', { day: EARLIER, timeMs: 90_000 }, { ...SWEDEN, attempt: 1 }), // counts: 🎯
      run('a', { day: EARLIER, timeMs: 95_000 }, { ...SWEDEN, attempt: 2 }),
      run('a', { day: YESTERDAY, timeMs: 95_000 }, { ...SWEDEN, attempt: 1 }),
      run('a', { day: YESTERDAY, timeMs: 90_000 }, { ...SWEDEN, attempt: 2 }), // the 2/3 counts: no 🎯
      run('a', { day: DAY, timeMs: 80_000 }, { ...SWEDEN, attempt: 1 }), // today isn't finished
      run('b', { day: EARLIER, timeMs: 70_000 }, { ...SWEDEN, attempt: 1 }), // someone else
    ];
    expect(firstTryDays(runs, 'a', DAY)).toBe(1);
    expect(firstTryDays(runs, 'b', DAY)).toBe(1);
    expect(firstTryDays(runs, 'nobody', DAY)).toBe(0);
  });

  it('does not count a day whose counting run is a /time', () => {
    const runs = [
      run('a', { day: YESTERDAY, timeMs: 95_000 }, { ...SWEDEN, attempt: 1 }),
      run('a', { day: YESTERDAY, timeMs: 90_000, source: 'command', stageNumber: null, messageId: null }, null),
    ];
    expect(firstTryDays(runs, 'a', DAY)).toBe(0);
  });
});
