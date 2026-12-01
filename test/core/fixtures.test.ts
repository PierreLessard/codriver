import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseTimeMs } from '../../src/core/time.js';

// Sanity checks on the share fixtures so the M1 parser starts from consistent data.
const dir = join(import.meta.dirname, '../fixtures/share');
const expected = JSON.parse(readFileSync(join(dir, 'expected.json'), 'utf8')) as Record<string, { timeMs: number; stage: number }>;
const files = readdirSync(dir).filter((f) => f.endsWith('.txt'));

describe('share fixtures', () => {
  it('every sample has an expected entry and vice versa', () => {
    const keys = Object.keys(expected).filter((k) => !k.startsWith('_'));
    expect(keys.sort()).toEqual([...files].sort());
  });

  it.each(files)('%s: ⏱️ time and 🏁 stage match expected.json', (file) => {
    const text = readFileSync(join(dir, file), 'utf8');
    const time = /⏱️? (\S+)/u.exec(text)?.[1];
    const stage = /🏁 RALLY52 #(\d+)/u.exec(text)?.[1];
    expect(parseTimeMs(time ?? '')).toBe(expected[file]!.timeMs);
    expect(Number(stage)).toBe(expected[file]!.stage);
  });
});
