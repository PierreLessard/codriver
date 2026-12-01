import { describe, expect, it } from 'vitest';
import { formatTimeMs, parseTimeMs } from '../../src/core/time.js';

describe('formatTimeMs', () => {
  it.each([
    [83_456, '1:23.456'],
    [0, '0:00.000'],
    [5_007, '0:05.007'],
    [60_000, '1:00.000'],
    [599_999, '9:59.999'],
    [3_723_004, '62:03.004'],
  ])('%i -> %s', (ms, text) => expect(formatTimeMs(ms)).toBe(text));

  it('rejects non-integer and negative values', () => {
    expect(() => formatTimeMs(1.5)).toThrow(RangeError);
    expect(() => formatTimeMs(-1)).toThrow(RangeError);
  });
});

describe('parseTimeMs', () => {
  it.each([
    ['1:23.456', 83_456],
    ['  1:23.456 ', 83_456],
    ['1:23.4', 83_400],
    ['1:23.45', 83_450],
    ['1:23', 83_000],
    ['0:59.999', 59_999],
    ['59.9', 59_900],
    ['5.007', 5_007],
    ['12:00.000', 720_000],
  ])('%s -> %i', (text, ms) => expect(parseTimeMs(text)).toBe(ms));

  it.each(['', 'abc', '1:2.345', '1:60.000', '1:23.4567', '-1:23.456', '1:23.', '0:00.000', '1.23.456', '1:23,456'])(
    'rejects %j',
    (text) => expect(parseTimeMs(text)).toBeNull(),
  );

  it('round-trips with formatTimeMs', () => {
    for (const ms of [1, 999, 1_000, 59_999, 60_000, 83_456, 599_999]) {
      expect(parseTimeMs(formatTimeMs(ms))).toBe(ms);
    }
  });
});
