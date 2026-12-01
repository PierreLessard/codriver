import { describe, expect, it } from 'vitest';
import { toStageDay } from '../../src/core/clock.js';
import { announcesAttempt, dayAttempts, isUndoable, runAttempt, usesAttempt, type AttemptRun } from '../../src/core/run-rules.js';
import { isValidRecapDelay, MAX_RECAP_DELAY_MINUTES, MIN_RECAP_DELAY_MINUTES } from '../../src/core/settings.js';
import type { Run, RunDetails } from '../../src/core/types.js';

const details = (attempt: number, attemptsMax = 3): RunDetails => ({
  attempt,
  attemptsMax,
  splits: [],
  surface: 'gravel',
  location: 'x',
  conditions: 'dry',
  turns: 1,
  distanceKm: 1,
  gameRank: null,
  newPb: false,
});

let nextId = 1;
const run = (over: Partial<Run> = {}): Run => ({
  id: nextId++,
  guildId: 'g1',
  userId: 'u1',
  day: toStageDay('2026-11-16'),
  timeMs: 60_000,
  source: 'command',
  stageNumber: null,
  messageId: null,
  channelId: null,
  submittedAt: 0,
  deletedAt: null,
  ...over,
});
const pasted = (attempt: number, over: Partial<Run> = {}) => run({ source: 'share', messageId: 'm1', channelId: 'c1', details: details(attempt), ...over });
const unnumbered = () => run({ source: 'share', messageId: 'm1', channelId: 'c1', details: { ...details(1), attempt: null, attemptsMax: null } });

describe('isUndoable', () => {
  it('/undo takes back a /time, never a pasted share', () => {
    expect([run(), pasted(1)].map(isUndoable)).toEqual([true, false]);
  });
});

describe('runAttempt and announcesAttempt', () => {
  it('reads the attempt from the share details, when they have one', () => {
    expect(runAttempt(pasted(2))).toEqual({ attempt: 2, attemptsMax: 3 });
    expect(runAttempt(unnumbered())).toBeNull();
    expect(runAttempt(run())).toBeNull();
  });

  it('announces only the last attempt', () => {
    expect([pasted(3), pasted(2), unnumbered(), run()].map(announcesAttempt)).toEqual([true, false, false, false]);
  });
});

describe('usesAttempt and dayAttempts', () => {
  const counted = (r: Run): AttemptRun => ({ run: r, clearCountsAttempts: null });
  const deleted = (r: Run, clearCountsAttempts: boolean | null): AttemptRun => ({ run: { ...r, deletedAt: 5 }, clearCountsAttempts });

  it('counted runs and user-cleared runs use an attempt; undone, message-deleted and window-cleared runs free it', () => {
    expect(usesAttempt(counted(run()))).toBe(true);
    expect(usesAttempt(deleted(run(), true))).toBe(true); // a user /board clear
    expect(usesAttempt(deleted(run(), false))).toBe(false); // a window /board clear
    expect(usesAttempt(deleted(run(), null))).toBe(false); // /undo or a deleted message
  });

  it('counts those runs and takes the highest attempt among them only', () => {
    expect(dayAttempts([])).toEqual({ runs: 0, highestAttempt: null });
    expect(dayAttempts([counted(run()), counted(run())])).toEqual({ runs: 2, highestAttempt: null });
    expect(dayAttempts([counted(pasted(1)), deleted(pasted(3), true), deleted(pasted(2), false)])).toEqual({
      runs: 2,
      highestAttempt: 3,
    });
    expect(dayAttempts([counted(pasted(2)), deleted(pasted(3), null)])).toEqual({ runs: 1, highestAttempt: 2 });
  });
});

describe('isValidRecapDelay', () => {
  it('accepts whole minutes within the bounds only', () => {
    for (const ok of [MIN_RECAP_DELAY_MINUTES, 5, MAX_RECAP_DELAY_MINUTES]) expect(isValidRecapDelay(ok)).toBe(true);
    for (const bad of [-1, 1.5, MAX_RECAP_DELAY_MINUTES + 1, Number.NaN]) expect(isValidRecapDelay(bad)).toBe(false);
  });
});
