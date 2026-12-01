import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeDiagnosis, diagnoseShare, parseShare, parseShares } from '../../src/core/parse.js';

const dir = join(import.meta.dirname, '../fixtures/share');
type Expected = Record<string, unknown> & { splits: string; hasPlayLink: boolean };
const expected = JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8')) as Record<string, Expected>;
const files = readdirSync(dir).filter((f) => f.endsWith('.txt'));
const read = (file: string) => readFileSync(join(dir, file), 'utf8');

/** expected.json stores splits as a string and records the Play link, which ShareResult ignores. */
function toShareResult(e: Expected) {
  const rest: Record<string, unknown> = { ...e, splits: [...e.splits] };
  delete rest.hasPlayLink;
  return rest;
}

describe('parseShare: fixtures', () => {
  it.each(files)('%s', (file) => {
    expect(parseShare(read(file))).toEqual(toShareResult(expected[file]!));
  });

  it.each(files)('%s without U+FE0F', (file) => {
    const text = read(file).replaceAll('\uFE0F', '');
    expect(parseShare(text)).toEqual(toShareResult(expected[file]!));
  });

  it.each(files)('%s with U+FE0F added after every square', (file) => {
    const text = read(file).replace(/[⬜🟩🟨🟥🟪]/gu, '$&\uFE0F');
    expect(parseShare(text)).toEqual(toShareResult(expected[file]!));
  });

  it.each(files)('%s with CRLF line endings and chat after', (file) => {
    const text = `${read(file).replace(/\n/g, '\r\n')}\r\ngg everyone`;
    expect(parseShare(text)).toEqual(toShareResult(expected[file]!));
  });
});

const base = read('43-pb-rank.txt'); // has a 🏆 line
const noRank = read('43-attempt3-no-pb.txt'); // attempt on the 🗺️ line
const quote = (t: string) => t.split('\n').map((l) => (l ? `> ${l}` : l)).join('\n');

describe('parseShare: needs a header and a time', () => {
  it.each([
    ['empty', ''],
    ['plain chat', 'nice run, RALLY52 today was hard'],
    ['a stage mentioned in chat', 'who else is doing RALLY52 #43 tonight?\n⏱️ 1:20.000'],
    ['header only', '🏁 RALLY52 #43'],
    ['missing time line', base.split('\n').filter((l) => !l.startsWith('⏱')).join('\n')],
    ['bad time', base.replace('1:35.045', '1:3x.045')],
    ['seconds past 59', base.replace('1:35.045', '1:75.045')],
    ['an hours field', base.replace('1:35.045', '1:02:03.456')],
    ['a colon before the milliseconds', base.replace('1:35.045', '1:35:045')],
    ['a zero time', base.replace('1:35.045', '0:00.000')],
    ['did not finish', base.replace('new PB', 'DNF')],
    ['quoted', quote(noRank)],
    ['a quoted time under a bare header', '🏁 RALLY52 #43\n> ⏱️ 1:20.000'],
    ['a time in chat after the header', '🏁 RALLY52 #43\nI was hoping for 1:20.000'],
  ])('rejects %s', (_name, text) => {
    expect(parseShare(text)).toBeNull();
  });

  it('skips a broken block and reads a later complete one', () => {
    expect(parseShare(`🏁 RALLY52 #43\noops\n${noRank}`)?.timeMs).toBe(89_674);
  });

  it('never takes a time from the next block', () => {
    expect(parseShares(`🏁 RALLY52 #42\n${noRank}`).map((r) => r.stage)).toEqual([43]);
  });
});

describe('parseShare: everything else is optional', () => {
  const without = (prefix: string, t = base) => t.split('\n').filter((l) => !l.startsWith(prefix)).join('\n');
  const bare = { stage: 43, timeMs: 95_045 };

  it('reads a bare header and time', () => {
    expect(parseShare('🏁 RALLY52 #55\n⏱️ 1:03.319')).toEqual({
      stage: 55, timeMs: 63_319, newPb: false, splits: [], surface: null, location: null, conditions: null,
      turns: null, distanceKm: null, rank: null, attempt: null, attemptsMax: null,
    });
  });

  it.each([
    ['no squares', without('🟩'), { ...bare, splits: [], attempt: 3 }],
    ['no map line', without('🗺'), { ...bare, surface: null, rank: 153 }],
    ['no rank line', without('🏆'), { ...bare, rank: null, attempt: null, location: 'Germany' }],
    ['no turns', base.replace(' • 23 turns', ''), { ...bare, turns: null, distanceKm: 2, conditions: 'Sunset' }],
    ['no distance', base.replace(' • 2.0 km', ''), { ...bare, turns: 23, distanceKm: null }],
    ['an extra map word', base.replace('Sunset', 'Sunset • Rain'), { ...bare, conditions: 'Sunset', turns: 23 }],
    ['four squares', base.replace('🟩🟩🟩🟩🟩', '🟩🟩🟩🟩'), { ...bare, splits: ['G', 'G', 'G', 'G'] }],
    ['spaced squares', base.replace('🟩🟩🟩🟩🟩', '🟩 🟥 🟩'), { ...bare, splits: ['G', 'R', 'G'] }],
    ['other symbols instead of squares', base.replace('🟩🟩🟩🟩🟩', '🔵🔵🔵'), { ...bare, splits: [] }],
    ['a player name after the time', base.replace('new PB', 'somebody'), { ...bare, newPb: false }],
    ['a name and a PB', base.replace('new PB', 'somebody • new PB'), { ...bare, newPb: true }],
    ['blank lines between', base.replaceAll('\n', '\n\n'), { ...bare, rank: 153, attempt: 3 }],
    ['an extra line', base.replace('🟩', '🔥 hot streak\n🟩'), { ...bare, rank: 153 }],
    ['lines in another order', '🏁 RALLY52 #43\n🗺️ Snow • Sweden\n⏱️ 1:35.045', { ...bare, surface: 'Snow', location: 'Sweden' }],
    ['a decimal comma', base.replace('1:35.045', '1:35,045').replace('2.0 km', '2,0 km'), { ...bare, distanceKm: 2 }],
    ['miles', base.replace('2.0 km', '1.2 mi'), { ...bare, distanceKm: 1.9 }],
    ['no minutes', base.replace('1:35.045', '59.045'), { stage: 43, timeMs: 59_045 }],
    ['a stopwatch emoji', base.replace('⏱️', '⏲️'), bare],
    ['no clock emoji', base.replace('⏱️ ', ''), bare],
    ['no flag emoji', base.replace('🏁 ', ''), bare],
    ['no # sign', base.replace('#43', '43'), bare],
    ['lower case', base.replace('RALLY52', 'rally52'), bare],
    ['text after the stage', base.replace('#43', '#43 • Germany'), bare],
    ['bold lines', base.replace('🏁 RALLY52 #43', '**🏁 RALLY52 #43**').replace('⏱️ 1:35.045 • new PB', '**⏱️ 1:35.045 • new PB**'), { ...bare, newPb: true }],
    ['a code block', `\`\`\`\n${base}\n\`\`\``, bare],
    ['another separator', base.replaceAll('•', '·'), { ...bare, turns: 23, rank: 153 }],
    ['a reworded attempt', base.replace('attempt 3/3', 'try 3 of 3'), { ...bare, attempt: 3, attemptsMax: 3 }],
    ['an impossible attempt', base.replace('attempt 3/3', 'attempt 4/3'), { ...bare, attempt: null, attemptsMax: null }],
  ])('reads a share with %s', (_name, text, expected) => {
    expect(parseShare(text)).toMatchObject(expected);
  });

  it('accepts every square colour', () => {
    expect(parseShare(base.replace('🟩🟩🟩🟩🟩', '🟦🟧🟫⬛🟪'))?.splits).toEqual(['B', 'O', 'N', 'K', 'P']);
  });
});

describe('diagnoseShare', () => {
  it('says what it found, without any of the content', () => {
    expect(diagnoseShare(base)).toMatchObject({ failure: null, header: true, time: true });
    expect(diagnoseShare('RALLY52 was hard today').failure).toBe('no-header');
    expect(diagnoseShare(quote(base)).failure).toBe('no-header');
    const broken = diagnoseShare(base.replace('1:35.045', '1m35s'));
    expect(broken).toMatchObject({ failure: 'time', header: true, time: false });
    expect(describeDiagnosis(broken)).not.toMatch(/43|35|Germany|Concrete/);
  });
});

describe('parseShares: several runs in one message', () => {
  const a = read('42-pb.txt');
  const b = read('42-pb-rank-yellow.txt');

  it('returns every complete block in order, and parseShare returns the first', () => {
    const text = `my three goes today\n${a}\nthen\n${b}`;
    expect(parseShares(text).map((r) => r.timeMs)).toEqual([99_019, 103_867]);
    expect(parseShare(text)?.timeMs).toBe(99_019);
  });

  it('skips broken blocks between complete ones', () => {
    expect(parseShares(`${a}\n🏁 RALLY52 #42\nnope\n${b}`)).toHaveLength(2);
  });

  it('returns [] for no block, or a quoted one', () => {
    expect(parseShares('just chat')).toEqual([]);
    expect(parseShares(a.split('\n').map((l) => (l ? `> ${l}` : l)).join('\n'))).toEqual([]);
  });
});
